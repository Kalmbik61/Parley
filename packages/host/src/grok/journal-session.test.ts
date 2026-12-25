import { appendFile, mkdir, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import type { SessionRef } from '@parley/protocol';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ActivityService } from '../activity/activity-service.js';
import type { PtyManager } from '../pty/pty-manager.js';
import { createSender } from '../pty/send.js';
import { grokJournal, INTERACTION_TIMES as T } from '../../test/grok-journals.js';
import { grokScreen } from '../../test/grok-screens.js';
import { createGrokJournalSessions } from './journal-session.js';

const ref: SessionRef = { projectPath: '/p', workId: 'w-0001', sessionId: 's-01' };
const ID = '00000000-0000-4000-8000-000000000001';
const cwd = '/work/project';
const screen = grokScreen;

let home: string;
beforeEach(async () => { home = await mkdtemp(path.join(tmpdir(), 'parley-grok-session-')); });
const exits: Array<() => void> = [];
afterEach(async () => {
  for (const exit of exits.splice(0)) exit();
  await new Promise(resolve => setTimeout(resolve, 20));
  await rm(home, { recursive: true, force: true });
});

// Some tests stamp the events with the real clock and others with 2030, so the conversation starts before both.
function harness(startedAt = Date.parse('2020-01-01T00:00:00.000Z'), refuseScheduledPrompt = vi.fn(() => false)) {
  const listeners = new Map<string, Array<(ref: SessionRef) => void>>();
  const emit = (event: string) => { for (const listener of listeners.get(event) ?? []) listener(ref); };
  const terminal = { pid: 7, provider: 'grok', grokTerminal: true as const, startedAt, draft: false, submitted: 0,
    screen: screen('idle-after-turn'), alive: false, hostDraft: false, paste: true, writes: [] as string[],
    onPaste: () => screen('typed-not-submitted') };
  const pty = {
    on: (event: string, listener: (ref: SessionRef) => void) => {
      listeners.set(event, [...listeners.get(event) ?? [], listener]);
      return () => {};
    },
    get: () => terminal.alive ? { pid: terminal.pid, provider: terminal.provider, grokTerminal: terminal.grokTerminal,
      startedAt: terminal.startedAt, hasDraft: () => terminal.draft || terminal.hostDraft, submittedAt: () => terminal.submitted,
      bracketedPaste: () => terminal.paste } : undefined,
    screenText: () => terminal.screen,
    write: (_ref: SessionRef, data: string) => {
      terminal.writes.push(data);
      // Ctrl+C on a composer that holds text clears it, as the TUI does.
      if (data === '\x03') { terminal.screen = screen('idle-after-turn'); return; }
      if (data !== '\r') { terminal.screen = terminal.onPaste(); return; }
      terminal.submitted = Date.now();
      terminal.screen = screen('idle-after-turn');
    },
    setHostDraft: (_ref: SessionRef, value: boolean) => { terminal.hostDraft = value; },
  } as unknown as PtyManager;
  const activity: string[] = [];
  const failures: unknown[] = [];
  const readyChanged = vi.fn();
  const abandoned = vi.fn();
  const card = vi.fn();
  const consumed = { events: 0 };
  const sessions = createGrokJournalSessions({
    pty, log: { warn: vi.fn() }, feed: (_ref, { batch }) => { consumed.events += batch.events.length; return true; }, ended: vi.fn(),
    card, cardDone: vi.fn(), abandoned, refuseScheduledPrompt,
    activity: (_ref, state, _detail, failure) => { if (failure === undefined) activity.push(state); else failures.push(failure); }, readyChanged,
  });
  const dir = path.join(home, 'sessions', encodeURIComponent(cwd), ID);
  const exit = () => { if (!terminal.alive) return; terminal.alive = false; emit('exit'); };
  exits.push(exit);
  return {
    pty, sessions, terminal, activity, failures, readyChanged, abandoned, exit, emit, consumed, card,
    start() { sessions.prepare(ref, { home, cwd, sessionId: ID }); terminal.alive = true; emit('start'); },
    /** The files of a conversation as Grok 1.0.97 starts it: `events.jsonl` only, `updates.jsonl` comes with the first turn. */
    async writeEvents(events: string[]) {
      await mkdir(dir, { recursive: true });
      await appendFile(path.join(dir, 'events.jsonl'), events.map(line => line + '\n').join(''));
    },
    async write(updates: string[], events: string[] = []) {
      await mkdir(dir, { recursive: true });
      await appendFile(path.join(dir, 'updates.jsonl'), updates.map(line => line + '\n').join(''));
      await appendFile(path.join(dir, 'events.jsonl'), events.map(line => line + '\n').join(''));
    },
  };
}

const pause = (ms = 450) => new Promise(resolve => setTimeout(resolve, ms));
const event = (type: string, extra: Record<string, unknown> = {}, ts = '2030-01-01T19:30:00.000Z') =>
  JSON.stringify({ ts, type, ...extra });
const update = (sessionUpdate: string, extra: Record<string, unknown>, ts = '2030-01-01T19:30:01.000Z') => JSON.stringify({
  timestamp_us: Date.parse(ts) * 1000, method: 'session/update', params: { sessionId: ID, update: { sessionUpdate, ...extra } },
});
const call = (kind: string, name: string, ts?: string) =>
  update('tool_call', { toolCallId: `call-${name}`, title: name, _meta: { 'x.ai/tool': { kind, name } } }, ts);

describe('activity of a native Grok conversation', () => {
  it('reports the provider error of a turn once, and neither a retry nor a cancelled turn', async () => {
    const h = harness();
    const at = '2030-01-01T19:30:05.000Z';
    h.start();
    await h.write([update('retry_state', { type: 'retrying', attempt: 1, reason: 'overloaded' })], [event('turn_started')]);
    await vi.waitFor(() => expect(h.activity).toEqual(['working']));
    await h.write([update('turn_completed', { stop_reason: 'error', prompt_id: 'p-1',
      error: { code: -32603, message: 'Internal error', data: { message: 'model not found', http_status: 404 } } }, at)], [event('turn_ended', { outcome: 'error' }, at)]);
    await vi.waitFor(() => expect(h.failures).toEqual([{ at, error: '404', text: 'model not found', turnId: 'p-1' }]));
    await pause();
    expect(h.failures).toHaveLength(1);
    expect(h.activity).toEqual(['working', 'ended']);
    await h.write([update('turn_completed', { stop_reason: 'cancelled' }, '2030-01-01T19:30:09.000Z')],
      [event('turn_started', {}, '2030-01-01T19:30:08.000Z'), event('turn_ended', { outcome: 'cancelled' }, '2030-01-01T19:30:09.000Z')]);
    await vi.waitFor(() => expect(h.activity).toEqual(['working', 'ended', 'working', 'ended']));
    expect(h.failures).toHaveLength(1);
  });

  it('follows the interactions: working, blocked on the question, the plan and the real permission, free after turns', async () => {
    const h = harness(Date.parse(T.started));
    const journal = grokJournal('interactions', ID);
    const records = (['updates', 'events'] as const).flatMap(file => journal[file]
      .map(line => {
        const row = JSON.parse(line) as { ts?: string; timestamp_us?: number };
        return { file, line, at: row.ts === undefined ? row.timestamp_us! / 1000 : Date.parse(row.ts) };
      }));
    let written = 0;
    const upTo = async (time: string) => {
      const limit = Date.parse(`2030-01-01T${time}.000Z`);
      const next = records.filter(record => record.at <= limit && record.at > written);
      written = limit;
      const events = next.filter(r => r.file === 'events').map(r => r.line);
      const total = h.consumed.events + events.length;
      // Grok writes `turn_started` seconds before the first call of a turn; a chunk of several seconds written at once
      // keeps that order only if its events are read before its updates appear.
      await h.write([], events);
      await vi.waitFor(() => expect(h.consumed.events).toBe(total), { timeout: 3000 });
      await h.write(next.filter(r => r.file === 'updates').map(r => r.line));
    };
    h.start();
    await upTo(T.first);
    await vi.waitFor(() => expect(h.activity).toEqual(['ready']));
    const check = async (time: string, activity: string, dialog?: string) => {
      await upTo(time);
      const now = () => [time, h.activity.at(-1), h.sessions.state(ref)?.dialog?.kind];
      await vi.waitFor(() => expect(now()).toEqual([time, activity, dialog]), { timeout: 3000 });
      // It stays so: nothing turns into a prompt a moment later.
      await pause();
      expect(now()).toEqual([time, activity, dialog]);
    };
    await check(T.working, 'working'); // an auto-allowed write
    await check(T.ended, 'ended');
    await check(T.question, 'blocked', 'question'); // its own permission pair is closed already
    await check(T.questionOpen, 'blocked', 'question');
    await check(T.answered, 'working');
    await check(T.questionEnded, 'ended');
    await check(T.plan, 'blocked', 'plan');
    await check(T.planApproved, 'working');
    await check(T.writing, 'working'); // an auto-allowed write again
    await check(T.planEnded, 'ended');
    await check(T.permission, 'blocked', 'permission'); // a real prompt
    await check(T.permissionAllowed, 'working');
    await check(T.permissionEnded, 'ended');
    expect(h.activity).toEqual(['ready', 'working', 'ended', 'working', 'blocked', 'working', 'ended',
      'working', 'blocked', 'working', 'ended', 'working', 'blocked', 'working', 'ended']);
  }, 20_000);

  it('refuses an unattended Grok question before publishing a card or blocked activity', async () => {
    const refuse = vi.fn(() => true);
    const h = harness(undefined, refuse);
    h.start();
    await h.write([call('ask_user', 'ask_user_question')], [event('turn_started')]);
    await vi.waitFor(() => expect(refuse).toHaveBeenCalledWith(ref, 'question'));
    expect(h.card).not.toHaveBeenCalled();
    expect(h.activity).not.toContain('blocked');
    expect(h.terminal.writes).toEqual([]);
  });

  it.each([
    ['folder-trust', 'startup'],
    ['mcp-permission-dialog', 'approval'],
    ['question-dialog', 'question'],
    ['plan-approval', 'approval'],
  ] as const)('refuses a Grok %s screen before there is a journal', async (frame, kind) => {
    const refuse = vi.fn(() => true);
    const h = harness(undefined, refuse);
    h.terminal.screen = screen(frame);
    h.start();
    await vi.waitFor(() => expect(refuse).toHaveBeenCalledWith(ref, kind));
    expect(h.card).not.toHaveBeenCalled();
    expect(h.terminal.writes).toEqual([]);
  });

  it('names the waiting dialog and drops it with the end of the turn', async () => {
    const h = harness();
    await h.write([call('execute', 'run_terminal_command')], [event('turn_started'), event('permission_requested', { tool_name: 'run_terminal_command' }, '2030-01-01T19:30:02.000Z')]);
    h.start();
    await vi.waitFor(() => expect(h.activity.at(-1)).toBe('blocked'), { timeout: 3000 });
    expect(h.sessions.state(ref)).toEqual({ turnOpen: true, parley: false, dialog: {
      kind: 'permission', toolName: 'run_terminal_command', toolCallId: 'call-run_terminal_command', since: '2030-01-01T19:30:02.000Z',
    } });
    await h.write([], [event('turn_ended', { outcome: 'cancelled' }, '2030-01-01T19:30:05.000Z')]);
    await vi.waitFor(() => expect(h.activity.at(-1)).toBe('ended'));
    expect(h.sessions.state(ref)).toEqual({ turnOpen: false, parley: false, dialog: undefined });
    expect(h.activity).toEqual(['working', 'blocked', 'ended']);
  });

  it('does not take a call of a finished turn read after its end for a waiting dialog', async () => {
    const h = harness();
    h.start();
    await h.write([], [event('turn_started'), event('turn_ended', {}, '2030-01-01T19:30:09.000Z')]);
    await pause(200);
    await h.write([call('ask_user', 'ask_user_question', '2030-01-01T19:30:03.000Z')]);
    await pause(200);
    expect(h.sessions.state(ref)?.dialog).toBeUndefined();
  });

  it('ignores the records of an earlier process and says nothing after the exit', async () => {
    const h = harness(Date.parse('2030-01-01T19:45:00.000Z'));
    await h.write([call('ask_user', 'ask_user_question')], [event('mcp_server_connected', { server_name: 'parley' }), event('turn_started')]);
    h.start();
    await pause();
    expect(h.sessions.state(ref)).toEqual({ turnOpen: false, parley: false, dialog: undefined });
    expect(h.activity).toEqual(['ready']);
    await h.write([], [event('turn_started', {}, '2030-01-01T19:46:00.000Z')]);
    h.exit();
    await pause(100);
    expect(h.activity).toEqual(['ready']);
    expect(h.sessions.state(ref)).toBeUndefined();
  });

  it.each([
    { journal: 'old', events: [event('turn_started'), event('turn_ended')] },
    { journal: 'empty', events: [] },
  ])('waits for the resumed composer after reading an $journal journal', async ({ events }) => {
    const h = harness(Date.parse('2030-01-01T19:45:00.000Z'));
    await h.writeEvents(events);
    h.terminal.screen = [];
    h.start();

    await vi.waitFor(() => expect(h.sessions.state(ref)).toBeDefined());
    expect(h.activity).toEqual([]);
    expect(h.sessions.ready(ref)).toBe(false);
    expect(h.readyChanged).not.toHaveBeenCalled();

    h.terminal.screen = screen('idle-after-turn');
    await vi.waitFor(() => expect(h.readyChanged.mock.calls).toEqual([[ref]]));
    expect(h.activity).toEqual(['ready']);
    expect(h.sessions.ready(ref)).toBe(true);
  });

  it('publishes work from the resumed process before a composer appears', async () => {
    const h = harness(Date.parse('2030-01-01T19:45:00.000Z'));
    await h.writeEvents([event('turn_started'), event('turn_ended')]);
    h.terminal.screen = [];
    h.start();

    await vi.waitFor(() => expect(h.sessions.state(ref)).toBeDefined());
    await h.writeEvents([event('turn_started', {}, '2030-01-01T19:46:00.000Z')]);
    await vi.waitFor(() => expect(h.activity).toContain('working'));
    expect(h.activity).toEqual(['working']);
    expect(h.sessions.ready(ref)).toBe(false);
  });
});

async function ready(startedAt?: number) {
  const h = harness(startedAt);
  h.start();
  await h.write([], [event('mcp_server_connected', { server_name: 'parley' })]);
  await vi.waitFor(() => expect(h.sessions.ready(ref)).toBe(true));
  return h;
}

describe('grokReady', () => {
  it('is true for a live idle conversation with an empty composer, and says so once', async () => {
    const h = await ready();
    expect(h.sessions.ready(ref, false, 'inbox')).toBe(true);
    await pause();
    expect(h.readyChanged.mock.calls).toEqual([[ref]]);
  });

  it('is true on a new conversation whose journal has no updates.jsonl yet, and the first turn then reads on', async () => {
    const h = harness();
    h.start();
    await h.writeEvents([event('mcp_server_connected', { server_name: 'parley' })]);
    await vi.waitFor(() => expect(h.sessions.ready(ref, false, 'inbox')).toBe(true));
    await vi.waitFor(() => expect(h.readyChanged).toHaveBeenCalledTimes(1));
    await h.writeEvents([event('turn_started')]);
    await vi.waitFor(() => expect(h.sessions.ready(ref)).toBe(false));
    await h.write([update('agent_message_chunk', { content: { type: 'text', text: 'hi' } })], [event('turn_ended', {}, '2030-01-01T19:30:05.000Z')]);
    await vi.waitFor(() => expect(h.sessions.ready(ref)).toBe(true));
  });

  it('is false before the journal is there', async () => {
    const h = harness();
    h.start();
    await pause(200);
    expect(h.sessions.ready(ref)).toBe(false);
    expect(h.readyChanged).not.toHaveBeenCalled();
  });

  it('is false without the process, for another pid and for a PTY that is not a native terminal', async () => {
    const h = await ready();
    h.terminal.alive = false;
    expect(h.sessions.ready(ref)).toBe(false);
    h.terminal.alive = true;
    h.terminal.pid = 8;
    expect(h.sessions.ready(ref)).toBe(false);
    h.terminal.pid = 7;
    Object.assign(h.terminal, { grokTerminal: undefined });
    expect(h.sessions.ready(ref)).toBe(false);
  });

  it('is false during a turn and becomes ready again after it, with a new signal', async () => {
    const h = await ready();
    await h.write([], [event('turn_started')]);
    await vi.waitFor(() => expect(h.sessions.ready(ref)).toBe(false));
    await pause(200);
    h.readyChanged.mockClear();
    await h.write([], [event('turn_ended', {}, '2030-01-01T19:30:05.000Z')]);
    await vi.waitFor(() => expect(h.readyChanged).toHaveBeenCalledTimes(1));
    expect(h.sessions.ready(ref)).toBe(true);
  });

  it.each([
    ['a question', [call('ask_user', 'ask_user_question')], []],
    ['a plan review', [call('exit_plan', 'exit_plan_mode')], []],
    ['a permission', [], [event('permission_requested', { tool_name: 'write' })]],
  ])('is false while %s waits', async (_name, updates, events) => {
    const h = await ready();
    await h.write(updates, events);
    await vi.waitFor(() => expect(h.sessions.ready(ref)).toBe(false), { timeout: 2000 });
    expect(h.sessions.state(ref)?.turnOpen).toBe(false);
  });

  it.each(['typed-not-submitted', 'question-dialog', 'permission-dialog', 'folder-trust'])('is false on the screen %s', async name => {
    const h = await ready();
    h.terminal.screen = screen(name);
    expect(h.sessions.ready(ref)).toBe(false);
  });

  it('wants its own text in the composer when asked about a typed draft', async () => {
    const h = await ready();
    expect(h.sessions.ready(ref, true)).toBe(false);
    h.terminal.screen = screen('typed-not-submitted');
    h.terminal.draft = true;
    expect(h.sessions.ready(ref, true)).toBe(true);
  });

  describe('with the grey suggestion of an empty composer', () => {
    it('is true while the human typed nothing, and false over a draft of the human', async () => {
      const h = await ready();
      h.terminal.screen = screen('composer-suggestion');
      expect(h.sessions.ready(ref)).toBe(true);
      h.terminal.draft = true;
      expect(h.sessions.ready(ref)).toBe(false);
    });

    it('is not a pasted text: a host that pastes waits for the composer to hold it', async () => {
      const h = await ready();
      h.terminal.screen = screen('composer-suggestion');
      expect(h.sessions.ready(ref, true)).toBe(false);
      h.terminal.hostDraft = true;
      expect(h.sessions.ready(ref, true)).toBe(false);
      h.terminal.screen = screen('typed-not-submitted');
      expect(h.sessions.ready(ref, true)).toBe(true);
    });
  });

  it('is false over a draft of the human', async () => {
    const h = await ready();
    h.terminal.draft = true;
    expect(h.sessions.ready(ref)).toBe(false);
  });

  it('is false for 350 ms after a submit', async () => {
    const h = await ready();
    h.terminal.submitted = Date.now();
    expect(h.sessions.ready(ref)).toBe(false);
    h.terminal.submitted = Date.now() - 351;
    expect(h.sessions.ready(ref)).toBe(true);
  });

  it('needs the Parley MCP server for the inbox: from events.jsonl or from its tool list', async () => {
    const h = harness();
    h.start();
    await h.write([], [event('mcp_server_connected', { server_name: 'other' })]);
    await vi.waitFor(() => expect(h.sessions.ready(ref)).toBe(true));
    expect(h.sessions.ready(ref, false, 'inbox')).toBe(false);
    await pause(200);
    h.readyChanged.mockClear();
    h.sessions.listed(ref, ['report']);
    expect(h.sessions.ready(ref, false, 'inbox')).toBe(false);
    h.sessions.listed(ref, ['check_inbox']);
    expect(h.sessions.ready(ref, false, 'inbox')).toBe(true);
    await vi.waitFor(() => expect(h.readyChanged).toHaveBeenCalledTimes(1));
  });

  it('signals when the Parley server connects after the composer is ready', async () => {
    const h = harness();
    h.start();
    await h.write([], []);
    await vi.waitFor(() => expect(h.readyChanged).toHaveBeenCalledTimes(1));
    await h.write([], [event('mcp_server_connected', { server_name: 'parley' })]);
    await vi.waitFor(() => expect(h.readyChanged).toHaveBeenCalledTimes(2));
    expect(h.sessions.ready(ref, false, 'inbox')).toBe(true);
  });
});

describe('interrupt of a native Grok TUI', () => {
  const turnOpen = (h: Awaited<ReturnType<typeof ready>>, open: boolean) =>
    vi.waitFor(() => expect(h.sessions.state(ref)?.turnOpen).toBe(open), { timeout: 3000 });

  it('lets Ctrl+C go once per turn, outside a turn never, and once more in the next turn', async () => {
    const h = await ready();
    expect(h.sessions.interrupt(ref)).toBe(false);
    await h.write([], [event('turn_started', {}, '2030-01-01T19:30:01.000Z')]);
    await turnOpen(h, true);
    expect(h.sessions.interrupt(ref)).toBe(true);
    expect(h.sessions.interrupt(ref)).toBe(false);
    await h.write([], [event('turn_ended', { outcome: 'cancelled' }, '2030-01-01T19:30:03.000Z')]);
    await turnOpen(h, false);
    expect(h.sessions.interrupt(ref)).toBe(false);
    await h.write([], [event('turn_started', {}, '2030-01-01T19:30:05.000Z')]);
    await turnOpen(h, true);
    expect(h.sessions.interrupt(ref)).toBe(true);
    expect(h.sessions.interrupt(ref)).toBe(false);
  });

  it('forgets the turn with the process: the next process gets its Ctrl+C', async () => {
    const h = await ready();
    await h.write([], [event('turn_started', {}, '2030-01-01T19:30:01.000Z')]);
    await turnOpen(h, true);
    expect(h.sessions.interrupt(ref)).toBe(true);
    h.exit();
    await pause(100);
    expect(h.sessions.interrupt(ref)).toBe(false);
    h.start();
    await turnOpen(h, true);
    expect(h.sessions.interrupt(ref)).toBe(true);
  });
});

// Grok 1.0.97 restores a prompt interrupted before its first token into the composer and writes no end of that turn until
// the process exits (live re-check, D3).
describe('a turn the TUI abandoned', () => {
  const ABANDON_MS = 1500;
  const started = () => event('turn_started', {}, new Date().toISOString());
  const turnOpen = (h: Awaited<ReturnType<typeof ready>>, open: boolean, timeout = 4000) =>
    vi.waitFor(() => expect(h.sessions.state(ref)?.turnOpen).toBe(open), { timeout });

  async function abandoned(name = 'prompt-restored-after-interrupt') {
    const h = await ready();
    h.terminal.screen = screen('running-turn');
    await h.write([], [started()]);
    await turnOpen(h, true);
    h.terminal.screen = screen(name);
    return h;
  }

  it('is closed as interrupted once the screen shows a free TUI for 1.5 s, in the state, the feed and the activity', async () => {
    const h = await abandoned();
    const since = Date.now();
    await pause(ABANDON_MS - 400);
    expect(h.sessions.state(ref)?.turnOpen).toBe(true);
    await turnOpen(h, false);
    expect(Date.now() - since).toBeGreaterThanOrEqual(ABANDON_MS - 200);
    expect(h.abandoned).toHaveBeenCalledTimes(1);
    expect(h.activity.at(-1)).toBe('ended');
  });

  it('opens no second turn and adds no row when the end of the turn is written at the exit of the process', async () => {
    const h = await abandoned();
    await turnOpen(h, false);
    await h.write([update('turn_completed', { stop_reason: 'interrupted' }, new Date().toISOString())],
      [event('turn_ended', { outcome: 'interrupted' }, new Date().toISOString())]);
    await pause(300);
    expect(h.sessions.state(ref)?.turnOpen).toBe(false);
    expect(h.activity.at(-1)).toBe('ended');
    expect(h.abandoned).toHaveBeenCalledTimes(1);
  });

  it('stays open as long as the screen shows a running turn', async () => {
    const h = await ready();
    h.terminal.screen = screen('running-turn');
    await h.write([], [started()]);
    await turnOpen(h, true);
    await pause(2300);
    expect(h.sessions.state(ref)?.turnOpen).toBe(true);
    expect(h.abandoned).not.toHaveBeenCalled();
    expect(h.activity.at(-1)).toBe('working');
  });

  it('is not closed while a dialog of the journal waits, whatever the screen shows', async () => {
    const h = await ready();
    h.terminal.screen = screen('prompt-restored-after-interrupt');
    await h.write([call('execute', 'run_terminal_command')], [started(),
      event('permission_requested', { tool_name: 'run_terminal_command' }, new Date().toISOString())]);
    await vi.waitFor(() => expect(h.sessions.state(ref)?.dialog?.kind).toBe('permission'));
    await pause(2300);
    expect(h.sessions.state(ref)?.turnOpen).toBe(true);
    expect(h.abandoned).not.toHaveBeenCalled();
  });

  it('is not closed when the running screen comes back before 1.5 s have passed', async () => {
    const h = await abandoned();
    await pause(1000);
    h.terminal.screen = screen('running-turn');
    await pause(1000);
    h.terminal.screen = screen('prompt-restored-after-interrupt');
    await pause(1000);
    expect(h.sessions.state(ref)?.turnOpen).toBe(true);
    await turnOpen(h, false);
  });

  it('is not closed on a screen without a composer, such as a dialog the journal does not know', async () => {
    const h = await abandoned('mcp-permission-dialog');
    await pause(2200);
    expect(h.sessions.state(ref)?.turnOpen).toBe(true);
  });

  describe('Ctrl+C after a Stop from Chat', () => {
    const erased = (h: Awaited<ReturnType<typeof ready>>) => h.terminal.writes.filter(data => data === '\x03');

    it('clears the restored prompt once, and the conversation is ready again', async () => {
      const h = await abandoned();
      expect(h.sessions.interrupt(ref)).toBe(true);
      await turnOpen(h, false);
      await vi.waitFor(() => expect(erased(h)).toEqual(['\x03']));
      await vi.waitFor(() => expect(h.sessions.ready(ref)).toBe(true));
      await pause(300);
      expect(erased(h)).toEqual(['\x03']);
    });

    it('writes nothing over an empty composer: Ctrl+C there arms the quit of the TUI', async () => {
      const h = await abandoned('turn-failed-notice');
      h.sessions.interrupt(ref);
      await turnOpen(h, false);
      await pause(300);
      expect(erased(h)).toEqual([]);
    });

    it('writes nothing over a draft of the human', async () => {
      const h = await abandoned();
      h.sessions.interrupt(ref);
      h.terminal.draft = true;
      await turnOpen(h, false);
      await pause(300);
      expect(erased(h)).toEqual([]);
    });

    it('writes nothing when the human abandoned the turn in Terminal', async () => {
      const h = await abandoned();
      await turnOpen(h, false);
      await pause(300);
      expect(erased(h)).toEqual([]);
    });

    it('writes nothing for a suggestion: it is no text to clear', async () => {
      const h = await abandoned('composer-suggestion');
      h.sessions.interrupt(ref);
      await turnOpen(h, false);
      await pause(300);
      expect(erased(h)).toEqual([]);
    });
  });
});

describe('pty.send into a native Grok TUI', () => {
  async function typing() {
    const h = await ready();
    const send = createSender({
      pty: h.pty,
      activity: { get: () => undefined, qwenBlocked: () => false } as unknown as ActivityService,
      wake: { inFlight: () => false, enterDelayMs: 0 },
      grokJournal: h.sessions,
    });
    return { ...h, send };
  }
  const nothing = (reason: string) => ({ inserted: false, submitted: false, reason });

  it('types a ready conversation one bracketed paste and Enter, newlines staying inside the paste', async () => {
    const h = await typing();
    expect(await h.send({ ref, text: 'one\ntwo\n\nthree', submit: true })).toEqual({ inserted: true, submitted: true, reason: null });
    expect(h.terminal.writes).toEqual(['\x1b[200~one\ntwo\n\nthree\x1b[201~', '\r']);
    expect(h.terminal.hostDraft).toBe(false);
  });

  it.each([
    ['a composer that holds text', 'typed-not-submitted'],
    ['a question dialog on screen', 'question-dialog'],
    ['a plan review on screen', 'plan-approval'],
    ['a permission dialog on screen', 'permission-dialog'],
    ['the folder trust dialog', 'folder-trust'],
  ])('writes nothing with %s', async (_what, name) => {
    const h = await typing();
    h.terminal.screen = screen(name);
    expect(await h.send({ ref, text: 'hello', submit: true })).toEqual(nothing('busy'));
    expect(h.terminal.writes).toEqual([]);
  });

  it('writes nothing over a draft of the human and without bracketed paste', async () => {
    const h = await typing();
    h.terminal.draft = true;
    expect(await h.send({ ref, text: 'hello', submit: true })).toEqual(nothing('busy'));
    h.terminal.draft = false;
    h.terminal.paste = false;
    expect(await h.send({ ref, text: 'hello', submit: true })).toEqual(nothing('busy'));
    expect(h.terminal.writes).toEqual([]);
  });

  it('writes nothing while a turn runs (busy) or the journal waits for a permission (blocked)', async () => {
    const h = await typing();
    await h.write([], [event('turn_started')]);
    await vi.waitFor(() => expect(h.sessions.state(ref)?.turnOpen).toBe(true));
    expect(await h.send({ ref, text: 'hello', submit: true })).toEqual(nothing('busy'));
    await h.write([call('execute', 'run_terminal_command')],
      [event('permission_requested', { tool_name: 'run_terminal_command' }, '2030-01-01T19:30:02.000Z')]);
    await vi.waitFor(() => expect(h.sessions.state(ref)?.dialog?.kind).toBe('permission'));
    expect(await h.send({ ref, text: 'hello', submit: true })).toEqual(nothing('blocked'));
    expect(h.terminal.writes).toEqual([]);
  });

  it('refuses a draft without Enter and Send now', async () => {
    const h = await typing();
    expect(await h.send({ ref, text: 'hello', submit: false })).toEqual(nothing('blocked'));
    expect(await h.send({ ref, text: 'hello', submit: true, intent: 'steer' })).toEqual(nothing('blocked'));
    expect(h.terminal.writes).toEqual([]);
  });

  it('presses no Enter when a dialog takes the screen during the pause', async () => {
    const h = await typing();
    h.terminal.onPaste = () => screen('permission-dialog');
    expect(await h.send({ ref, text: 'hello', submit: true }))
      .toEqual({ inserted: true, submitted: false, reason: 'blocked-before-enter' });
    expect(h.terminal.writes).toEqual(['\x1b[200~hello\x1b[201~']);
  });
});
