import { readFileSync } from 'node:fs';
import { appendFile, copyFile, mkdir, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import type { FeedCard, FeedDecision, FeedItem } from '@parley/core';
import type { SessionRef } from '@parley/protocol';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { fakeFeedDeps, REF, silentLog } from '../../test/feed-fakes.js';
import { createGrokJournalSessions, type GrokJournalSessions } from '../grok/journal-session.js';
import type { PtyManager } from '../pty/pty-manager.js';
import { createFeedService, type FeedService } from './feed-service.js';

const ID = '550e07a8-a977-4be6-aa4e-6ec59c56fd01';
const cwd = '/tmp/grok-probe/project';
const STARTED = Date.parse('2026-12-05T19:37:00.000Z');
const fixture = (file: string) => new URL(`../grok/fixtures/${file}`, import.meta.url);
const read = (file: string) => readFileSync(fixture(file), 'utf8');
const screen = (name: string) => read(`screens/${name}.txt`).split('\n').map(line => line.trimEnd());
const idle = screen('idle-after-turn');

let root: string;
const cleanups: Array<() => Promise<void>> = [];
beforeEach(async () => { root = await mkdtemp(path.join(tmpdir(), 'parley-grok-cards-')); });
afterEach(async () => {
  for (const cleanup of cleanups.splice(0)) await cleanup();
  await rm(root, { recursive: true, force: true });
});

const home = () => path.join(root, 'grok-home');
const dir = () => path.join(home(), 'sessions', encodeURIComponent(cwd), ID);
const ref = (): SessionRef => ({ ...REF, projectPath: path.join(root, 'project') });

async function write(updates: string[], events: string[] = []) {
  await mkdir(dir(), { recursive: true });
  await appendFile(path.join(dir(), 'updates.jsonl'), updates.map(line => line + '\n').join(''));
  await appendFile(path.join(dir(), 'events.jsonl'), events.map(line => line + '\n').join(''));
}
const plan = async () => {
  await mkdir(dir(), { recursive: true });
  await copyFile(fixture('journals/interactions/plan.md'), path.join(dir(), 'plan.md'));
};

/** The feed and the journal reading of a native Grok TUI whose screen and input the test drives. */
function live(options: { confirmMs?: number } = {}) {
  const fake = fakeFeedDeps([{ ref: ref(), provider: 'grok', providerSessionId: ID, grokBinding: { home: home(), cwd } }]);
  fake.setProcess(null);
  const terminal = { pid: undefined as number | undefined, revision: 0, screen: idle, keys: [] as string[] };
  const feed: FeedService = createFeedService(fake.deps, { imagesDir: path.join(root, 'images'), batchMs: 5,
    grokDecide: (target, cardId, decision) => journal.decide(target, cardId, decision) });
  const pty = {
    on: fake.deps.pty.on,
    get: () => terminal.pid === undefined ? undefined : { pid: terminal.pid, provider: 'grok', grokTerminal: true,
      startedAt: STARTED, hasDraft: () => false, rawInputRevision: () => terminal.revision },
    screenText: () => terminal.screen,
    write: (_ref: SessionRef, data: string) => { terminal.keys.push(data); },
  } as unknown as PtyManager;
  fake.deps.pty.get = pty.get;
  const consumed = { events: 0 };
  const journal: GrokJournalSessions = createGrokJournalSessions({
    pty, log: silentLog(),
    feed: (target, reading) => { consumed.events += reading.batch.events.length; return feed.grokJournal(target, reading); },
    ended: feed.grokJournalEnd, card: feed.grokJournalCard, cardDone: feed.grokJournalCardDone,
    activity: vi.fn(), readyChanged: vi.fn(), ...options,
  });
  const exit = () => { if (terminal.pid === undefined) return; terminal.pid = undefined; fake.emitExit(ref()); };
  cleanups.push(async () => {
    exit();
    await new Promise(resolve => setTimeout(resolve, 20));
    await feed.stop();
  });
  const snapshot = () => feed.snapshot(ref());
  const cards = async () => (await snapshot()).items.filter((item): item is FeedCard =>
    item.kind === 'permission' || item.kind === 'question' || item.kind === 'plan');
  return {
    fake, feed, journal, terminal, consumed, exit, snapshot, cards,
    start() { journal.prepare(ref(), { home: home(), cwd, sessionId: ID }); terminal.pid = 7; fake.emitStart(ref()); },
    /** The one pending card, once the window may (or may not) answer it. */
    async pending(decisions: 'window' | 'terminal'): Promise<FeedCard> {
      return vi.waitFor(async () => {
        const waiting = (await cards()).filter(card => card.state === 'pending');
        expect(waiting).toHaveLength(1);
        expect((await snapshot()).decisions).toBe(decisions);
        return waiting[0]!;
      }, { timeout: 4000 });
    },
    decide: async (card: FeedCard, decision: FeedDecision) => feed.decide(ref(), card.cardId, decision),
  };
}

const records = (['updates', 'events'] as const).flatMap(file => read(`journals/interactions/${file}.jsonl`).trim().split('\n')
  .map(line => {
    const row = JSON.parse(line) as { ts?: string; timestamp_us?: number };
    return { file, line, at: row.ts === undefined ? row.timestamp_us! / 1000 : Date.parse(row.ts) };
  }));

/** Replays the recorded interactions up to a moment, events before updates. */
function player(session: ReturnType<typeof live>) {
  let written = 0;
  return async (time: string) => {
    const limit = Date.parse(`2026-12-05T${time}Z`);
    const next = records.filter(record => record.at <= limit && record.at > written);
    written = limit;
    const events = next.filter(r => r.file === 'events').map(r => r.line);
    const total = session.consumed.events + events.length;
    await write([], events);
    await vi.waitFor(() => expect(session.consumed.events).toBe(total), { timeout: 3000 });
    await write(next.filter(r => r.file === 'updates').map(r => r.line));
  };
}

const QUESTION = 'Which color do you prefer?';
const MOMENTS = {
  question: ['19:37:41.500', 'question-dialog'],
  plan: ['19:39:05.000', 'plan-approval'],
  permission: ['19:40:16.500', 'permission-dialog'],
} as const;

/** A live session standing at one of the recorded dialogs, with its answerable card. */
async function at(kind: keyof typeof MOMENTS, options: { confirmMs?: number } = {}) {
  await plan();
  const session = live(options);
  session.start();
  const [time, frame] = MOMENTS[kind];
  session.terminal.screen = screen(frame);
  await player(session)(time);
  const card = await vi.waitFor(async () => {
    const found = await session.pending('window');
    expect(found.kind).toBe(kind);
    return found;
  }, { timeout: 4000 });
  return { ...session, card };
}

describe('cards of a native Grok conversation', () => {
  it('shows the recorded question, plan and permission while they wait and closes each with its journal receipt', async () => {
    await plan();
    const session = live();
    session.start();
    const upTo = player(session);
    session.terminal.screen = screen('question-dialog');
    await upTo(MOMENTS.question[0]);
    const question = await session.pending('window');
    expect(question).toMatchObject({ kind: 'question', questions: [{ question: QUESTION, multiSelect: false,
      options: [{ label: 'Red', description: 'Prefer red.' }, { label: 'Blue', description: 'Prefer blue.' }] }] });
    session.terminal.screen = idle;
    await upTo('19:38:30.000');
    await vi.waitFor(async () => expect(await session.cards()).toEqual([expect.objectContaining(
      { cardId: question.cardId, state: 'answered', answers: { [QUESTION]: 'Blue' } })]), { timeout: 4000 });
    expect((await session.snapshot()).decisions).toBe('terminal');

    session.terminal.screen = screen('plan-approval');
    await upTo(MOMENTS.plan[0]);
    const review = await session.pending('window');
    expect(review).toMatchObject({ kind: 'plan', plan: expect.stringContaining('# Create b.txt'), review: { revision: 1 } });
    session.terminal.screen = idle;
    await upTo('19:39:30.000');
    await vi.waitFor(async () => expect((await session.cards()).at(-1)).toMatchObject(
      { cardId: review.cardId, kind: 'plan', state: 'allowed', plan: expect.stringContaining('# Create b.txt') }), { timeout: 4000 });

    session.terminal.screen = screen('permission-dialog');
    await upTo(MOMENTS.permission[0]);
    const permission = await session.pending('window');
    expect(permission).toMatchObject({
      kind: 'permission', toolName: 'Execute `curl -sI https://example.com | head -1`',
      toolInput: { command: 'curl -sI https://example.com | head -1' },
      permissionOptions: [{ name: 'Always allow: curl -sI', kind: 'allow_always' }, { name: 'Yes, proceed', kind: 'allow_once' },
        { name: 'No, reject', kind: 'reject_once' }],
    });
    const call = (await session.snapshot()).items.find((item): item is Extract<FeedItem, { kind: 'tool' }> =>
      item.kind === 'tool' && item.toolUseId === permission.toolUseId);
    expect(call?.name).toBe('Execute `curl -sI https://example.com | head -1`');
    session.terminal.screen = idle;
    await upTo('19:40:33.000');
    await vi.waitFor(async () => expect((await session.cards()).at(-1)).toMatchObject(
      { cardId: permission.cardId, state: 'allowed' }), { timeout: 4000 });
    await upTo('19:40:40.000');
    expect((await session.cards()).map(card => [card.kind, card.state])).toEqual(
      [['question', 'answered'], ['plan', 'allowed'], ['permission', 'allowed']]);
    expect(session.terminal.keys).toEqual([]);
  }, 30_000);

  it('loads the history without a process: the answered question and the approved plan, nothing to answer', async () => {
    await plan();
    await write(records.filter(r => r.file === 'updates').map(r => r.line), records.filter(r => r.file === 'events').map(r => r.line));
    const session = live();
    expect((await session.cards()).map(card => [card.kind, card.state])).toEqual([['question', 'answered'], ['plan', 'allowed']]);
    expect((await session.cards())[0]).toMatchObject({ answers: { [QUESTION]: 'Blue' },
      questions: [{ options: [{ label: 'Red' }, { label: 'Blue' }] }] });
  });

  it('keeps the card id over another reading of the same journal', async () => {
    const first = await at('question');
    first.exit();
    const second = live();
    second.start();
    second.terminal.screen = screen('question-dialog');
    expect((await second.pending('window')).cardId).toBe(first.card.cardId);
  });
});

describe('answers from Chat', () => {
  const awaiting = { applied: false, state: 'pending', awaitingConfirmation: true };
  const refused = { applied: false, state: 'pending' };
  const answer = (value: string): FeedDecision => ({ kind: 'question', answers: { [QUESTION]: value } });

  it.each([
    ['question', answer('Blue'), '2'],
    ['question', answer('Red'), '1'],
    ['plan', { kind: 'plan-review', action: 'approve' }, 'a'],
    ['permission', { kind: 'permission', behavior: 'allow' }, '3'],
    ['permission', { kind: 'permission', behavior: 'deny' }, '4'],
    ['permission', { kind: 'permission', behavior: 'allow', always: true }, '1'],
  ] as const)('sends exactly one key for %s %j', async (kind, decision, key) => {
    const session = await at(kind);
    expect(await session.decide(session.card, decision)).toEqual(awaiting);
    expect(await session.decide(session.card, decision)).toEqual(awaiting);
    expect(session.terminal.keys).toEqual([key]);
  });

  it('takes the option the window names', async () => {
    const session = await at('permission');
    const always = session.card.kind === 'permission' ? session.card.permissionOptions![0]! : undefined;
    await session.decide(session.card, { kind: 'permission', behavior: 'allow', always: true, optionId: always!.optionId });
    expect(session.terminal.keys).toEqual(['1']);
  });

  it.each([
    ['question', answer('Green')],
    ['plan', { kind: 'plan-review', action: 'return', feedback: 'shorter' }],
    ['permission', { kind: 'permission', behavior: 'deny', message: 'not that' }],
    ['permission', { kind: 'permission', behavior: 'allow', optionId: 'allow_always:Always allow: curl' }],
  ] as const)('leaves to Terminal what a key cannot say: %s %j', async (kind, decision) => {
    const session = await at(kind);
    expect(await session.decide(session.card, decision)).toEqual(refused);
    expect(session.terminal.keys).toEqual([]);
  });

  it.each([
    ['the screen', (terminal: { screen: string[] }) => { terminal.screen = idle; }],
    ['the selection', (terminal: { screen: string[] }) => {
      terminal.screen = terminal.screen.map(line => line.replace('1 (○)', '1 (●)'));
    }],
    ['the input of the human', (terminal: { revision: number }) => { terminal.revision++; }],
    ['the process', (terminal: { pid: number | undefined }) => { terminal.pid = 8; }],
  ])('sends nothing when %s changed since the menu was recognized', async (_what, change) => {
    const session = await at('question');
    change(session.terminal as never);
    expect((await session.decide(session.card, answer('Blue'))).applied).toBe(false);
    expect(session.terminal.keys).toEqual([]);
  });

  it('keeps an unconfirmed card for Terminal and never repeats its key', async () => {
    const session = await at('permission', { confirmMs: 300 });
    await session.decide(session.card, { kind: 'permission', behavior: 'deny' });
    expect((await session.pending('terminal')).cardId).toBe(session.card.cardId);
    expect(await session.decide(session.card, { kind: 'permission', behavior: 'deny' })).toEqual(refused);
    await new Promise(resolve => setTimeout(resolve, 400));
    expect((await session.pending('terminal')).cardId).toBe(session.card.cardId);
    expect(session.terminal.keys).toEqual(['4']);
  });

  it('closes a refused permission by the journal', async () => {
    const session = await at('permission');
    await session.decide(session.card, { kind: 'permission', behavior: 'deny' });
    await write([], [JSON.stringify({ ts: '2026-12-05T19:40:20.000Z', type: 'permission_resolved', tool_name: 'run_terminal_command', decision: 'reject' })]);
    await vi.waitFor(async () => expect(await session.cards()).toContainEqual(
      expect.objectContaining({ cardId: session.card.cardId, state: 'denied' })), { timeout: 4000 });
    expect((await session.snapshot()).decisions).toBe('terminal');
  });

  it('does not take an unknown resolution for a decision', async () => {
    const session = await at('permission');
    await write([], [JSON.stringify({ ts: '2026-12-05T19:40:20.000Z', type: 'permission_resolved', tool_name: 'run_terminal_command', decision: 'something_new' })]);
    await vi.waitFor(async () => expect(await session.cards()).toContainEqual(
      expect.objectContaining({ cardId: session.card.cardId, state: 'elsewhere' })), { timeout: 4000 });
  });

  it('keeps one card and one key for a permission whose call is read after the request', async () => {
    const session = live({ confirmMs: 300 });
    session.start();
    session.terminal.screen = screen('permission-dialog');
    const line = (type: string, extra: Record<string, unknown> = {}) => JSON.stringify({ ts: '2026-12-05T19:40:16.000Z', type, ...extra });
    await write([], [line('turn_started'), line('permission_requested', { tool_name: 'run_terminal_command' })]);
    const early = await session.pending('terminal');
    await write(records.filter(r => r.file === 'updates' && r.line.includes('call-4fb36df5') && !r.line.includes('"completed"'))
      .map(r => r.line));
    const known = await vi.waitFor(() => session.pending('window'), { timeout: 4000 });
    expect((await session.cards()).filter(card => card.state === 'pending')).toHaveLength(1);
    expect(known.cardId).not.toBe(early.cardId);
    await session.decide(known, { kind: 'permission', behavior: 'allow' });
    await session.pending('terminal');
    await session.decide(known, { kind: 'permission', behavior: 'allow' });
    expect(session.terminal.keys).toEqual(['3']);
  });

  it('closes a waiting card when the turn ends and when the process exits', async () => {
    const turn = await at('permission');
    await write([], [JSON.stringify({ ts: '2026-12-05T19:40:21.000Z', type: 'turn_ended', outcome: 'cancelled' })]);
    await vi.waitFor(async () => expect((await turn.cards()).filter(card => card.state === 'pending')).toEqual([]), { timeout: 4000 });
    expect((await turn.decide(turn.card, { kind: 'permission', behavior: 'allow' })).applied).toBe(false);
    expect(turn.terminal.keys).toEqual([]);
    turn.exit();

    await rm(home(), { recursive: true, force: true });
    const process = await at('question');
    process.exit();
    await vi.waitFor(async () => expect((await process.cards()).map(card => card.state)).toEqual(['elsewhere']), { timeout: 4000 });
    expect((await process.snapshot()).decisions).toBe('terminal');
    expect(process.terminal.keys).toEqual([]);
  });
});

describe('forms Chat does not answer', () => {
  const event = (type: string, extra: Record<string, unknown> = {}) =>
    JSON.stringify({ ts: '2026-12-05T19:37:30.000Z', type, ...extra });
  const update = (sessionUpdate: string, extra: Record<string, unknown>) => JSON.stringify({
    timestamp_us: Date.parse('2026-12-05T19:37:31.000Z') * 1000, method: 'session/update',
    params: { sessionId: ID, update: { sessionUpdate, ...extra } },
  });
  const tool = (name: string, kind: string, rawInput: Record<string, unknown>) =>
    update('tool_call', { toolCallId: 'call-1', title: name, rawInput, _meta: { 'x.ai/tool': { name, kind } } });
  const color = { question: QUESTION, options: [{ label: 'Red', description: 'Prefer red.' }, { label: 'Blue', description: 'Prefer blue.' }] };
  const questions = (...list: unknown[]) => tool('ask_user_question', 'ask_user', { questions: list });
  const command = tool('run_terminal_command', 'execute', { command: 'rm -rf build' });

  it.each([
    ['several questions', 'question-dialog', questions(color, { ...color, question: 'And size?' }), []],
    ['a multiple choice', 'question-dialog', questions({ ...color, multiSelect: true }), []],
    ['other options on screen', 'question-dialog', questions({ ...color, options: [{ label: 'Red' }, { label: 'Green' }] }), []],
    ['options in another order', 'question-dialog', questions({ ...color, options: [...color.options].reverse() }), []],
    ['another question on screen', 'question-dialog', questions({ ...color, question: 'Which shade?' }), []],
    ['another command on screen', 'permission-dialog', command, [event('permission_requested', { tool_name: 'run_terminal_command' })]],
    ['a menu of another kind', 'permission-dialog', questions(color), []],
    ['a plan without its file', 'plan-approval', tool('exit_plan_mode', 'exit_plan', {}), []],
    ['no menu on screen', 'idle-after-turn', questions(color), []],
  ])('shows the card of %s for Terminal and sends no key', async (_what, frame, call, events) => {
    const session = live();
    session.start();
    session.terminal.screen = screen(frame);
    await write([], [event('turn_started'), ...events]);
    await vi.waitFor(() => expect(session.consumed.events).toBe(events.length + 1));
    await write([call]);
    const card = await session.pending('terminal');
    const decision: FeedDecision = card.kind === 'question' ? { kind: 'question', answers: { [QUESTION]: 'Red' } }
      : card.kind === 'plan' ? { kind: 'plan-review', action: 'approve' } : { kind: 'permission', behavior: 'allow' };
    expect((await session.decide(card, decision)).applied).toBe(false);
    expect(session.terminal.keys).toEqual([]);
  });
});

// Grok 1.0.97 asks for a Parley tool with `Allow (Parley) Get Map?` (live check, finding 3): the permission is for
// `use_tool`, the tool itself is named by the call.
describe('permission of an MCP tool', () => {
  const mcp = (file: 'updates' | 'events') => read(`journals/mcp-permission/${file}.jsonl`).trim()
    .replaceAll('312d8d1f-4475-46a6-8fe4-b982a78f9904', ID).split('\n');
  const updates = mcp('updates');
  const events = mcp('events');
  /** Up to the request: the call and `permission_requested`; the rest is what the answer brings. */
  const asked = events.findIndex(line => line.includes('permission_requested')) + 1;
  const options = [{ name: 'Always allow: (Parley) Get Map', kind: 'allow_always' }, { name: 'Yes', kind: 'allow_once' },
    { name: 'No, reject', kind: 'reject_once' }];

  async function waiting(call = updates[0]!, view = screen('mcp-permission-dialog'), decisions: 'window' | 'terminal' = 'window') {
    const session = live();
    session.start();
    session.terminal.screen = view;
    await write([call], events.slice(0, asked));
    return { ...session, card: await session.pending(decisions) };
  }

  it('shows the MCP tool by its name with Yes, Always allow and No, reject, and closes the card by the journal', async () => {
    const session = await waiting();
    expect(session.card).toMatchObject({ kind: 'permission', toolName: 'parley__get_map', toolInput: {}, permissionOptions: options });
    session.terminal.screen = idle;
    await write(updates.slice(1), events.slice(asked));
    await vi.waitFor(async () => expect(await session.cards()).toEqual([expect.objectContaining(
      { cardId: session.card.cardId, state: 'allowed' })]), { timeout: 4000 });
    expect((await session.snapshot()).decisions).toBe('terminal');
  });

  it.each([
    ['once', { kind: 'permission', behavior: 'allow' }, '3'],
    ['always', { kind: 'permission', behavior: 'allow', always: true }, '2'],
    ['reject', { kind: 'permission', behavior: 'deny' }, '4'],
  ] as const)('answers %s with exactly one key', async (_what, decision, key) => {
    const session = await waiting();
    expect(await session.decide(session.card, decision)).toEqual({ applied: false, state: 'pending', awaitingConfirmation: true });
    expect(await session.decide(session.card, decision)).toEqual({ applied: false, state: 'pending', awaitingConfirmation: true });
    expect(session.terminal.keys).toEqual([key]);
  });

  it('never offers Never allow, and takes the name of the tool from the title of the call when it has no input', async () => {
    const bare = JSON.parse(updates[0]!) as { params: { update: Record<string, unknown> } };
    bare.params.update.title = 'parley__get_map';
    delete bare.params.update.rawInput;
    const session = await waiting(JSON.stringify(bare));
    expect(session.card).toMatchObject({ kind: 'permission', toolName: 'parley__get_map' });
    expect(session.card.kind === 'permission' ? session.card.permissionOptions?.map(option => option.name) : []).toEqual(
      options.map(option => option.name));
    await session.decide(session.card, { kind: 'permission', behavior: 'allow' });
    expect(session.terminal.keys).toEqual(['3']);
  });

  it('leaves the card to Terminal and presses no key when the dialog on screen asks about another tool', async () => {
    const session = await waiting(updates[0], screen('mcp-permission-dialog-2'), 'terminal');
    expect(session.card).toMatchObject({ kind: 'permission', toolName: 'parley__get_map' });
    expect(session.card.kind === 'permission' ? session.card.permissionOptions : undefined).toBeUndefined();
    expect((await session.decide(session.card, { kind: 'permission', behavior: 'allow' })).applied).toBe(false);
    expect(session.terminal.keys).toEqual([]);
  });

  it('leaves the card to Terminal when the dialog on screen is not an MCP one', async () => {
    const session = await waiting(updates[0], screen('permission-dialog'), 'terminal');
    expect((await session.decide(session.card, { kind: 'permission', behavior: 'allow' })).applied).toBe(false);
    expect(session.terminal.keys).toEqual([]);
  });
});
