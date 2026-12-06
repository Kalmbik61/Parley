import { appendFile, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import type { FeedItem } from '@parley/core';
import type { SessionRef } from '@parley/protocol';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { fakeClient, fakeFeedDeps, REF, silentLog, type FakeFeedDeps } from '../../test/feed-fakes.js';
import { createGrokJournalSessions } from '../grok/journal-session.js';
import type { PtyManager } from '../pty/pty-manager.js';
import { createFeedService, type FeedService } from './feed-service.js';
import { readGrokFeed, writeGrokFeed } from './grok-feed.js';

const IDS = {
  'two-turns': 'f3e932e2-0c8d-4120-ae5a-5159659e9ca8',
  interactions: '550e07a8-a977-4be6-aa4e-6ec59c56fd01',
  'paste-cancel': '8f705a77-ec20-4b0f-8ccc-4dce573b9a3b',
  // two-turns continued by a second process of the same conversation.
  resumed: 'f3e932e2-0c8d-4120-ae5a-5159659e9ca8',
} as const;
type Name = keyof typeof IDS;
const cwd = '/tmp/grok-probe/project';

let root: string;
const services: FeedService[] = [];
beforeEach(async () => { root = await mkdtemp(path.join(tmpdir(), 'parley-grok-journal-feed-')); });
afterEach(async () => {
  for (const service of services.splice(0)) await service.stop();
  await rm(root, { recursive: true, force: true });
});

/**
 * What a resumed process appends (facts 18, 19, 21): `promptIndex` and `turn_number` go on, while `eventId` and
 * `chunkId` start again and repeat those of earlier records with other content.
 */
function secondProcess(file: 'updates.jsonl' | 'events.jsonl'): string {
  if (file === 'events.jsonl') {
    return [2, 3].map(turn => event('turn_started', { turn_number: turn }) + event('turn_ended', { outcome: 'completed' })).join('');
  }
  const row = (ms: number, sessionUpdate: string, extra: Record<string, unknown>, meta: Record<string, unknown>) =>
    JSON.stringify({ timestamp_us: 1_796_499_400_000_000 + ms * 1000, method: 'session/update',
      params: { sessionId: IDS.resumed, update: { sessionUpdate, ...extra }, _meta: meta } }) + '\n';
  const earlier = (n: number) => ({ eventId: `${IDS.resumed}-${n}` });
  const chunk = { promptId: 'second-process', chunkId: 1 };
  const text = (value: string) => ({ content: { type: 'text', text: value } });
  const asked = (value: string, promptIndex: number) => ({ ...text(value), _meta: { promptIndex } });
  const call = { toolCallId: 'call-resumed', title: 'Execute `echo resumed`' };
  return row(1, 'user_message_chunk', asked('third prompt', 2), earlier(3))
    + row(2, 'agent_message_chunk', text('third answer'), earlier(34))
    + row(3, 'tool_call', { ...call, rawInput: { command: 'echo resumed' } }, earlier(55))
    + row(4, 'tool_call_update', { toolCallId: call.toolCallId, status: 'completed', rawOutput: 'resumed' }, earlier(57))
    + row(5, 'agent_message_chunk', text('third tail'), chunk)
    + row(6, 'turn_completed', { stop_reason: 'end_turn' }, earlier(39))
    + row(7, 'user_message_chunk', asked('fourth prompt', 3), earlier(41))
    + row(8, 'agent_message_chunk', text('fourth answer'), chunk)
    + row(9, 'turn_completed', { stop_reason: 'end_turn' }, earlier(83));
}

const recorded = async (name: Name, file: 'updates.jsonl' | 'events.jsonl') => {
  const stored = await readFile(new URL(`../grok/fixtures/journals/${name === 'resumed' ? 'two-turns' : name}/${file}`, import.meta.url), 'utf8');
  return name === 'resumed' ? stored + secondProcess(file) : stored;
};
const home = () => path.join(root, 'grok-home');
const dirOf = (id: string) => path.join(home(), 'sessions', encodeURIComponent(cwd), id);
const ref = (): SessionRef => ({ ...REF, projectPath: path.join(root, 'project') });

async function writeJournal(id: string, updates: string, events: string) {
  await mkdir(dirOf(id), { recursive: true });
  await writeFile(path.join(dirOf(id), 'updates.jsonl'), updates);
  await writeFile(path.join(dirOf(id), 'events.jsonl'), events);
}
const copy = async (name: Name) =>
  writeJournal(IDS[name], await recorded(name, 'updates.jsonl'), await recorded(name, 'events.jsonl'));

function service(id: string, now?: () => number, grokInterrupt?: (ref: SessionRef) => boolean): { feed: FeedService; fake: FakeFeedDeps } {
  const fake = fakeFeedDeps([{ ref: ref(), provider: 'grok', providerSessionId: id, grokBinding: { home: home(), cwd } }]);
  fake.setProcess(null);
  const feed = createFeedService(fake.deps, { imagesDir: path.join(root, 'images'), batchMs: 5, ...(now ? { now } : {}),
    ...(grokInterrupt ? { grokInterrupt } : {}) });
  services.push(feed);
  return { feed, fake };
}

/** The feed of a session whose native TUI runs: the journal reading is bound to its PTY. */
function live(id: string, view?: string[]) {
  const built = service(id, undefined, target => journal.interrupt(target));
  let pid: number | undefined;
  const pty = { on: built.fake.deps.pty.on, get: () => pid === undefined ? undefined
    : { pid, provider: 'grok', grokTerminal: true, startedAt: 0, hasDraft: () => false },
  // Without a screen the TUI shows nothing: no dialog is recognized and no turn is abandoned.
  ...(view === undefined ? {} : { screenText: () => view }) } as unknown as PtyManager;
  built.fake.deps.pty.get = pty.get;
  const journal = createGrokJournalSessions({ pty, log: silentLog(), feed: built.feed.grokJournal, ended: built.feed.grokJournalEnd,
    card: built.feed.grokJournalCard, cardDone: built.feed.grokJournalCardDone, abandoned: built.feed.grokJournalAbandon,
    activity: vi.fn(), readyChanged: vi.fn() });
  return {
    ...built,
    start(next = 7) {
      journal.prepare(ref(), { home: home(), cwd, sessionId: id });
      pid = next;
      built.fake.emitStart(ref());
    },
    exit() { pid = undefined; built.fake.emitExit(ref()); },
    turnOpen: () => journal.state(ref())?.turnOpen,
  };
}

const items = async (feed: FeedService) => (await feed.snapshot(ref())).items;
const of = <K extends FeedItem['kind']>(list: readonly FeedItem[], kind: K) =>
  list.filter((item): item is Extract<FeedItem, { kind: K }> => item.kind === kind);

it('loads two recorded turns with exact prompts, texts and tool rows', async () => {
  await copy('two-turns');
  const list = await items(service(IDS['two-turns']).feed);
  expect(of(list, 'prompt').map(item => item.text)).toEqual([
    'Reply with exactly the text PROBE-ONE and nothing else.',
    'Run the shell command `echo probe-two` and report its output.',
  ]);
  expect(of(list, 'text').map(item => item.text)).toEqual([
    'PROBE-ONE', "I'll run that command and report the output.", expect.stringContaining('probe-two'),
  ]);
  expect(of(list, 'text').every(item => !item.streaming)).toBe(true);
  expect(of(list, 'tool')).toEqual([expect.objectContaining({ status: 'done', name: 'Execute `echo probe-two`' })]);
  expect(of(list, 'turn')).toHaveLength(2);
  expect(of(list, 'turn').some(item => item.interrupted)).toBe(false);
  expect(list.map(item => item.kind)).toEqual(['prompt', 'text', 'turn', 'prompt', 'text', 'tool', 'text', 'turn']);
  expect(list[0]!.at).toBe('2026-12-05T19:35:56.493Z');
});

it('loads the recorded interactions with the written file as a diff and every turn closed', async () => {
  await copy('interactions');
  const list = await items(service(IDS.interactions).feed);
  expect(of(list, 'prompt').map(item => item.text)[0]).toBe(
    'Create a file named probe.txt in the current directory containing the single line hello. Use your file writing tool, not the shell.');
  expect(of(list, 'prompt')).toHaveLength(4);
  expect(of(list, 'turn')).toHaveLength(4);
  expect(of(list, 'tool').some(item => item.status === 'running')).toBe(false);
  const write = of(list, 'tool').find(item => item.name === 'Write `/tmp/grok-probe/project/probe.txt`');
  expect(write?.patch?.flatMap(hunk => hunk.lines)).toContain('+hello');
  expect(of(list, 'text').map(item => item.text)).toEqual(expect.arrayContaining(['Blue', 'HTTP/2 200']));
});

it('marks the cancelled turn of the recorded paste as interrupted and keeps the pasted newline', async () => {
  await copy('paste-cancel');
  const list = await items(service(IDS['paste-cancel']).feed);
  expect(of(list, 'prompt')[0]!.text).toBe('Reply with exactly: LINE-A\nthen on a second line: LINE-B');
  expect(of(list, 'turn').map(item => item.interrupted === true)).toEqual([false, true]);
});

it('keeps every record of a resumed conversation although its event ids repeat', async () => {
  await copy('resumed');
  const list = await items(service(IDS.resumed).feed);
  expect(of(list, 'prompt').map(item => item.text)).toEqual([
    'Reply with exactly the text PROBE-ONE and nothing else.',
    'Run the shell command `echo probe-two` and report its output.',
    'third prompt', 'fourth prompt',
  ]);
  expect(of(list, 'text').map(item => item.text)).toEqual([
    'PROBE-ONE', "I'll run that command and report the output.", expect.stringContaining('probe-two'),
    'third answer', 'third tail', 'fourth answer',
  ]);
  expect(of(list, 'tool').map(item => [item.name, item.status])).toEqual([
    ['Execute `echo probe-two`', 'done'], ['Execute `echo resumed`', 'done'],
  ]);
  expect(of(list, 'turn').map(item => item.interrupted === true)).toEqual([false, false, false, false]);
});

it.each(Object.keys(IDS) as Name[])('feeds %s in pieces with the same result as one read, and again after a restart', async name => {
  await copy(name);
  const first = service(IDS[name]).feed;
  const whole = await items(first);
  // Neither the journal nor the cache of that load is left for the live reading below.
  await first.stop();
  await rm(dirOf(IDS[name]), { recursive: true });
  await rm(ref().projectPath, { recursive: true, force: true });

  const session = live(IDS[name]);
  const client = fakeClient();
  session.feed.subscribe(ref(), client);
  session.start();
  expect(await items(session.feed)).toEqual([]);
  const updates = Buffer.from(await recorded(name, 'updates.jsonl'));
  const events = Buffer.from(await recorded(name, 'events.jsonl'));
  await writeJournal(IDS[name], '', '');
  const pieces = 5;
  for (let part = 0; part < pieces; part++) {
    // Cuts fall in the middle of lines.
    const slice = (data: Buffer) => data.subarray(Math.floor(data.length * part / pieces), Math.floor(data.length * (part + 1) / pieces));
    await appendFile(path.join(dirOf(IDS[name]), 'updates.jsonl'), slice(updates));
    await appendFile(path.join(dirOf(IDS[name]), 'events.jsonl'), slice(events));
    await new Promise(resolve => setTimeout(resolve, 200));
  }
  await vi.waitFor(async () => expect(await items(session.feed)).toEqual(whole), { timeout: 4000 });
  const ids = whole.map(item => item.id);
  expect(new Set(ids).size).toBe(ids.length);

  // The deltas end in the same set.
  await vi.waitFor(() => {
    const seen = new Map<string, FeedItem>();
    for (const message of client.sent) {
      if (!('event' in message) || message.event !== 'feed.changed') continue;
      const data = message.data as { upsert: FeedItem[]; removed: string[] };
      for (const item of data.upsert) seen.set(item.id, item);
      for (const id of data.removed) seen.delete(id);
    }
    expect([...seen.keys()]).toEqual(ids);
  });

  session.exit();
  expect(await items(service(IDS[name]).feed)).toEqual(whole);
});

it('replaces a cached history with the journal of the resumed process, without duplicates', async () => {
  const id = IDS['two-turns'];
  const stale: FeedItem[] = [{ kind: 'prompt', id: 'grok:prompt:40', at: '2026-12-05T10:00:00.000Z', text: 'from the cache', images: 0 }];
  await writeGrokFeed(ref(), id, stale);
  const session = live(id);
  expect((await items(session.feed)).map(item => item.id)).toContain('grok:prompt:40');
  await copy('two-turns');
  session.start();
  await vi.waitFor(async () => expect(of(await items(session.feed), 'prompt')).toHaveLength(2));
  expect((await items(session.feed)).map(item => item.id)).not.toContain('grok:prompt:40');
  const list = await items(session.feed);
  session.exit();
  await session.feed.stop();
  // The cache of the ended conversation holds what the journal gave.
  expect((await readGrokFeed(ref(), id))?.items).toEqual(list);
});

it('keeps the cache when there is no journal, and stays empty without both', async () => {
  const id = IDS['two-turns'];
  expect(await items(service(id).feed)).toEqual([]);
  await writeGrokFeed(ref(), id, [{ kind: 'prompt', id: 'grok:prompt:1', at: '2026-12-05T10:00:00.000Z', text: 'cached', images: 0 }]);
  await mkdir(dirOf(id), { recursive: true });
  expect(of(await items(service(id).feed), 'prompt').map(item => item.text)).toEqual(['cached']);
});

const update = (sessionUpdate: string, extra: Record<string, unknown> = {}, ms = 1000) => JSON.stringify({
  timestamp_us: 1_796_499_000_000_000 + ms * 1000, method: 'session/update',
  params: { sessionId: IDS['two-turns'], update: { sessionUpdate, ...extra }, _meta: { eventId: `${sessionUpdate}-${ms}` } },
}) + '\n';
const prompt = (text: string, promptIndex: number, ms: number) =>
  update('user_message_chunk', { content: { type: 'text', text }, _meta: { promptIndex } }, ms);
const answer = (text: string, ms: number) => update('agent_message_chunk', { content: { type: 'text', text } }, ms);
const event = (type: string, extra: Record<string, unknown>) => JSON.stringify({ ts: '2026-12-05T19:30:09.000Z', type, ...extra }) + '\n';

it('skips unknown update kinds without errors', async () => {
  const unknown = ['hook_execution', 'agent_thought_chunk', 'plan', 'background_tasks', 'subagent_spawned', 'brand_new_kind']
    .map((kind, index) => update(kind, { content: { type: 'text', text: 'noise' }, entries: [] }, 2000 + index)).join('');
  await writeJournal(IDS['two-turns'], prompt('hello', 0, 1) + unknown + 'broken\n' + answer('done', 3000) +
    update('turn_completed', { stop_reason: 'end_turn' }, 4000), event('brand_new_event', {}));
  const { feed, fake } = service(IDS['two-turns']);
  expect((await items(feed)).map(item => item.kind)).toEqual(['prompt', 'text', 'turn']);
  expect(fake.log.warn).not.toHaveBeenCalled();
});

it('closes a turn that events.jsonl ended without turn_completed, cold and live', async () => {
  const id = IDS['two-turns'];
  const events = event('turn_started', { turn_number: 0 }) + event('turn_ended', { outcome: 'completed' }) +
    event('turn_started', { turn_number: 1 }) + event('turn_ended', { outcome: 'error' });
  await writeJournal(id, prompt('first', 0, 1) + answer('one', 2) + prompt('second', 1, 3) + answer('two', 4), events);
  const cold = await items(service(id).feed);
  expect(of(cold, 'turn').map(item => item.interrupted === true)).toEqual([false, true]);

  const session = live(id);
  session.start();
  await vi.waitFor(async () => expect(of(await items(session.feed), 'turn')).toHaveLength(2), { timeout: 4000 });
  expect(await items(session.feed)).toEqual(cold);
});

it('leaves a running turn open while the process lives and closes it after a last read on exit', async () => {
  const id = IDS['two-turns'];
  await writeJournal(id, prompt('long work', 0, 1), event('turn_started', { turn_number: 0 }));
  const session = live(id);
  session.start();
  await vi.waitFor(async () => expect(of(await items(session.feed), 'prompt')).toHaveLength(1));
  expect(of(await items(session.feed), 'turn')).toEqual([]);
  await appendFile(path.join(dirOf(id), 'updates.jsonl'), answer('half', 2));
  session.exit();
  await vi.waitFor(async () => expect(of(await items(session.feed), 'turn')).toEqual([expect.objectContaining({ interrupted: true })]));
  expect(of(await items(session.feed), 'text').map(item => item.text)).toEqual(['half']);
  // Without a process the same open turn is over for a cold load too.
  expect(of(await items(service(id).feed), 'turn')).toEqual([expect.objectContaining({ interrupted: true })]);
});

it('takes a prompt of an open turn for a new one unless it is a block of the same prompt, cold and live', async () => {
  const id = IDS['two-turns'];
  // A turn the TUI abandoned has no end; the next prompt repeats its `promptIndex` (live re-check, D3).
  const abandoned = prompt('first', 0, 1) + answer('one', 2) + prompt('second', 0, 5001) + answer('two', 5002) +
    update('turn_completed', { stop_reason: 'end_turn' }, 5003);
  await writeJournal(id, abandoned, event('turn_started', { turn_number: 0 }));
  const shape = (list: readonly FeedItem[]) => list.map(item => item.kind === 'prompt' || item.kind === 'text' ? item.text
    : item.kind === 'turn' ? `turn:${item.interrupted === true}` : item.kind);
  const cold = await items(service(id).feed);
  expect(shape(cold)).toEqual(['first', 'one', 'turn:true', 'second', 'two', 'turn:false']);

  const session = live(id);
  session.start();
  await vi.waitFor(async () => expect(of(await items(session.feed), 'turn')).toHaveLength(2), { timeout: 4000 });
  expect(await items(session.feed)).toEqual(cold);
});

it('keeps the interrupted mark of an abandoned turn whose number the next turn reuses, whole, cold and in pieces', async () => {
  const id = IDS['two-turns'];
  // Grok does not count a prompt abandoned before its first token: the next prompt has the same promptIndex and turn_number (E2).
  const updates = prompt('first', 0, 1) + prompt('second', 0, 2001) + answer('two', 2002) +
    update('turn_completed', { stop_reason: 'end_turn' }, 2003);
  const events = event('turn_started', { turn_number: 0 }) + event('turn_started', { turn_number: 0 }) +
    event('turn_ended', { outcome: 'completed' });
  const marks = (list: readonly FeedItem[]) => of(list, 'turn').map(item => item.interrupted === true);
  await writeJournal(id, updates, events);
  const cold = await items(service(id).feed);
  expect(marks(cold)).toEqual([true, false]);

  const whole = live(id);
  whole.start();
  await vi.waitFor(async () => expect(marks(await items(whole.feed))).toEqual([true, false]), { timeout: 4000 });
  expect(await items(whole.feed)).toEqual(cold);
  await whole.feed.stop();

  await rm(dirOf(id), { recursive: true });
  await rm(ref().projectPath, { recursive: true, force: true });
  const pieces = live(id);
  pieces.start();
  await writeJournal(id, '', '');
  const parts = 4;
  for (let part = 0; part < parts; part++) {
    const slice = (data: string) => Buffer.from(data).subarray(Math.floor(data.length * part / parts), Math.floor(data.length * (part + 1) / parts));
    await appendFile(path.join(dirOf(id), 'events.jsonl'), slice(events));
    await appendFile(path.join(dirOf(id), 'updates.jsonl'), slice(updates));
    await new Promise(resolve => setTimeout(resolve, 200));
  }
  await vi.waitFor(async () => expect(marks(await items(pieces.feed))).toEqual([true, false]), { timeout: 4000 });
});

it('keeps two blocks of one prompt, less than a second apart, as one prompt', async () => {
  const id = IDS['two-turns'];
  await writeJournal(id, prompt('part one', 0, 1) + prompt('part two', 0, 500) + answer('done', 600) +
    update('turn_completed', { stop_reason: 'end_turn' }, 700), event('turn_started', { turn_number: 0 }));
  const list = await items(service(id).feed);
  expect(of(list, 'prompt').map(item => item.text)).toEqual(['part one']);
  expect(of(list, 'turn')).toHaveLength(1);
});

it('closes a turn the TUI abandoned as interrupted and ignores the records written when the process exits', async () => {
  const id = IDS['two-turns'];
  const view = (await readFile(new URL('../grok/fixtures/screens/prompt-restored-after-interrupt.txt', import.meta.url), 'utf8'))
    .split('\n').map(row => row.trimEnd());
  const stamp = new Date().toISOString();
  await writeJournal(id, update('user_message_chunk', { content: { type: 'text', text: 'Count to 300' }, _meta: { promptIndex: 2 } }, 1) ,
    JSON.stringify({ ts: stamp, type: 'turn_started', turn_number: 2 }) + '\n');
  const session = live(id, view);
  session.start();
  await vi.waitFor(async () => expect(of(await items(session.feed), 'prompt')).toHaveLength(1));
  await vi.waitFor(async () => expect(of(await items(session.feed), 'turn')).toEqual([expect.objectContaining({ interrupted: true })]),
    { timeout: 5000 });
  const closed = await items(session.feed);
  await appendFile(path.join(dirOf(id), 'updates.jsonl'), update('turn_completed', { stop_reason: 'interrupted' }, 9000));
  await appendFile(path.join(dirOf(id), 'events.jsonl'), JSON.stringify({ ts: new Date().toISOString(), type: 'turn_ended', outcome: 'interrupted' }) + '\n');
  session.exit();
  await new Promise(resolve => setTimeout(resolve, 400));
  expect(await items(session.feed)).toEqual(closed);
});

it('rebuilds from zero when the journal gets shorter', async () => {
  const id = IDS['two-turns'];
  await writeJournal(id, prompt('a long first prompt of the old file', 0, 1) + answer('old answer', 2), '');
  const session = live(id);
  session.start();
  await vi.waitFor(async () => expect(of(await items(session.feed), 'text')).toHaveLength(1));
  await writeFile(path.join(dirOf(id), 'updates.jsonl'), prompt('new', 0, 3));
  await vi.waitFor(async () => expect((await items(session.feed)).map(item => item.kind === 'prompt' ? item.text : item.kind)).toEqual(['new']));
});

it('stops a running turn of the native TUI with one Ctrl+C per turn and writes not a byte outside a turn', async () => {
  const id = IDS['two-turns'];
  await writeJournal(id, prompt('long work', 0, 1), event('turn_started', { turn_number: 0 }));
  const session = live(id);
  session.start();
  await vi.waitFor(() => expect(session.turnOpen()).toBe(true));
  session.feed.interrupt(ref());
  // A second Ctrl+C on a TUI that is free again would close it (live check L9).
  session.feed.interrupt(ref());
  expect(session.fake.writes).toEqual(['\x03']);
  await appendFile(path.join(dirOf(id), 'events.jsonl'), event('turn_ended', { outcome: 'cancelled' }));
  await vi.waitFor(() => expect(session.turnOpen()).toBe(false), { timeout: 4000 });
  session.feed.interrupt(ref());
  expect(session.fake.writes).toEqual(['\x03']);
  await appendFile(path.join(dirOf(id), 'events.jsonl'), event('turn_started', { turn_number: 1 }));
  await vi.waitFor(() => expect(session.turnOpen()).toBe(true), { timeout: 4000 });
  session.feed.interrupt(ref());
  session.feed.interrupt(ref());
  expect(session.fake.writes).toEqual(['\x03', '\x03']);
});

it('leaves a Grok session without a native terminal to its own cancel', async () => {
  await copy('two-turns');
  const built = service(IDS['two-turns']);
  expect(() => built.feed.interrupt(ref())).toThrow('Cancel the active Grok ACP prompt instead');
  expect(built.fake.writes).toEqual([]);
});
