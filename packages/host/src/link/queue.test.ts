import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import {
  addSession, closeSessionLink, closeWorkDb, createSessionLink, createWork, enterSessionLink, LINK_NO_EXPIRY, linkMessages,
  removeLinkPerson, setLinkPersonRights, updateMap,
} from '@parley/core';
import type { LinkPerson, SessionActivity, ShareLink } from '@parley/core';
import type { FeedItem, SessionRef } from '@parley/protocol';
import { parseGuestTurn } from '@parley/protocol/remote';
import type { ActivityService } from '../activity/activity-service.js';
import { PASTE_END, PASTE_START } from '../pty/codex-input.js';
import { createSender } from '../pty/send.js';
import { fakePty, type FakePty } from '../../test/fake-pty.js';
import { createLinkQueue, type LinkQueue, type LinkQueueOptions } from './queue.js';

const ENTER_MS = 150;
const FIVE_MINUTES = 5 * 60_000;
const key = (byte: number) => Buffer.alloc(32, byte).toString('base64url');

let root: string;
let ref: SessionRef;
let link: ShareLink;
let alex: LinkPerson;
let sam: LinkPerson;
let queue: LinkQueue;
let options: LinkQueueOptions;
let send: ReturnType<typeof createSender>;
let pty: FakePty;
/** `null` — the mirror does not know the session. */
let feed: { items: Map<string, FeedItem>; revision: number; epoch: number } | null;
let state: Partial<SessionActivity>;
let compacting: boolean;
let wakeBusy: boolean;
let sends: number;
let ids: number;
/** Remote access is on, and still the one of the link. */
let reachable: boolean;

const activity = () => ({ activity: 'idle', heldByBackground: false, lastEventAt: new Date(1000).toISOString(), ...state }) as SessionActivity;
const advance = (ms = 0) => vi.advanceTimersByTimeAsync(ms);
/** What was pasted into the terminal, oldest first. */
const pasted = () => pty.writes.filter(data => data !== '\r').map(data => data.replace(PASTE_START, '').replace(PASTE_END, ''));
const authors = () => pasted().map(text => { const turn = parseGuestTurn(text); return turn ? `${turn.author.name}: ${turn.text}` : text; });
const enters = () => pty.writes.filter(data => data === '\r').length;
const states = () => linkMessages(link.linkId).map(message => `${message.text}=${message.state}`);
const say = (person: LinkPerson, text: string, clientMsgId = `m${++ids}`) =>
  queue.accept(link, person, { type: 'chat.send', clientMsgId, text, attachmentIds: [] });
function add(item: { kind: string } & Record<string, unknown>) {
  const id = `item-${++ids}`;
  feed!.items.set(id, { id, at: new Date().toISOString(), ...item } as unknown as FeedItem);
  feed!.revision += 1;
  queue.kick(ref);
}
const prompt = (text = pasted().at(-1)!) => add({ kind: 'prompt', text, images: 0 });
const turnEnd = (interrupted = false) => add({ kind: 'turn', durationMs: null, ...(interrupted ? { interrupted: true } : {}) });
/** The sender presses Enter, the agent takes the prompt and finishes its turn. */
async function answered() {
  await advance(ENTER_MS);
  prompt();
  turnEnd();
  await advance();
}
/** A read of the feed that waits until the test lets it go. */
function heldRead() {
  let release!: () => void;
  const wait = new Promise<void>(resolve => { release = resolve; });
  options.mirror = { read: async () => { await wait; return feed; } };
  return release;
}

beforeEach(async () => {
  root = await mkdtemp(path.join(tmpdir(), 'link-queue-'));
  vi.stubEnv('PARLEY_HOME', path.join(root, 'home'));
  const projectPath = path.join(root, 'project');
  await mkdir(projectPath);
  const map = await createWork(projectPath, { title: 'Synthetic' });
  let sessionId = '';
  await updateMap(projectPath, map.work.id, current => { sessionId = addSession(current, { provider: 'claude', label: 'Synthetic', task: '' }).id; });
  ref = { projectPath, workId: map.work.id, sessionId };
  vi.useFakeTimers();
  link = createSessionLink(ref, { rights: 'write', maxPeople: 2, expiresAt: LINK_NO_EXPIRY, showHistory: false, browser: null, webOrigin: 'https://guest.example.test', accessEpoch: 'one' });
  alex = enterSessionLink(link.linkId, key(1), 'Alex').person;
  sam = enterSessionLink(link.linkId, key(2), 'Sam').person;
  pty = fakePty();
  pty.paste = true;
  feed = { items: new Map(), revision: 1, epoch: 1 };
  state = {};
  compacting = false;
  wakeBusy = false;
  sends = 0;
  ids = 0;
  reachable = true;
  send = createSender({
    pty: pty.manager,
    activity: { get: () => ({ activity: activity() }), qwenBlocked: () => false } as unknown as ActivityService,
    wake: { inFlight: () => wakeBusy, enterDelayMs: ENTER_MS },
  });
  options = {
    mirror: { read: async () => feed },
    send: (params, log) => { sends += 1; return send(params, log); },
    process: target => pty.manager.get(target),
    activity: () => ({ activity: activity(), compacting }),
    resume: vi.fn(async () => { pty.live = true; }),
    starting: () => false,
    materials: () => [],
    reachable: () => reachable,
    log: { info: () => {}, warn: () => {}, error: () => {} },
  };
  // Through `options`, so a test may replace a part.
  queue = createLinkQueue({
    mirror: { read: target => options.mirror.read(target) },
    send: (params, log) => options.send(params, log),
    process: target => options.process(target),
    activity: target => options.activity(target),
    resume: target => options.resume(target),
    starting: target => options.starting(target),
    materials: (...args) => options.materials(...args),
    reachable: target => options.reachable(target),
    log: options.log,
  });
});
afterEach(async () => {
  queue.stop();
  vi.useRealTimers();
  closeWorkDb();
  vi.unstubAllEnvs();
  await rm(root, { recursive: true, force: true });
});

it('types the messages of two people and of the owner one at a time, in the order they were accepted', async () => {
  expect(say(alex, 'first')).toMatchObject({ type: 'chat.ack', seq: 1 });
  say(sam, 'second');
  say(alex, 'third');
  await advance();
  expect(authors()).toEqual(['Alex: first']);
  // The owner writes while the Enter of the guest is pending: the sender refuses, nothing is mixed into the field.
  expect(await send({ ref, text: 'owner', submit: true })).toMatchObject({ inserted: false, reason: 'busy' });
  await advance(ENTER_MS);
  prompt();
  const owner = send({ ref, text: 'owner', submit: true });
  await advance(ENTER_MS);
  await owner;
  prompt('owner');
  await advance(10_000);
  expect(authors()).toEqual(['Alex: first', 'owner']);
  turnEnd();
  await advance();
  await answered();
  await answered();
  expect(authors()).toEqual(['Alex: first', 'owner', 'Sam: second', 'Alex: third']);
  expect(enters()).toBe(4);
  expect(states()).toEqual(['first=sent', 'second=sent', 'third=sent']);
  expect(vi.getTimerCount()).toBe(0);
});

it('types a message once however many times it is woken, also while the feed is still being read', async () => {
  const release = heldRead();
  say(alex, 'first');
  for (let index = 0; index < 5; index += 1) queue.kick(ref);
  await advance(5000);
  release();
  queue.kick(ref);
  await advance();
  for (let index = 0; index < 5; index += 1) queue.kick(ref);
  await advance(ENTER_MS);
  await advance(10_000);
  expect(pty.writes).toHaveLength(2);
  expect(sends).toBe(1);
});

it('leaves a draft of the owner alone, also one begun while the feed was being read', async () => {
  const release = heldRead();
  say(alex, 'first');
  pty.humanDraft = true;
  release();
  await advance(10_000);
  expect(pty.writes).toEqual([]);
  expect(states()).toEqual(['first=queued']);
  pty.humanDraft = false;
  await advance(1000);
  expect(authors()).toEqual(['Alex: first']);
});

it('types nothing of an author who lost the right to write, or of a replaced link, while the feed was being read', async () => {
  let release = heldRead();
  say(alex, 'first');
  setLinkPersonRights(link.linkId, alex.personId, 'view');
  release();
  await advance(10_000);
  expect(states()).toEqual(['first=cancelled']);

  release = heldRead();
  say(sam, 'second');
  createSessionLink(ref, { rights: 'write', maxPeople: 2, expiresAt: LINK_NO_EXPIRY, showHistory: false, browser: null, webOrigin: link.webOrigin, accessEpoch: 'one' });
  release();
  await advance(10_000);
  expect(pty.writes).toEqual([]);
  expect(states()).toEqual(['first=cancelled', 'second=cancelled']);
  expect(vi.getTimerCount()).toBe(0);
});

it('waits for a question of the agent, a compaction and a turn; the owner\'s Stop does not stop the queue', async () => {
  state = { activity: 'blocked' };
  say(alex, 'first');
  await advance(2000);
  state = {};
  compacting = true;
  await advance(2000);
  compacting = false;
  state = { activity: 'working' };
  prompt('owner');
  add({ kind: 'tool', toolUseId: 't1', name: 'Bash', input: {}, status: 'running' });
  await advance(60_000);
  expect(pty.writes).toEqual([]);
  state = {};
  turnEnd(true);
  await advance();
  expect(authors()).toEqual(['Alex: first']);
});

it('overrules a feed left in a turn only when the agent rests and the feed has been still for 15 s', async () => {
  state = { activity: 'unseen', quietTurn: true };
  prompt('owner');
  say(alex, 'first');
  await advance(60_000);
  expect(pty.writes).toEqual([]);
  add({ kind: 'notice', text: 'Synthetic' });
  state = { activity: 'unseen' };
  await advance(14_000);
  expect(pty.writes).toEqual([]);
  await advance(1000);
  expect(authors()).toEqual(['Alex: first']);
});

it('lets the activity judge when the feed is not known', async () => {
  feed = null;
  state = { activity: 'working' };
  say(alex, 'first');
  await advance(60_000);
  expect(pty.writes).toEqual([]);
  state = { activity: 'working', heldByBackground: true };
  await advance(1000);
  expect(authors()).toEqual(['Alex: first']);
});

it('waits for the prompt of the message just sent, but no longer than 5 s', async () => {
  say(alex, 'first');
  await advance(ENTER_MS);
  say(sam, 'second');
  await advance(4900);
  expect(pasted()).toHaveLength(1);
  await advance(100);
  expect(authors()).toEqual(['Alex: first', 'Sam: second']);
});

it.each([
  ['loses the right to write', () => setLinkPersonRights(link.linkId, alex.personId, 'view')],
  ['is removed', () => removeLinkPerson(link.linkId, alex.personId)],
])('presses no Enter when the author %s after the paste', async (_name, revoke) => {
  say(alex, 'first');
  say(alex, 'waiting');
  say(sam, 'second');
  await advance();
  revoke();
  queue.kick(ref);
  await advance(ENTER_MS);
  expect(enters()).toBe(0);
  expect(states()).toEqual(['first=cancelled', 'waiting=cancelled', 'second=queued']);
  // The typed text stays in the field of the owner, and nothing is typed over it.
  await advance(60_000);
  expect(pasted()).toHaveLength(1);
  pty.hostDraft = false;
  await advance(1000);
  expect(authors()).toEqual(['Alex: first', 'Sam: second']);
});

it('presses no Enter when the link is closed after the paste, and forgets the session', async () => {
  say(alex, 'first');
  say(sam, 'second');
  await advance();
  closeSessionLink(link.linkId);
  queue.drop(ref);
  await advance(ENTER_MS);
  await advance(10_000);
  expect(enters()).toBe(0);
  expect(pasted()).toHaveLength(1);
  expect(states()).toEqual(['first=cancelled', 'second=cancelled']);
  expect(vi.getTimerCount()).toBe(0);
});

it('accepts a repeated message once', async () => {
  const first = say(alex, 'first', 'same');
  expect(say(alex, 'first', 'same')).toEqual(first);
  await answered();
  expect(say(alex, 'first', 'same')).toEqual(first);
  await advance(10_000);
  expect(authors()).toEqual(['Alex: first']);
  expect(states()).toEqual(['first=sent']);
});

it('says why a message is not accepted', async () => {
  pty.humanDraft = true;
  say(alex, 'first', 'same');
  expect(say(alex, 'other', 'same')).toEqual({ type: 'guest.error', code: 'bad_request' });
  setLinkPersonRights(link.linkId, sam.personId, 'view');
  expect(say(sam, 'no')).toEqual({ type: 'guest.error', code: 'view_only' });
  for (let index = 1; index < 100; index += 1) say(alex, `more ${index}`);
  expect(say(alex, 'over', 'over')).toEqual({ type: 'chat.rejected', clientMsgId: 'over', code: 'queue_full', accepted: false, retry: 'same_clientMsgId' });
  closeSessionLink(link.linkId);
  expect(say(alex, 'late')).toEqual({ type: 'guest.error', code: 'expired' });
});

it('wakes a sleeping session with a message, whatever its last activity was', async () => {
  pty.live = false;
  state = { activity: 'working' };
  options.resume = vi.fn(async () => { pty.live = true; state = {}; });
  say(alex, 'first');
  say(sam, 'second');
  await advance();
  expect(options.resume).toHaveBeenCalledTimes(1);
  expect(authors()).toEqual(['Alex: first']);
});

it('starts the agent once and waits while the launch goes on or stands in the machine queue', async () => {
  pty.live = false;
  options.resume = vi.fn(async () => {});
  options.starting = () => true;
  say(alex, 'first');
  await advance(FIVE_MINUTES);
  expect(options.resume).toHaveBeenCalledTimes(1);
  expect(states()).toEqual(['first=queued']);
  pty.live = true;
  await advance(1000);
  expect(authors()).toEqual(['Alex: first']);
});

it('treats a launch that ended without a process as a failed start, however long it took', async () => {
  pty.live = false;
  // Another launch was already on its way, or the machine queue took it: the start itself does not fail.
  const resume = vi.fn(async () => {});
  options.resume = resume;
  let pending = true;
  options.starting = () => pending;
  say(alex, 'first');
  await advance(FIVE_MINUTES);
  expect(resume).toHaveBeenCalledTimes(1);
  pending = false;
  await advance(2000);
  expect(resume).toHaveBeenCalledTimes(2);
  await advance(60_000);
  expect(resume).toHaveBeenCalledTimes(4);
  expect(states()).toEqual(['first=refused']);
  expect(vi.getTimerCount()).toBe(0);
});

it('repeats a failed start after 5, 15 and 30 s, then refuses the message and tries the next', async () => {
  pty.live = false;
  const resume = vi.fn(async () => { throw new Error('synthetic'); });
  options.resume = resume;
  say(alex, 'first');
  say(sam, 'second');
  await advance();
  for (const [pause, calls] of [[5000, 2], [15_000, 3], [30_000, 4]] as const) {
    queue.kick(ref);
    await advance(pause - 1);
    expect(resume).toHaveBeenCalledTimes(calls - 1);
    await advance(1);
    expect(resume).toHaveBeenCalledTimes(calls);
  }
  // The fifth call is already the first one for the next message.
  expect(states()).toEqual(['first=refused', 'second=queued']);
  await advance(1);
  expect(resume).toHaveBeenCalledTimes(5);
  await advance(50_001);
  expect(states()).toEqual(['first=refused', 'second=refused']);
  expect(vi.getTimerCount()).toBe(0);
});

it('counts a process that dies before the message as a failed start', async () => {
  pty.live = false;
  compacting = true;
  say(alex, 'first');
  await advance();
  for (const pause of [5000, 15_000, 30_000]) {
    pty.live = false;
    queue.kick(ref);
    await advance(pause);
  }
  expect(options.resume).toHaveBeenCalledTimes(4);
  pty.live = false;
  queue.kick(ref);
  await advance();
  expect(states()).toEqual(['first=refused']);
});

it('types a message again when the process is replaced between the paste and Enter', async () => {
  say(alex, 'first');
  await advance();
  // A new process: another pid and an empty field.
  pty.pid += 1;
  pty.hostDraft = false;
  await advance(ENTER_MS);
  expect(enters()).toBe(0);
  expect(states()).toEqual(['first=queued']);
  await advance(999);
  expect(pasted()).toHaveLength(1);
  await advance(1);
  await advance(ENTER_MS);
  expect(authors()).toEqual(['Alex: first', 'Alex: first']);
  expect(enters()).toBe(1);
  expect(states()).toEqual(['first=sent']);
});

it.each([
  ['the owner types', () => { pty.humanDraft = true; pty.emitDraft(ref); pty.humanDraft = false; }],
  ['the agent asks', () => { state = { activity: 'blocked' }; }],
])('leaves the outcome unknown when %s before Enter, and goes on once the field is free', async (_name, interfere) => {
  say(alex, 'first');
  say(sam, 'second');
  await advance();
  interfere();
  await advance(ENTER_MS);
  expect(enters()).toBe(0);
  expect(states()).toEqual(['first=unknown', 'second=queued']);
  state = {};
  await advance(60_000);
  expect(pasted()).toHaveLength(1);
  pty.hostDraft = false;
  await advance(1000);
  expect(authors()).toEqual(['Alex: first', 'Sam: second']);
});

it('leaves the outcome unknown after a failed write of Enter and never types the message again', async () => {
  const write = pty.manager.write;
  pty.manager.write = (target, data) => {
    if (data === '\r') throw new Error('synthetic');
    write(target, data);
  };
  say(alex, 'first');
  await advance(ENTER_MS);
  pty.hostDraft = false;
  await advance(60_000);
  expect(states()).toEqual(['first=unknown']);
  expect(sends).toBe(1);
});

it('asks a refusing sender again every second and gives up after five minutes', async () => {
  wakeBusy = true;
  say(alex, 'first');
  await advance();
  for (let index = 0; index < 5; index += 1) queue.kick(ref);
  await advance(999);
  expect(sends).toBe(1);
  await advance(FIVE_MINUTES - 1000);
  expect(states()).toEqual(['first=queued']);
  await advance(1000);
  expect(states()).toEqual(['first=refused']);
  expect(pty.writes).toEqual([]);
  expect(vi.getTimerCount()).toBe(0);
});

it('counts the five minutes anew after a wait for the session', async () => {
  wakeBusy = true;
  say(alex, 'first');
  await advance(FIVE_MINUTES - 10_000);
  compacting = true;
  await advance(FIVE_MINUTES);
  compacting = false;
  await advance(FIVE_MINUTES - 10_000);
  expect(states()).toEqual(['first=queued']);
});

it('refuses at once a text the terminal cannot take', async () => {
  // Every slash is escaped in the frame, which then exceeds the limit of the sender.
  say(alex, '/'.repeat(16 * 1024));
  say(sam, 'second');
  await advance(ENTER_MS);
  expect(linkMessages(link.linkId).map(message => message.state)).toEqual(['refused', 'sent']);
  expect(authors()).toEqual(['Sam: second']);
});

it('types the files of a message into the frame, and refuses it when they are unavailable', async () => {
  options.materials = vi.fn((_link, message) => {
    if (message.text === 'lost') throw new Error('synthetic');
    return [{ attachmentId: 'a1', mime: 'text/plain', size: 1, path: 'synthetic.txt' }];
  });
  say(alex, 'lost');
  say(sam, 'kept');
  await advance(ENTER_MS);
  expect(states()).toEqual(['lost=refused', 'kept=sent']);
  expect(JSON.parse(pasted()[0]!)).toMatchObject({ text: 'kept', materials: [{ attachmentId: 'a1', path: 'synthetic.txt' }] });
});

it('stops during a send: the outcome is recorded and nothing else is typed', async () => {
  say(alex, 'first');
  say(sam, 'second');
  await advance();
  queue.stop();
  await advance(60_000);
  queue.kick(ref);
  await advance(60_000);
  expect(states()).toEqual(['first=sent', 'second=queued']);
  expect(pasted()).toHaveLength(1);
  expect(vi.getTimerCount()).toBe(0);
});

it('stops during a read of the feed or a start of the agent without touching the message', async () => {
  const release = heldRead();
  say(alex, 'first');
  queue.stop();
  release();
  await advance(60_000);
  expect(pty.writes).toEqual([]);

  // The last start of the agent fails after the Host began to stop: the message is not given up.
  pty.live = false;
  let fail!: (error: Error) => void;
  let starts = 0;
  options.resume = () => new Promise((_resolve, reject) => { starts += 1; fail = reject; });
  queue = createLinkQueue(options);
  queue.kick(ref);
  for (const pause of [5000, 15_000, 30_000]) {
    fail(new Error('synthetic'));
    await advance(pause);
  }
  expect(starts).toBe(4);
  queue.stop();
  fail(new Error('synthetic'));
  await advance(60_000);
  expect(states()).toEqual(['first=queued']);
  expect(vi.getTimerCount()).toBe(0);
});

it('continues the waiting messages of an earlier Host once kicked', async () => {
  queue.stop();
  say(alex, 'first');
  queue = createLinkQueue(options);
  queue.kick(ref);
  await advance(ENTER_MS);
  expect(authors()).toEqual(['Alex: first']);
  expect(states()).toEqual(['first=sent']);
});

it('neither types nor starts an agent while remote access is off, and types the waiting message once it is back', async () => {
  reachable = false;
  say(alex, 'first');
  await advance(10_000);
  expect(pty.writes).toEqual([]);
  pty.live = false;
  await advance(10_000);
  expect(options.resume).not.toHaveBeenCalled();
  expect(states()).toEqual(['first=queued']);
  pty.live = true;
  reachable = true;
  await advance(1000);
  expect(authors()).toEqual(['Alex: first']);
});

it('does not press Enter when remote access was turned off after the paste', async () => {
  say(alex, 'first');
  await advance();
  expect(authors()).toEqual(['Alex: first']);
  reachable = false;
  await advance(ENTER_MS);
  expect(enters()).toBe(0);
  expect(states()).toEqual(['first=cancelled']);
});
