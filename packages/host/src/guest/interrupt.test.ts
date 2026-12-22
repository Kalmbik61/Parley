import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { addSession, closeWorkDb, createGuestStore, createWork, registerPreparedGuestSession, updateMap } from '@parley/core';
import type { GuestSessionRef, WorkSession } from '@parley/core';
import { fakeFeedDeps, hookRequest, type FakeFeedDeps } from '../../test/feed-fakes.js';
import { createFeedService, type FeedService } from '../feed/feed-service.js';
import { createGuestConversation } from './conversation.js';
import { createGuestLifecycle } from './lifecycle.js';
import type { ActivityService } from '../activity/activity-service.js';
import { createGuestSender } from '../pty/send.js';
import { fakePty } from '../../test/fake-pty.js';
import { guestAtRest, guestLifecycleStop, guestRunHook } from './host-wiring.js';
import { guestTurnText, type GuestSend, type GuestTurnInput } from './turns.js';

// The owner's Stop and a revoked link, over the real feed, conversation and lifecycle; the CLI sends no Stop hook.
const keys = [Buffer.alloc(32, 1).toString('base64url'), Buffer.alloc(32, 2).toString('base64url')];
const local = { id: 'window', name: 'window', features: new Set<string>(), send: () => true, writableLength: () => 0, close: () => {} };
const GRACE = 20;
const settled = () => new Promise(resolve => setTimeout(resolve, GRACE * 4));

let root: string;
let ref: GuestSessionRef;
let fakes: FakeFeedDeps;
let feed: FeedService;
let conversation: ReturnType<typeof createGuestConversation>;
let send: ReturnType<typeof vi.fn<GuestSend>>;
let activity: { activity: string; quietTurn?: boolean };
let card: Partial<WorkSession>;
let grokTurnOpen: boolean;

async function setup(provider = 'claude', trusted = true): Promise<void> {
  await updateMap(ref.projectPath, ref.workId, m => { m.sessions.find(item => item.id === ref.sessionId)!.provider = provider; });
  card = { guest: { state: 'prepared' }, ...(trusted ? { guestLaunch: { version: 1, copyId: 'guest-synthetic', mode: 'here', trusted: true } } : {}) };
  fakes = fakeFeedDeps([{ ref, provider }]);
  const entry = fakes.deps.works.entry;
  fakes.deps.works.entry = (projectPath, workId) => {
    const found = entry(projectPath, workId);
    return found && { ...found, map: { ...found.map, sessions: found.map.sessions.map(item => ({ ...item, ...card })) } };
  };
  const get = fakes.deps.pty.get;
  fakes.deps.pty.get = target => get(target) && { ...get(target)!, guest: true, provider, ...(provider === 'grok' ? { grokTerminal: true as const } : {}) };
  feed = createFeedService(fakes.deps, { batchMs: 5, interruptGraceMs: GRACE, imagesDir: path.join(root, 'images'), roots: () => [root],
    grokInterrupt: () => grokTurnOpen, turnInterrupted: (target, prompt, returned) => conversation.interrupted(target, prompt, returned) });
  send = vi.fn<GuestSend>(async () => 'submitted');
  conversation = createGuestConversation({ send, ownerName: () => 'Owner', agentName: () => 'Agent', atRest: () => guestAtRest(activity) });
}

beforeEach(async () => {
  root = await mkdtemp(path.join(tmpdir(), 'guest-interrupt-'));
  vi.stubEnv('PARLEY_HOME', path.join(root, 'home'));
  const projectPath = path.join(root, 'project'); await mkdir(projectPath);
  const map = await createWork(projectPath, { title: 'Synthetic guest' });
  let sessionId = '';
  await updateMap(projectPath, map.work.id, m => { sessionId = addSession(m, { provider: 'claude', label: 'Synthetic', task: '' }).id; });
  ref = registerPreparedGuestSession({ projectPath, workId: map.work.id, sessionId });
  activity = { activity: 'working' };
  grokTurnOpen = true;
});
afterEach(async () => { await feed?.stop(); closeWorkDb(); vi.unstubAllEnvs(); await rm(root, { recursive: true, force: true }); });

const guest = (name: string, key: string) => {
  const store = createGuestStore(ref);
  const proof = store.issue({ guestName: name, expiresAt: Date.now() + 60000, webOrigin: 'https://guest.example.test' });
  store.bind(proof, key); conversation.onBound(ref, proof, key);
  return { proof, guestKey: key };
};
const ask = (author: ReturnType<typeof guest>, id: string) =>
  conversation.request(ref, { type: 'chat.send', clientMsgId: id, text: `Synthetic ${id}`, attachmentIds: [] }, author);
const hooks = (body: Record<string, unknown>) => {
  const event = { session_id: 'synthetic', ...body };
  conversation.onHook(ref, event);
  feed.onHook(hookRequest(event, ref));
};
/** The round number `call` reaches the agent: the CLI reports its prompt. */
const received = async (call: number): Promise<GuestTurnInput> => {
  await vi.waitFor(() => expect(send).toHaveBeenCalledTimes(call + 1));
  const input = send.mock.calls[call]![1];
  hooks({ hook_event_name: 'UserPromptSubmit', prompt_id: `p-${call}`, prompt: guestTurnText(input) });
  return input;
};
const shown = (input: GuestTurnInput) => fakes.setScreen([`❯ ${guestTurnText(input)}`]);
const delivery = (id: string) => createGuestStore(ref).history().find(item => item.id === id)!.delivery;

it('closes the round of a silent Stop by the returned prompt and sends the next message', async () => {
  await setup();
  const author = guest('One', keys[0]!);
  await ask(author, 'first'); await ask(author, 'second');
  const first = await received(0);
  shown(first);
  const spy = vi.spyOn(fakes.deps.pty, 'write');
  feed.interrupt(ref, local);
  expect(fakes.writes).toEqual(['\x1b']);
  await vi.waitFor(() => expect(delivery(first.id)).toBe('interrupted'));
  // The returned prompt is erased before the next one is typed.
  expect(fakes.writes[1]).toBe('\x7f'.repeat(Array.from(guestTurnText(first)).length));
  await vi.waitFor(() => expect(send).toHaveBeenCalledTimes(2));
  // The key and the erase both pass the guest capability.
  expect(spy.mock.calls.map(call => call.length)).toEqual([3, 3]);
});

it('types nothing while a swallowed Stop leaves the agent at work, and finishes the round by its own Stop', async () => {
  await setup();
  const author = guest('One', keys[0]!);
  await ask(author, 'first'); await ask(author, 'second');
  const first = await received(0);
  fakes.setScreen(['✻ Working… (esc to interrupt)', '❯ ']);
  feed.interrupt(ref, local);
  await settled();
  conversation.onReady(ref);
  expect(delivery(first.id)).toBe('submitted');
  expect(send).toHaveBeenCalledTimes(1);
  hooks({ hook_event_name: 'Stop', prompt_id: 'p-0', last_assistant_message: 'Late but whole answer' });
  await vi.waitFor(() => expect(send).toHaveBeenCalledTimes(2));
  expect(delivery(first.id)).toBe('done');
  // A rest reached later must not interrupt the next round.
  await received(1);
  activity = { activity: 'idle' };
  conversation.onReady(ref);
  expect(delivery(send.mock.calls[1]![1].id)).toBe('submitted');
});

const record = (offsetMs: number, text = '[Request interrupted by user]') => `${JSON.stringify({ type: 'user', timestamp: new Date(Date.now() + offsetMs).toISOString(), message: { role: 'user', content: text } })}\n`;
const answering = () => fakes.setScreen(['⏺ Started answering', '❯ ']);

/** A Stop amid the answer of a sandboxed guest: nothing comes back to the field and no hook follows. */
async function stoppedAnswer(provider = 'claude', trusted = false) {
  await setup(provider, trusted);
  const author = guest('One', keys[0]!);
  await ask(author, 'first'); await ask(author, 'second');
  const first = await received(0);
  answering();
  return first;
}

it.each([['before the grace', false], ['after the first look', true]])('closes the round by the journal record written %s, though nobody watches the file', async (_name, late) => {
  const first = await stoppedAnswer();
  const journal = path.join(root, 'journal.jsonl');
  await writeFile(journal, '');
  fakes.setLogFile(journal);
  if (!late) await writeFile(journal, record(1000));
  feed.interrupt(ref, local);
  if (late) {
    await vi.waitFor(async () => expect((await feed.snapshot(ref)).items.at(-1)).toMatchObject({ kind: 'turn', interrupted: true }));
    expect(delivery(first.id)).toBe('submitted');
    await writeFile(journal, record(1000));
  }
  await vi.waitFor(() => expect(delivery(first.id)).toBe('interrupted'));
  expect(feed.restsAfterInterrupt(ref)).toBe(true);
  await vi.waitFor(() => expect(send).toHaveBeenCalledTimes(2));
  // The field was empty: nothing to erase.
  expect(fakes.writes).toEqual(['\x1b']);
});

it('closes the round as soon as the watched journal tells of the interrupt', async () => {
  const first = await stoppedAnswer();
  const journal = path.join(root, 'journal.jsonl');
  await writeFile(journal, record(1000));
  fakes.setLogFile(journal);
  fakes.emitLog();
  await vi.waitFor(() => expect(delivery(first.id)).toBe('interrupted'));
  expect(feed.restsAfterInterrupt(ref)).toBe(true);
  await vi.waitFor(() => expect(send).toHaveBeenCalledTimes(2));
});

it.each(['no record', 'an older record', 'a file outside the roots'])('proves nothing by %s while the agent is still working', async name => {
  const first = await stoppedAnswer();
  const outside = await mkdtemp(path.join(tmpdir(), 'guest-outside-'));
  const file = path.join(name === 'a file outside the roots' ? outside : root, 'journal.jsonl');
  await writeFile(file, name === 'no record' ? '' : record(name === 'an older record' ? -60_000 : 1000));
  // The hook path of a session outside the sandbox; a sandboxed one has it stripped by the receiver.
  feed.onHook(hookRequest({ session_id: 'synthetic', hook_event_name: 'Notification', notification_type: 'auth_success', transcript_path: file }, ref));
  feed.interrupt(ref, local);
  await settled();
  conversation.onReady(ref);
  expect(delivery(first.id)).toBe('submitted');
  expect(feed.restsAfterInterrupt(ref)).toBe(false);
  expect(send).toHaveBeenCalledTimes(1);
  await rm(outside, { recursive: true, force: true });
});

it.each(['a later event', 'a draft'])('marks no rest after %s, record or not', async name => {
  const first = await stoppedAnswer();
  const journal = path.join(root, 'journal.jsonl');
  await writeFile(journal, '');
  fakes.setLogFile(journal);
  if (name === 'a draft') fakes.setProcess({ pid: 1, draft: true });
  feed.interrupt(ref, local);
  await vi.waitFor(async () => expect((await feed.snapshot(ref)).items.at(-1)).toMatchObject({ kind: 'turn', interrupted: true }));
  if (name === 'a later event') hooks({ hook_event_name: 'PreToolUse', tool_name: 'Bash', tool_use_id: 'synthetic', tool_input: {} });
  await writeFile(journal, record(1000));
  await settled();
  expect(feed.restsAfterInterrupt(ref)).toBe(false);
  expect(delivery(first.id)).toBe(name === 'a draft' ? 'interrupted' : 'submitted');
});

it('leaves the answer of a late Stop out and keeps the next round whole', async () => {
  await setup();
  const author = guest('One', keys[0]!);
  await ask(author, 'first'); await ask(author, 'second');
  const first = await received(0);
  shown(first);
  feed.interrupt(ref, local);
  const second = await received(1);
  hooks({ hook_event_name: 'Stop', prompt_id: 'p-0', last_assistant_message: 'Answer of the interrupted round' });
  expect(delivery(second.id)).toBe('submitted');
  hooks({ hook_event_name: 'Stop', prompt_id: 'p-1', last_assistant_message: 'Second answer' });
  await vi.waitFor(() => expect(delivery(second.id)).toBe('done'));
  const texts = createGuestStore(ref).history().map(item => item.text);
  expect(texts).toContain('Second answer');
  expect(texts).not.toContain('Answer of the interrupted round');
});

it('matches the round by its id: an owner prompt interrupted later does not end it', async () => {
  await setup();
  const author = guest('One', keys[0]!);
  await ask(author, 'first');
  const first = await received(0);
  activity = { activity: 'idle' };
  conversation.interrupted(ref, 'owner prompt in the terminal', true);
  conversation.interrupted(ref, guestTurnText({ id: 'another', author: { kind: 'guest', name: 'One' }, text: 'x', attachmentIds: [] }), true);
  expect(delivery(first.id)).toBe('submitted');
});

it('sends the message of the second guest after the first one is revoked mid-turn', async () => {
  await setup();
  const one = guest('One', keys[0]!);
  const two = guest('Two', keys[1]!);
  await ask(one, 'first'); await ask(two, 'second');
  const first = await received(0);
  shown(first);
  const stop = guestLifecycleStop({ currentTurn: target => conversation.currentTurn(target), pty: fakes.deps.pty, hasRun: () => true,
    isTrusted: () => true, grokTurnOpen: () => false, watch: target => feed.watchInterrupt(target) });
  const lifecycle = createGuestLifecycle({ refs: () => [ref], copyPath: () => path.join(root, 'clone'), cleanup: () => {}, stopWriters: async () => {},
    interrupt: stop, canContinue: () => true });
  lifecycle.revokeGuest(ref, one.proof.admissionId);
  expect(fakes.writes[0]).toBe('\x1b');
  await vi.waitFor(() => expect(delivery(first.id)).toBe('interrupted'));
  await vi.waitFor(() => expect(send).toHaveBeenCalledTimes(2));
  expect(send.mock.calls[1]![1].author.name).toBe('Two');
});

it.each([['grok', true, true, ['\x03']], ['grok', true, false, []], ['grok', false, false, ['\x1b']], ['claude', true, false, ['\x1b']], ['kimi', false, false, ['\x1b']]] as const)(
  'stops a %s guest (trusted: %s, open turn: %s) with its own key', async (provider, trusted, open, writes) => {
    await setup(provider, trusted);
    grokTurnOpen = open;
    const spy = vi.spyOn(fakes.deps.pty, 'write');
    feed.interrupt(ref, local);
    expect(fakes.writes).toEqual(writes);
    // A guest terminal takes a key only through the guest capability.
    for (const call of spy.mock.calls) expect(call).toHaveLength(3);
    expect(() => feed.interrupt(ref)).toThrow('local owner');
  });

/** The real guest sender over the real feed: the activity of a silently stopped Claude still says «working». */
async function silentStop(prepare: () => void = () => {}) {
  await setup();
  activity = { activity: 'working' };
  const pty = fakePty();
  pty.paste = true; pty.provider = 'claude';
  const get = pty.manager.get;
  pty.manager.get = target => get(target) && { ...get(target)!, guest: true };
  const typed = () => pty.writes.filter(item => item !== '\r');
  const live = () => ({ activity: { ...activity, need: null, lastEventAt: new Date().toISOString() } });
  const sender = createGuestSender({ pty: pty.manager, activity: { get: live } as unknown as ActivityService,
    wake: { inFlight: () => false, enterDelayMs: 1 }, isGuest: () => true,
    restsAfterInterrupt: target => feed.restsAfterInterrupt(target), spendInterruptRest: target => feed.spendInterruptRest(target) });
  fakes.setProcess({ pid: pty.pid });
  feed.subscribe(ref, local);
  // The first round is typed by a stub (the agent is free then), the next one by the real sender.
  send.mockImplementationOnce(async () => 'submitted');
  send.mockImplementation((target, input) => sender(target, input));
  conversation = createGuestConversation({ send, ownerName: () => 'Owner', agentName: () => 'Agent',
    canSend: target => send.mock.calls.length === 0 || sender.ready(target), atRest: () => guestAtRest(activity) });
  const author = guest('One', keys[0]!);
  await ask(author, 'first'); await ask(author, 'second');
  // `SessionStart` of this process: the sender types only into a hooked one.
  const first = await received(0);
  shown(first);
  prepare();
  feed.interrupt(ref, local);
  await vi.waitFor(() => expect(delivery(first.id)).toBe('interrupted'));
  return { pty, typed, sender, first };
}

it('sends the next message right after a silent Stop, though the activity still says working', async () => {
  const { typed } = await silentStop();
  await vi.waitFor(() => expect(typed()).toHaveLength(1));
  expect(typed()[0]).toContain('Synthetic second');
  // The proof is spent by that send.
  await vi.waitFor(() => expect(feed.restsAfterInterrupt(ref)).toBe(false));
});

it.each([
  ['a hook of work', () => hooks({ hook_event_name: 'PreToolUse', tool_name: 'Bash', tool_use_id: 'synthetic', tool_input: {} })],
  ['an event of the turn', () => feed.delivered(ref, readFileSync(fileURLToPath(new URL('../../../core/src/feed/fixtures/mail/claude-inline.transcript.jsonl', import.meta.url)), 'utf8')
    .split('\n').filter(line => line.includes('"UserPromptSubmit"'))
    .map(line => (JSON.parse(line) as { attachment?: { content?: string[] } }).attachment?.content?.[0]).find(Boolean)!, new Date().toISOString())],
  ['a hook that changes nothing in the feed', () => hooks({ hook_event_name: 'Notification', notification_type: 'auth_success' })],
  ['another process', () => fakes.setProcess({ pid: 1 })],
  ['an exit', () => fakes.emitExit(ref)],
] as const)('goes back to the activity after %s', async (_name, event) => {
  let resting = false;
  let unsubscribe = () => {};
  // Before the round closes nothing is proven; the event comes right after the proof, before the queue moves.
  const { typed } = await silentStop(() => {
    const interrupted = conversation.interrupted.bind(conversation);
    const spy = vi.spyOn(conversation, 'interrupted').mockImplementation((target, prompt, returned) => {
      expect(feed.restsAfterInterrupt(ref)).toBe(true);
      event();
      resting = feed.restsAfterInterrupt(ref);
      interrupted(target, prompt, returned);
    });
    unsubscribe = () => spy.mockRestore();
  });
  unsubscribe();
  await settled();
  expect(resting).toBe(false);
  expect(typed()).toEqual([]);
});

it('proves no rest without the prompt back on the screen', async () => {
  await setup();
  const author = guest('One', keys[0]!);
  await ask(author, 'first');
  await received(0);
  fakes.setScreen(['❯ ']);
  feed.interrupt(ref, local);
  await settled();
  expect(feed.restsAfterInterrupt(ref)).toBe(false);
});

it('watches the turn of a guest revoked between Enter and the prompt hook', async () => {
  await setup('claude', false);
  const one = guest('One', keys[0]!);
  const two = guest('Two', keys[1]!);
  await ask(one, 'first'); await ask(two, 'second');
  await vi.waitFor(() => expect(send).toHaveBeenCalledTimes(1));
  const input = send.mock.calls[0]![1];
  const stop = guestLifecycleStop({ currentTurn: target => conversation.currentTurn(target), pty: fakes.deps.pty, hasRun: () => true,
    isTrusted: () => false, grokTurnOpen: () => false, watch: target => feed.watchInterrupt(target) });
  const lifecycle = createGuestLifecycle({ refs: () => [ref], copyPath: () => path.join(root, 'clone'), cleanup: () => {}, stopWriters: async () => {},
    interrupt: stop, canContinue: () => true });
  lifecycle.revokeGuest(ref, one.proof.admissionId);
  expect(fakes.writes).toEqual([]);
  shown(input);
  // The order of the Host's own hook dispatch.
  const event = { session_id: 'synthetic', hook_event_name: 'UserPromptSubmit', prompt_id: 'p-0', prompt: guestTurnText(input) };
  guestRunHook({ hear: () => conversation.onHook(ref, event), toFeed: () => feed.onHook(hookRequest(event, ref)), turnChanged: () => lifecycle.onTurnChanged(ref) });
  // The lifecycle stops a sandboxed guest with Ctrl+C, as before.
  expect(fakes.writes).toEqual(['\x03']);
  await vi.waitFor(() => expect(delivery(input.id)).toBe('interrupted'));
  await vi.waitFor(() => expect(send).toHaveBeenCalledTimes(2));
});

it('takes a draft of the owner for no proof, whatever it looks like', async () => {
  await setup();
  const author = guest('One', keys[0]!);
  await ask(author, 'first'); await ask(author, 'second');
  const first = await received(0);
  fakes.setScreen(['❯ [Pasted text #1 +20 lines]']);
  fakes.setProcess({ pid: 1, draft: true });
  feed.interrupt(ref, local);
  await settled();
  conversation.onReady(ref);
  expect(delivery(first.id)).toBe('submitted');
  expect(feed.restsAfterInterrupt(ref)).toBe(false);
  // Neither erased nor typed over.
  expect(fakes.writes).toEqual(['\x1b']);
  expect(send).toHaveBeenCalledTimes(1);
  hooks({ hook_event_name: 'Stop', prompt_id: 'p-0', last_assistant_message: 'The real answer' });
  await vi.waitFor(() => expect(delivery(first.id)).toBe('done'));
  expect(createGuestStore(ref).history().map(item => item.text)).toContain('The real answer');
});

it.each(['[Request interrupted by user for tool use]', '[Request interrupted by user]'])(
  'still looks into the journal when an event came within the grace: %s', async text => {
    const first = await stoppedAnswer();
    const journal = path.join(root, 'journal.jsonl');
    await writeFile(journal, record(1000, text));
    fakes.setLogFile(journal);
    feed.interrupt(ref, local);
    hooks({ hook_event_name: 'PreToolUse', tool_name: 'Bash', tool_use_id: 'synthetic', tool_input: {} });
    await vi.waitFor(() => expect(delivery(first.id)).toBe('interrupted'));
    expect((await feed.snapshot(ref)).items.at(-1)).toMatchObject({ kind: 'turn', interrupted: true });
    await vi.waitFor(() => expect(send).toHaveBeenCalledTimes(2));
  });

it('leaves a turn open after an event when the journal says nothing', async () => {
  const first = await stoppedAnswer();
  feed.interrupt(ref, local);
  hooks({ hook_event_name: 'PreToolUse', tool_name: 'Bash', tool_use_id: 'synthetic', tool_input: {} });
  await settled();
  expect(delivery(first.id)).toBe('submitted');
  expect((await feed.snapshot(ref)).items.at(-1)?.kind).not.toBe('turn');
});
