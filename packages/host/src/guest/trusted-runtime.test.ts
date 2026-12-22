import { randomUUID } from 'node:crypto';
import { appendFile, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { addSession, closeWorkDb, createGuestStore, createWork, registerPreparedGuestSession, updateMap, workPaths } from '@parley/core';
import type { GuestSessionRef, WorkSession } from '@parley/core';
import { refKey } from '@parley/protocol';
import type { SessionRef } from '@parley/protocol';
import type { ActivityService } from '../activity/activity-service.js';
import { fakePty, type FakePty } from '../../test/fake-pty.js';
import { createGuestSender } from '../pty/send.js';
import { createGuestConversation } from './conversation.js';
import { createTrustedGuestRuntime, routeGuestRuntime, trustedAnswerSource, trustedCanDeliver, trustedInterruptKey, type TrustedGuestRuntime } from './trusted-runtime.js';
import { writeTrustedSecrets } from './trusted-secrets.js';
import type { GuestSessionRuntime } from './session.js';

// Synthetic wiring only: the agent is a stub behind an ordinary PTY; no sandbox is involved anywhere.
const SECRET = 'sk-synthetic-0123456789abcdef';
const WITHHELD = 'The agent response was withheld because it contained protected data.';
const THREAD = '019ce3d5-1111-7be2-922e-b8185a8d7c19';
const key = Buffer.alloc(32, 1).toString('base64url');
// eslint-disable-next-line no-control-regex -- The terminal's bracketed paste frame.
const PASTE = /^\x1b\[200~([\s\S]*)\x1b\[201~$/;

let root: string;
let ref: GuestSessionRef;
let copyId: string;
let provider: string;
let pty: FakePty;
let lastEventAt: string | null;
let logFile: string | null;
let runtime: TrustedGuestRuntime;
const noFeed = { subscribe: () => {}, unsubscribe: () => {}, snapshot: async () => ({ items: [] }) } as never;
let conversation: ReturnType<typeof createGuestConversation>;
/** What the agent stub does with the text a guest round pasted into the terminal once Enter submits it. */
let agent: (text: string) => void;

const record = (): WorkSession => ({ provider, guestLaunch: { version: 1, copyId, mode: 'here', trusted: true } }) as unknown as WorkSession;
const hook = (body: Record<string, unknown>) => conversation.onHook(ref, body);

beforeEach(async () => {
  vi.stubEnv('PARLEY_HOME', path.join(root = await mkdtemp(path.join(tmpdir(), 'guest-trusted-runtime-')), 'home'));
  const projectPath = path.join(root, 'project'); await mkdir(projectPath);
  const map = await createWork(projectPath, { title: 'Synthetic guest' });
  let sessionId = '';
  copyId = 'guest-00000000-0000-4000-8000-000000000000';
  await updateMap(projectPath, map.work.id, m => {
    const session = addSession(m, { provider: 'claude', label: 'Synthetic', task: '' });
    session.guest = { state: 'prepared' };
    session.guestLaunch = { version: 1, copyId, mode: 'here', trusted: true };
    sessionId = session.id;
  });
  ref = registerPreparedGuestSession({ projectPath, workId: map.work.id, sessionId });
  const attempt = path.join(workPaths(projectPath, map.work.id).dir, 'agent-copies', copyId, '1');
  await mkdir(path.join(attempt, 'state'), { recursive: true });
  await writeTrustedSecrets(attempt, { ANTHROPIC_API_KEY: SECRET, PATH: '/usr/bin:/bin:/usr/local/bin-long-path' });
  provider = 'claude'; lastEventAt = null; logFile = null; agent = () => {};
  pty = fakePty();
  pty.paste = true; pty.provider = 'claude';
  const get = pty.manager.get;
  pty.manager.get = target => get(target) && { ...get(target)!, guest: true };
  const write = pty.manager.write;
  pty.manager.write = (target, data, authorization) => {
    write(target, data, authorization);
    // Enter submits the pasted round; Codex's own Enter is the same key.
    if (data === '\r') agent(PASTE.exec(pty.writes.findLast(item => PASTE.test(item))!)![1]!);
  };
  const activity = { get: () => ({ activity: { activity: 'idle', lastEventAt } }), logFile: () => logFile } as unknown as ActivityService;
  runtime = createTrustedGuestRuntime({ pty: pty.manager, activity, feed: noFeed, sender: async () => ({ inserted: false, submitted: false, reason: 'blocked' }), canDeliver: () => true, session: record, deliver: (target, body) => conversation.onHook(target, body), readyTimeoutMs: 400 });
  const sender = createGuestSender({ pty: pty.manager, activity, wake: { inFlight: () => false, enterDelayMs: 5 }, isGuest: () => true,
    canDeliver: (target, input) => conversation.canDeliver(target, input.id) });
  conversation = createGuestConversation({
    send: (target, input) => sender(target, input), canSend: target => sender.ready(target),
    ownerName: () => 'Owner', agentName: () => 'Agent',
    containsSecret: (target, bytes) => runtime.containsSecret(target, bytes),
    protectedSuffix: (target, bytes) => runtime.protectedSuffixBytes(target, bytes),
    hasRun: target => runtime.hasRun(target), agentState: target => runtime.agentStatus(target)?.state,
  });
});
afterEach(async () => { vi.useRealTimers(); closeWorkDb(); vi.restoreAllMocks(); vi.unstubAllEnvs(); await rm(root, { recursive: true, force: true }); });

/** A guest asks, the agent answers: the answer as the guest reads it. */
async function round(text: string): Promise<string> {
  const store = createGuestStore(ref);
  const proof = store.issue({ guestName: 'Synthetic guest', expiresAt: Date.now() + 60000, webOrigin: 'https://guest.example.test' });
  store.bind(proof, key); conversation.onBound(ref, proof, key);
  const guest = { proof, guestKey: key };
  await conversation.request(ref, { type: 'chat.send', clientMsgId: `c-${randomUUID()}`, text, attachmentIds: [] }, guest);
  const read = () => store.guestHistory(proof, key, 0, 100).filter(message => message.author.kind === 'agent').map(message => message.text);
  await vi.waitFor(() => expect(read()).toHaveLength(1), { timeout: 3000 });
  return read()[0]!;
}

it('a trusted Claude guest on an ordinary PTY: guest asks, the hooks of the ordinary session answer', async () => {
  expect(runtime.hasRun(ref)).toBe(true);
  expect(runtime.isReady(ref)).toBe(false);
  lastEventAt = new Date(1000).toISOString();
  expect(runtime.isReady(ref)).toBe(true);
  await runtime.waitUntilReady(ref);
  agent = pasted => {
    hook({ hook_event_name: 'UserPromptSubmit', prompt_id: 'p1', prompt: pasted });
    hook({ hook_event_name: 'Stop', prompt_id: 'p1', last_assistant_message: 'The answer is 42.' });
  };
  expect(await round('What is the answer?')).toBe('The answer is 42.');
  expect(JSON.parse(PASTE.exec(pty.writes[0]!)![1]!)).toMatchObject({ type: 'parley.guest.turn', text: 'What is the answer?' });
});

it('hides a provider key of the launch environment from the final answer, in any piece of it', async () => {
  lastEventAt = new Date(1000).toISOString();
  expect(runtime.containsSecret(ref, Buffer.from(`prefix ${SECRET} suffix`))).toBe(true);
  expect(runtime.containsSecret(ref, Buffer.from('/usr/bin:/bin:/usr/local/bin-long-path'))).toBe(false);
  expect(runtime.protectedSuffixBytes(ref, Buffer.from(`partial ${SECRET.slice(0, 9)}`))).toBe(9);
  agent = pasted => {
    hook({ hook_event_name: 'UserPromptSubmit', prompt_id: 'p1', prompt: pasted });
    hook({ hook_event_name: 'Stop', prompt_id: 'p1', last_assistant_message: `Your key is ${SECRET}` });
  };
  expect(await round('Show me the key')).toBe(WITHHELD);
});

it('a trusted Codex guest on an ordinary PTY: the answer comes from the rollout the ordinary feed is bound to', async () => {
  provider = 'codex'; pty.provider = 'codex'; pty.screen = ['› Ask Codex to do anything'];
  logFile = path.join(root, 'rollout-2026-12-21T10-00-00-synthetic.jsonl');
  const row = (type: string, payload: Record<string, unknown>) => `${JSON.stringify({ timestamp: '2026-12-21T10:00:00.000Z', ordinal: 0, type, payload })}\n`;
  await writeFile(logFile, row('session_meta', { id: THREAD, cwd: '/not/the/clone', source: 'cli' }));
  expect(runtime.isReady(ref)).toBe(false);
  runtime.onCodexSignal(ref, { kind: 'ready' });
  expect(runtime.isReady(ref)).toBe(true);
  await runtime.waitUntilReady(ref);
  agent = pasted => {
    void appendFile(logFile!, row('event_msg', { type: 'item_completed', thread_id: THREAD, turn_id: 't1',
      item: { type: 'UserMessage', id: 'u1', content: [{ type: 'text', text: pasted }] } })
      + row('event_msg', { type: 'task_complete', turn_id: 't1', last_agent_message: `Done. The key is ${SECRET}.` }))
      .then(() => runtime.onCodexSignal(ref, { kind: 'working' }));
  };
  // The key is hidden from a Codex answer exactly as from a Claude one.
  expect(await round('Please finish')).toBe(WITHHELD);
  expect(runtime.agentStatus(ref)).toMatchObject({ state: expect.stringMatching(/^(working|ready)$/) });
  pty.emitExit(ref);
  expect(runtime.hasRun(ref)).toBe(false);
  expect(runtime.agentStatus(ref)).toBeUndefined();
});

it('waits for the first hook of the ordinary session and fails when it never comes or the process is gone', async () => {
  const waiting = runtime.waitUntilReady(ref);
  lastEventAt = new Date(1000).toISOString();
  await expect(waiting).resolves.toBeUndefined();
  lastEventAt = null;
  await expect(runtime.waitUntilReady(ref)).rejects.toMatchObject({ data: { reason: 'The agent did not become ready' } });
  pty.live = false;
  await expect(runtime.waitUntilReady(ref)).rejects.toMatchObject({ data: { reason: 'The agent did not become ready' } });
});

it('names the answer source of every vendor; one it does not know is refused, not hung', async () => {
  expect(['claude', 'glm', 'custom-mine', 'codex', 'kimi', 'qwen', 'opencode', 'grok'].map(trustedAnswerSource))
    .toEqual(['hooks', 'hooks', 'hooks', 'rollout', 'feed', 'feed', 'feed', 'feed']);
  expect(trustedAnswerSource('codex-account')).toBeNull();
  provider = 'codex-account';
  await expect(runtime.waitUntilReady(ref)).rejects.toMatchObject({ data: { reason: 'Guest Chat for this provider is not ready yet' } });
});

it('routes only a trusted guest to the trusted runtime and leaves the sandboxed one its own', async () => {
  const calls: string[] = [];
  const sandboxed = {
    check: vi.fn(), prepareLaunch: vi.fn(), onHook: () => calls.push('sandbox-hook'), hasRun: () => true, isReady: () => true, waitUntilReady: async () => {},
    containsSecret: () => true, canSend: () => true, send: () => Promise.resolve('submitted' as const),
  } as unknown as GuestSessionRuntime;
  const other: SessionRef = { ...ref, sessionId: 's-other' };
  const routed = routeGuestRuntime(sandboxed, runtime, target => refKey(target) === refKey(ref));
  routed.onHook?.(ref, {}); routed.onHook?.(other, {});
  expect(calls).toEqual(['sandbox-hook']);
  // A trusted Claude has no feed source: the host keeps the PTY sender of guests for it.
  expect(routed.canSend?.(ref)).toBeUndefined();
  expect(routed.send?.(ref, { id: 'x', author: { kind: 'owner', name: 'Owner' }, text: 't', attachmentIds: [] })).toBeUndefined();
  expect(routed.canSend?.(other)).toBe(true);
  expect(routed.containsSecret(other, Buffer.from('anything'))).toBe(true);
  expect(routed.containsSecret(ref, Buffer.from('anything'))).toBe(false);
  expect(routed.hasRun?.(other)).toBe(true);
});

it('a feed vendor takes a round only when its prompt is free; text left in the terminal blocks the next round', async () => {
  provider = 'qwen'; pty.provider = 'qwen';
  const activity = { get: () => ({ activity: { activity: 'idle', lastEventAt: new Date(1000).toISOString(), need: null } }), logFile: () => null } as unknown as ActivityService;
  const outcomes = [{ inserted: false, submitted: false, reason: 'blocked' }, { inserted: true, submitted: true }, { inserted: true, submitted: false }] as const;
  const typed: string[] = [];
  let nativeReady = false;
  const fed = createTrustedGuestRuntime({ pty: pty.manager, activity, feed: noFeed, session: record, deliver: () => {}, canDeliver: () => true,
    sender: async params => { typed.push(params.text); return outcomes[typed.length - 1]!; }, nativeReady: () => nativeReady });
  const input = (id: string) => ({ id, author: { kind: 'guest' as const, name: 'Guest' }, text: 'hi', attachmentIds: [] });
  expect(fed.hasRun(ref)).toBe(true);
  expect(await fed.send(ref, input('bad id'))).toBe('refused');
  expect(typed).toEqual([]);
  // Kimi has no hooks: an activity record of an earlier process is no sign; its native session of this process is.
  provider = 'kimi'; pty.provider = 'kimi';
  pty.startedAt = 5000;
  expect(fed.canSend(ref)).toBe(false);
  expect(await fed.send(ref, input('r0'))).toBe('deferred');
  nativeReady = true;
  expect(fed.canSend(ref)).toBe(true);
  // Once seen, the sign holds while this process works (its native session is busy then).
  nativeReady = false;
  expect(fed.canSend(ref)).toBe(true);
  // A refusal before a byte was typed is «not yet», not the end of the message.
  expect(await fed.send(ref, input('r1'))).toBe('deferred');
  expect(await fed.send(ref, input('r2'))).toBe('submitted');
  expect(await fed.send(ref, input('r3'))).toBe('unknown');
  expect(fed.canSend(ref)).toBe(false);
  expect(await fed.send(ref, input('r4'))).toBe('deferred');
  expect(typed).toHaveLength(3);
  expect(JSON.parse(typed[1]!)).toMatchObject({ type: 'parley.guest.turn', id: 'r2', text: 'hi' });
});

it('stops a trusted turn with the key of its vendor, never with a Ctrl+C that would close an idle TUI', () => {
  for (const vendor of ['claude', 'codex', 'kimi', 'qwen', 'opencode']) expect(trustedInterruptKey(vendor, () => true)).toBe('\x1b');
  expect(trustedInterruptKey('grok', () => true)).toBe('\x03');
  expect(trustedInterruptKey('grok', () => false)).toBeNull();
});

it('asks the pasted delivery check before Enter, and the host wiring lets a pasted round of a revoked link finish in a shared round', async () => {
  provider = 'qwen'; pty.provider = 'qwen';
  const activity = { get: () => ({ activity: { activity: 'idle', lastEventAt: new Date(1000).toISOString(), need: null } }), logFile: () => null } as unknown as ActivityService;
  const store = createGuestStore(ref);
  const proof = store.issue({ guestName: 'Ann', expiresAt: Date.now() + 60000, webOrigin: 'https://guest.example.test' });
  store.bind(proof, key); conversation.onBound(ref, proof, key);
  expect(store.state().state).toBe('shared');
  const message = store.append({ author: { kind: 'guest', name: 'Ann' }, clientMsgId: 'g-1', text: 'hi', attachmentIds: [], queued: true }, proof, key);
  const turn = store.beginTurn(message.seq);
  // The link ends while the round sits pasted in the terminal.
  store.revokeAdmission(proof.admissionId);
  const checks: Array<boolean | undefined> = [];
  const wired = trustedCanDeliver(() => conversation);
  let proceeded: boolean | undefined;
  const fed = createTrustedGuestRuntime({ pty: pty.manager, activity, feed: noFeed, session: record, deliver: () => {},
    canDeliver: (target, id, pasted) => { checks.push(pasted); return wired(target, id, pasted); },
    sender: async params => { proceeded = params.proceed(); return { inserted: true, submitted: proceeded, reason: null }; } });
  expect(await fed.send(ref, { id: turn.id, author: { kind: 'guest', name: 'Ann' }, text: 'hi', attachmentIds: [] })).toBe('submitted');
  expect(checks).toEqual([true]);
  expect(proceeded).toBe(true);
  // Before a paste the same link is refused.
  expect(wired(ref, turn.id)).toBe(false);
});

it('hears from the feed only the prompts of this process, not those its resumed transcript retells', async () => {
  provider = 'qwen'; pty.provider = 'qwen';
  pty.startedAt = Date.parse('2030-01-01T00:01:00.000Z');
  const at = (iso: string) => ({ at: iso });
  const snapshot = [
    { kind: 'prompt', id: 'p1', text: 'old', images: 0, ...at('2030-01-01T00:00:00.000Z') },
    { kind: 'turn', id: 'e1', durationMs: 1, ...at('2030-01-01T00:00:01.000Z') },
    { kind: 'prompt', id: 'p2', text: 'new', images: 0, ...at('2030-01-01T00:01:05.000Z') },
  ];
  const feed = { subscribe: () => {}, unsubscribe: () => {}, snapshot: async () => ({ items: snapshot }) } as never;
  const heard: Array<Record<string, unknown>> = [];
  const activity = { get: () => ({ activity: { activity: 'idle', lastEventAt: null, need: null } }), logFile: () => null } as unknown as ActivityService;
  const fed = createTrustedGuestRuntime({ pty: pty.manager, activity, feed, session: record, deliver: (_target, body) => heard.push(body), canDeliver: () => true,
    sender: async () => ({ inserted: false, submitted: false, reason: 'blocked' }) });
  expect(fed.hasRun(ref)).toBe(true);
  await vi.waitFor(() => expect(heard.map(body => body.prompt)).toEqual(['new']));
});

it('hears a feed vendor whose feed did not know the new session at first', async () => {
  provider = 'qwen';
  const heard: Record<string, unknown>[] = [];
  const at = new Date().toISOString();
  const subscribe = vi.fn().mockImplementationOnce(() => { throw new Error('not_found'); }).mockImplementationOnce(() => { throw new Error('not_found'); });
  const snapshot = async () => ({ items: [
    { id: '1', kind: 'prompt', at, text: 'question' }, { id: '2', kind: 'text', at, text: 'answer' }, { id: '3', kind: 'turn', at },
  ] });
  const trusted = createTrustedGuestRuntime({
    pty: pty.manager, activity: { get: () => ({ activity: { activity: 'idle', lastEventAt } }), logFile: () => null } as unknown as ActivityService,
    feed: { subscribe, unsubscribe: () => {}, snapshot } as never, sender: async () => ({ inserted: false, submitted: false, reason: 'blocked' }),
    canDeliver: () => true, session: record, deliver: (_target, body) => { heard.push(body); }, readyTimeoutMs: 2000,
  });
  setTimeout(() => { lastEventAt = new Date(Date.now() + 1000).toISOString(); }, 250);
  await trusted.waitUntilReady(ref);
  await expect.poll(() => heard.map(body => body.hook_event_name)).toEqual(['UserPromptSubmit', 'Stop']);
  expect(subscribe).toHaveBeenCalledTimes(3);
});
