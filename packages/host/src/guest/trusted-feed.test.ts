import { randomUUID } from 'node:crypto';
import { appendFile, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { createServer, type Server } from 'node:http';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { addSession, closeWorkDb, createGuestStore, createWork, registerPreparedGuestSession, updateMap, workPaths } from '@parley/core';
import type { GuestSessionRef, WorkSession } from '@parley/core';
import type { ActivityService } from '../activity/activity-service.js';
import { fakeFeedDeps, hookRequest, type FakeFeedDeps } from '../../test/feed-fakes.js';
import { fakePty, type FakePty } from '../../test/fake-pty.js';
import { createFeedService, type FeedService } from '../feed/feed-service.js';
import { projectKimiWire } from '../kimi/native-wire.js';
import { createSender } from '../pty/send.js';
import { verifyGuestSession } from './session.js';
import { createGuestConversation } from './conversation.js';
import { createTrustedGuestRuntime, type TrustedGuestRuntime } from './trusted-runtime.js';
import { writeTrustedSecrets } from './trusted-secrets.js';

// Synthetic only. Each vendor's own journal is written in the format a live check of the CLI showed; the ordinary feed
// reads it, and the guest conversation hears the round from that feed alone.
const SECRET = 'sk-synthetic-0123456789abcdef';
const WITHHELD = 'The agent response was withheld because it contained protected data.';
const key = Buffer.alloc(32, 1).toString('base64url');
const PASTE = /^\x1b\[200~([\s\S]*)\x1b\[201~$/; // eslint-disable-line no-control-regex -- The terminal's bracketed paste frame.

type Vendor = 'kimi' | 'qwen' | 'opencode' | 'grok';

let root: string;
let ref: GuestSessionRef;
let pty: FakePty;
let service: FeedService;
let fakes: FakeFeedDeps;
let runtime: TrustedGuestRuntime;
let conversation: ReturnType<typeof createGuestConversation>;
let server: Server | undefined;
let messages: unknown[] = [];
let guest: { proof: ReturnType<ReturnType<typeof createGuestStore>['issue']>; guestKey: string };
/** What the agent stub does with the text a round typed into the terminal once Enter submitted it. */
let agent: (text: string) => Promise<void> | void;
let rounds = 0;
/** What the agent's activity says: the round under way keeps it at work, which the guest's own checks must outlast. */
let activityNow = 'idle';

/** Brings up the whole chain for one vendor: a registered guest, the ordinary feed, the ordinary sender and the trusted runtime. */
async function setup(provider: Vendor): Promise<void> {
  vi.stubEnv('PARLEY_HOME', path.join(root = await mkdtemp(path.join(tmpdir(), 'guest-trusted-feed-')), 'home'));
  const projectPath = path.join(root, 'project'); await mkdir(projectPath);
  const map = await createWork(projectPath, { title: 'Synthetic guest' });
  const copyId = 'guest-00000000-0000-4000-8000-000000000000';
  let sessionId = '';
  await updateMap(projectPath, map.work.id, m => {
    const session = addSession(m, { provider, label: 'Synthetic', task: '' });
    session.guest = { state: 'prepared' };
    session.lifecycle = 'active';
    session.guestLaunch = { version: 1, copyId, mode: 'here', trusted: true };
    sessionId = session.id;
  });
  ref = registerPreparedGuestSession({ projectPath, workId: map.work.id, sessionId });
  const attempt = path.join(workPaths(projectPath, map.work.id).dir, 'agent-copies', copyId, '1');
  await mkdir(path.join(attempt, 'state'), { recursive: true });
  await writeTrustedSecrets(attempt, { KIMI_API_KEY: SECRET });

  fakes = fakeFeedDeps([{ ref, provider, providerSessionId: provider === 'grok' ? 'grok-session' : provider === 'opencode' ? 'ses_synthetic' : undefined }]);
  fakes.setProcess({ pid: 1 });
  service = createFeedService(fakes.deps, { batchMs: 5, imagesDir: path.join(root, 'images'),
    ...(provider === 'opencode' ? { opencodeServer: () => ({ url: `http://127.0.0.1:${(server!.address() as { port: number }).port}`, password: 'synthetic' }) } : {}) });

  pty = fakePty();
  pty.paste = true; pty.provider = provider;
  pty.grokTerminal = provider === 'grok';
  const get = pty.manager.get;
  pty.manager.get = target => get(target) && { ...get(target)!, guest: true, ...(provider === 'kimi' ? { kimiNative: true as const } : {}) };
  const write = pty.manager.write;
  pty.manager.write = (target, data, authorization) => {
    write(target, data, authorization);
    if (data !== '\r') return;
    const typed = pty.writes.findLast(item => item !== '\r')!;
    void Promise.resolve(agent(PASTE.exec(typed)?.[1] ?? typed));
  };
  const activity = { get: () => ({ activity: { activity: activityNow, lastEventAt: new Date(1000).toISOString(), need: null } }), logFile: () => null, qwenBlocked: () => false } as unknown as ActivityService;
  const sender = createSender({
    pty: pty.manager, activity, wake: { inFlight: () => false, enterDelayMs: 5 }, isGuest: () => true, allowGuest: () => true,
    kimiSendTarget: () => ({ id: null, mode: 'idle' }), grokJournal: { state: () => undefined, ready: () => true } as never,
  });
  runtime = createTrustedGuestRuntime({
    pty: pty.manager, activity, feed: service, sender, canDeliver: (target, id) => conversation.canDeliver(target as GuestSessionRef, id),
    session: () => ({ provider, guestLaunch: { version: 1, copyId, mode: 'here', trusted: true } }) as unknown as WorkSession,
    deliver: (target, body) => conversation.onHook(target, body),
  });
  conversation = createGuestConversation({
    send: (target, input) => runtime.send(target, input)!, canSend: target => runtime.canSend(target) === true,
    ownerName: () => 'Owner', agentName: () => 'Agent',
    containsSecret: (target, bytes) => runtime.containsSecret(target, bytes),
    protectedSuffix: (target, bytes) => runtime.protectedSuffixBytes(target, bytes),
    hasRun: target => runtime.hasRun(target),
  });
  const store = createGuestStore(ref);
  const proof = store.issue({ guestName: 'Synthetic guest', expiresAt: Date.now() + 60000, webOrigin: 'https://guest.example.test' });
  store.bind(proof, key);
  guest = { proof, guestKey: key };
  conversation.onBound(ref, proof, key);
  rounds = 0; activityNow = 'idle';
}
afterEach(async () => {
  await service?.stop();
  await new Promise<void>(resolve => server ? server.close(() => resolve()) : resolve());
  server = undefined; messages = [];
  closeWorkDb(); vi.restoreAllMocks(); vi.unstubAllEnvs(); await rm(root, { recursive: true, force: true });
});
beforeEach(() => { server = undefined; });

/** A guest asks, the agent answers: the answer as the guest reads it. */
async function round(text: string): Promise<string> {
  const store = createGuestStore(ref);
  const before = store.guestHistory(guest.proof, key, 0, 100).filter(message => message.author.kind === 'agent').length;
  await conversation.request(ref, { type: 'chat.send', clientMsgId: `c-${randomUUID()}`, text, attachmentIds: [] }, guest);
  const read = () => store.guestHistory(guest.proof, key, 0, 100).filter(message => message.author.kind === 'agent').map(message => message.text);
  await vi.waitFor(() => expect(read()).toHaveLength(before + 1), { timeout: 4000 });
  return read()[before]!;
}

const at = (offset: number) => new Date(Date.now() - 60_000 + offset).toISOString();

/** How each vendor's own journal records a round: the typed text as the user's turn, the reply, and the end of the turn. */
const vendors: Record<Vendor, () => Promise<(text: string, reply: string) => Promise<void>>> = {
  kimi: async () => {
    const emit = (row: Parameters<typeof projectKimiWire>[0]) => { const event = projectKimiWire({ agentId: 'main', ...row }); if (event !== undefined) service.kimiNativeEvent(ref, 'session_synthetic', event); };
    return async (text, reply) => {
      const n = ++rounds, time = Date.now();
      emit({ type: 'context.append_message', time, message: { role: 'user', id: `msg_${n}`, origin: { kind: 'user' }, content: [{ type: 'text', text }] } });
      emit({ type: 'context.append_loop_event', time: time + 1, event: { type: 'content.part', uuid: `part_${n}`, part: { type: 'text', text: reply } } });
      emit({ type: 'turn.ended', time: time + 2, reason: 'completed' });
    };
  },
  grok: async () => {
    const run = 'synthetic-run';
    await service.grokStart(ref, run); service.grokFinishHistory(ref, run, 'grok-session', 0);
    const frame = (update: Record<string, unknown>) => ({ phase: 'live' as const, sessionId: 'grok-session', update, meta: { eventId: `e-${++rounds}-${randomUUID()}` } }) as never;
    return async (text, reply) => {
      service.grokUpdate(ref, run, frame({ sessionUpdate: 'user_message_chunk', content: { type: 'text', text } }));
      service.grokUpdate(ref, run, frame({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: reply } }));
      service.grokTurnEnd(ref, run, { stopReason: 'end_turn' });
    };
  },
  qwen: async () => {
    const file = path.join(root, '00000000-0000-4000-8000-000000000001.jsonl');
    await writeFile(file, '');
    fakes.setLogFile(file);
    await service.snapshot(ref);
    const record = (type: string, extra: Record<string, unknown>, n: number) => `${JSON.stringify({ uuid: `record-${n}`, sessionId: '00000000-0000-4000-8000-000000000001', timestamp: at(n * 10), type, ...extra })}\n`;
    return async (text, reply) => {
      const n = (rounds += 2);
      await appendFile(file, record('user', { provenance: 'real_user', message: { parts: [{ text }] } }, n)
        + record('assistant', { model: 'synthetic', message: { parts: [{ text: 'thinking', thought: true }, { text: reply }] } }, n + 1));
      // The transcript has no end of turn: the CLI's Stop hook, which only prompts the read, closes it.
      service.onHook(hookRequest({ hook_event_name: 'Stop' }, ref));
    };
  },
  opencode: async () => {
    server = createServer((req, res) => {
      res.setHeader('content-type', 'application/json');
      res.end(JSON.stringify({ data: messages, cursor: {} }));
    });
    await new Promise<void>(resolve => server!.listen(0, '127.0.0.1', resolve));
    return async (text, reply) => {
      const n = ++rounds, time = Date.now() - 60_000 + n * 10;
      // OpenCode keeps a trailing space after the typed text; the API gives newest first.
      messages = [{ id: `msg_${n}_c`, type: 'idle', time: { created: time + 2 }, outcome: 'succeeded' },
        { id: `msg_${n}_b`, type: 'assistant', time: { created: time + 1, completed: time + 1 }, content: [{ type: 'text', text: reply }] },
        { id: `msg_${n}_a`, type: 'user', time: { created: time }, text: `${text} ` }, ...messages];
      await service.opencodePoll(ref);
    };
  },
};

it.each(['kimi', 'qwen', 'opencode', 'grok'] as const)('%s: a guest asks, the answer comes from the ordinary feed of the session, and a key is kept out of it', async vendor => {
  await setup(vendor);
  const reply = await vendors[vendor]();
  const checks = { check: async () => {}, live: (target: GuestSessionRef) => pty.manager.get(target) !== undefined, ready: (target: GuestSessionRef) => runtime.isReady(target) };
  agent = async text => {
    // The ordinary sender typed the round as one framed JSON line.
    expect(JSON.parse(text.trim())).toMatchObject({ type: 'parley.guest.turn', text: expect.stringMatching(/^(What is the answer\?|Show me the key)$/) });
    // The agent is at work on the round: it is no longer free to take another, but it is still a ready, running guest agent.
    activityNow = 'working';
    expect(runtime.canSend(ref)).toBe(false);
    expect(runtime.isReady(ref)).toBe(true);
    await expect(verifyGuestSession(ref, checks, 'invite')).resolves.toBeDefined();
    await reply(text, text.includes('Show me the key') ? `Your key is ${SECRET}` : 'The answer is 42.');
    activityNow = 'idle';
  };
  expect(runtime.hasRun(ref)).toBe(true);
  expect(runtime.isReady(ref)).toBe(true);
  await runtime.waitUntilReady(ref);
  expect(runtime.canSend(ref)).toBe(true);
  expect(await round('What is the answer?')).toBe('The answer is 42.');
  expect(await round('Show me the key')).toBe(WITHHELD);
  pty.emitExit(ref);
  expect(runtime.hasRun(ref)).toBe(false);
}, 20000);
