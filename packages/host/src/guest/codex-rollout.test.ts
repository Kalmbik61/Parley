import { appendFile, mkdir, mkdtemp, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { watchGuestCodex } from './codex-rollout.js';

type Json = Record<string, unknown>;
const THREAD = '019ce3d5-1111-7be2-922e-b8185a8d7c19';
const OTHER = '019ce3d5-2222-7be2-922e-b8185a8d7c00';
const CHILD = '019ce3d5-3333-7be2-922e-b8185a8d7c01';
const PREFIX = THREAD.slice(0, 25);

const row = (type: string, payload: Json, ordinal = 0): string =>
  `${JSON.stringify({ timestamp: '2026-12-17T10:00:00.000Z', ordinal, type, payload })}\n`;
const meta = (id: string, cwd: string, extra: Json = {}): string =>
  row('session_meta', { id, cwd, source: 'cli', ...extra });
const prompt = (thread: string, turn: string, text: string, ordinal = 1): string =>
  row('event_msg', { type: 'item_completed', thread_id: thread, turn_id: turn,
    item: { type: 'UserMessage', id: `u-${turn}`, content: [{ type: 'text', text }] } }, ordinal);
const complete = (turn: string, answer: string, ordinal = 2): string =>
  row('event_msg', { type: 'task_complete', turn_id: turn, last_agent_message: answer }, ordinal);

let base = '';
let state = '';
let cwd = '';
let folder = '';
let events: Json[] = [];
let watcher: ReturnType<typeof watchGuestCodex>;

const rollout = (id: string, root = folder): string => path.join(root, `rollout-2026-12-17T10-00-00-${id}.jsonl`);

beforeEach(async () => {
  base = await realpath(await mkdtemp(path.join(tmpdir(), 'guest-codex-rollout-')));
  state = path.join(base, 'state');
  cwd = path.join(base, 'clone');
  folder = path.join(state, 'codex', 'sessions', '2026', '12', '17');
  await mkdir(folder, { recursive: true });
  await mkdir(cwd);
  events = [];
  watcher = watchGuestCodex({ state, cwd, event: async body => { events.push(body); return {}; } });
});

afterEach(async () => {
  watcher.close();
  await rm(base, { recursive: true, force: true });
});

describe('watchGuestCodex', () => {
  it('sends one SessionStart and ordered UserPromptSubmit/Stop pairs across manual turns', async () => {
    const file = rollout(THREAD);
    await writeFile(file, meta(THREAD, cwd));
    expect(watcher.status()).toEqual({ state: 'stopped' });

    watcher.signal({ kind: 'ready', foregroundThreadPrefix: PREFIX });
    await vi.waitFor(() => expect(events).toHaveLength(1));
    expect(events[0]).toEqual({ hook_event_name: 'SessionStart' });
    expect(watcher.status()).toEqual({ state: 'ready' });

    await appendFile(file, prompt(THREAD, 'turn-1', 'Fix the feed'));
    watcher.signal({ kind: 'working', foregroundThreadPrefix: PREFIX });
    await vi.waitFor(() => expect(events).toHaveLength(2));
    expect(events[1]).toEqual({ hook_event_name: 'UserPromptSubmit', prompt_id: 'turn-1', prompt: 'Fix the feed' });
    expect(watcher.status()).toEqual({ state: 'working' });

    await appendFile(file, complete('turn-1', 'Feed is green'));
    watcher.signal({ kind: 'ready', foregroundThreadPrefix: PREFIX });
    await vi.waitFor(() => expect(events).toHaveLength(3));
    expect(events[2]).toEqual({ hook_event_name: 'Stop', prompt_id: 'turn-1', last_assistant_message: 'Feed is green' });
    expect(watcher.status()).toEqual({ state: 'ready' });

    await appendFile(file, prompt(THREAD, 'turn-2', 'Run it again', 3) + complete('turn-2', 'Still green', 4));
    watcher.signal({ kind: 'working', foregroundThreadPrefix: PREFIX });
    watcher.signal({ kind: 'ready', foregroundThreadPrefix: PREFIX });
    await vi.waitFor(() => expect(events).toHaveLength(5));
    expect(events.map(event => event.hook_event_name)).toEqual(['SessionStart', 'UserPromptSubmit', 'Stop', 'UserPromptSubmit', 'Stop']);
    expect(events[3]).toMatchObject({ prompt_id: 'turn-2', prompt: 'Run it again' });
    expect(events[4]).toMatchObject({ prompt_id: 'turn-2', last_assistant_message: 'Still green' });
  });

  it('reports rate_limit and interrupted StopFailure without raw error text, then recovers', async () => {
    const file = rollout(THREAD);
    await writeFile(file, meta(THREAD, cwd));
    watcher.signal({ kind: 'ready', foregroundThreadPrefix: PREFIX });
    await vi.waitFor(() => expect(events).toHaveLength(1));

    await appendFile(file, prompt(THREAD, 'turn-1', 'First') + row('event_msg', {
      type: 'task_complete', turn_id: 'turn-1',
      error: { message: 'RAW_SECRET /private/clone', codex_error_info: 'usage_limit_exceeded' },
    }, 2));
    watcher.signal({ kind: 'ready', foregroundThreadPrefix: PREFIX });
    await vi.waitFor(() => expect(events).toHaveLength(3));
    expect(events[2]).toEqual({ hook_event_name: 'StopFailure', prompt_id: 'turn-1', error: 'rate_limit' });
    expect(watcher.status()).toEqual({ state: 'ready', issue: 'rate_limit' });
    expect(JSON.stringify(events)).not.toContain('RAW_SECRET');

    await appendFile(file, prompt(THREAD, 'turn-2', 'Second', 3)
      + row('event_msg', { type: 'turn_aborted', turn_id: 'turn-2', reason: 'interrupted' }, 4));
    watcher.signal({ kind: 'ready', foregroundThreadPrefix: PREFIX });
    await vi.waitFor(() => expect(events).toHaveLength(5));
    expect(events[4]).toEqual({ hook_event_name: 'StopFailure', prompt_id: 'turn-2', error: 'interrupted' });
    expect(watcher.status()).toEqual({ state: 'ready', issue: 'interrupted' });

    await appendFile(file, prompt(THREAD, 'turn-3', 'Third', 5) + complete('turn-3', 'Recovered', 6));
    watcher.signal({ kind: 'working', foregroundThreadPrefix: PREFIX });
    await vi.waitFor(() => expect(events).toHaveLength(7));
    expect(events[6]).toEqual({ hook_event_name: 'Stop', prompt_id: 'turn-3', last_assistant_message: 'Recovered' });
    expect(watcher.status()).toEqual({ state: 'ready' });
  });

  it('selects only the root rollout of the foreground prefix with matching cwd and thread_id', async () => {
    await writeFile(rollout(OTHER), meta(OTHER, cwd) + prompt(OTHER, 'other-turn', 'OTHER_THREAD_SECRET'));
    await writeFile(rollout(CHILD), meta(CHILD, cwd, { parent_thread_id: THREAD, source: { subagent: { thread_spawn: { parent_thread_id: THREAD } } } })
      + prompt(CHILD, 'child-turn', 'SUBAGENT_SECRET'));
    const foreignCwd = '019ce3d5-4444-7be2-922e-b8185a8d7c02';
    await writeFile(rollout(foreignCwd), meta(foreignCwd, path.join(base, 'elsewhere')) + prompt(foreignCwd, 'cwd-turn', 'FOREIGN_CWD_SECRET'));
    const file = rollout(THREAD);
    await writeFile(file, meta(THREAD, cwd));

    watcher.signal({ kind: 'ready', foregroundThreadPrefix: PREFIX });
    await vi.waitFor(() => expect(events).toHaveLength(1));
    await appendFile(file, prompt(OTHER, 'mismatch', 'MISMATCH_SECRET'));
    watcher.signal({ kind: 'working', foregroundThreadPrefix: PREFIX });
    await new Promise(resolve => setTimeout(resolve, 30));
    expect(events).toHaveLength(1);

    await appendFile(file, prompt(THREAD, 'own-turn', 'Own prompt'));
    watcher.signal({ kind: 'working', foregroundThreadPrefix: PREFIX });
    await vi.waitFor(() => expect(events).toHaveLength(2));
    expect(events[1]).toEqual({ hook_event_name: 'UserPromptSubmit', prompt_id: 'own-turn', prompt: 'Own prompt' });
    expect(JSON.stringify(events)).not.toMatch(/OTHER_THREAD_SECRET|SUBAGENT_SECRET|FOREIGN_CWD_SECRET|MISMATCH_SECRET/);
  });

  it('rejects symlinked session folders and a rollout replaced by a symlink after binding', async () => {
    const outside = path.join(base, 'outside');
    await mkdir(outside);
    await writeFile(path.join(outside, 'rollout-2026-12-17T10-00-00-symlinked.jsonl'),
      meta('symlinked', cwd) + prompt('symlinked', 'evil-turn', 'OUTSIDE_SECRET') + complete('evil-turn', 'OUTSIDE_ANSWER'));
    await rm(path.join(state, 'codex', 'sessions'), { recursive: true });
    await symlink(outside, path.join(state, 'codex', 'sessions'));
    watcher.signal({ kind: 'ready', foregroundThreadPrefix: 'symlinked'.slice(0, 8) });
    await new Promise(resolve => setTimeout(resolve, 30));
    expect(events).toEqual([{ hook_event_name: 'SessionStart' }]);

    await rm(path.join(state, 'codex', 'sessions'));
    await mkdir(folder, { recursive: true });
    const file = rollout(THREAD);
    await writeFile(file, meta(THREAD, cwd));
    const bound = watchGuestCodex({ state, cwd, event: async body => { events.push(body); return {}; } });
    try {
      bound.signal({ kind: 'ready', foregroundThreadPrefix: PREFIX });
      await vi.waitFor(() => expect(events).toHaveLength(2));
      await rm(file);
      await symlink(path.join(outside, 'rollout-2026-12-17T10-00-00-symlinked.jsonl'), file);
      bound.signal({ kind: 'working', foregroundThreadPrefix: PREFIX });
      await new Promise(resolve => setTimeout(resolve, 30));
      expect(events).toHaveLength(2);
      expect(JSON.stringify(events)).not.toContain('OUTSIDE_SECRET');
    } finally { bound.close(); }
  });

  it('stops reading and reporting active status after close', async () => {
    const file = rollout(THREAD);
    await writeFile(file, meta(THREAD, cwd));
    watcher.signal({ kind: 'ready', foregroundThreadPrefix: PREFIX });
    await vi.waitFor(() => expect(events).toHaveLength(1));
    watcher.close();
    expect(watcher.status()).toEqual({ state: 'stopped' });
    await appendFile(file, prompt(THREAD, 'late', 'LATE_SECRET') + complete('late', 'LATE_ANSWER'));
    watcher.signal({ kind: 'working', foregroundThreadPrefix: PREFIX });
    await new Promise(resolve => setTimeout(resolve, 30));
    expect(events).toEqual([{ hook_event_name: 'SessionStart' }]);
  });

  it('coalesces rapid terminal frames into one pass and one SessionStart', async () => {
    const file = rollout(THREAD);
    await writeFile(file, meta(THREAD, cwd));
    let release!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    const localEvents: Json[] = [];
    const local = watchGuestCodex({ state, cwd, event: async body => {
      if (localEvents.length === 0) await gate;
      localEvents.push(body);
      return {};
    } });
    try {
      for (let i = 0; i < 50; i += 1) local.signal({ kind: 'working', foregroundThreadPrefix: PREFIX });
      await appendFile(file, prompt(THREAD, 'turn-1', 'Batched') + complete('turn-1', 'Batched answer'));
      release();
      for (let i = 0; i < 50; i += 1) local.signal({ kind: 'ready', foregroundThreadPrefix: PREFIX });
      await vi.waitFor(() => expect(localEvents.map(event => event.hook_event_name))
        .toEqual(['SessionStart', 'UserPromptSubmit', 'Stop']));
      await new Promise(resolve => setTimeout(resolve, 30));
      expect(localEvents).toHaveLength(3);
    } finally { local.close(); }
  });

  it('marks a rejected event callback in status instead of swallowing the error silently', async () => {
    const file = rollout(THREAD);
    await writeFile(file, meta(THREAD, cwd));
    const failing = watchGuestCodex({ state, cwd, event: async body => {
      if (body.hook_event_name === 'UserPromptSubmit') throw new Error('synthetic callback failure');
      return {};
    } });
    try {
      failing.signal({ kind: 'ready', foregroundThreadPrefix: PREFIX });
      await new Promise(resolve => setTimeout(resolve, 20));
      await appendFile(file, prompt(THREAD, 'turn-1', 'Fails delivery'));
      failing.signal({ kind: 'working', foregroundThreadPrefix: PREFIX });
      await vi.waitFor(() => expect(failing.status().issue).toBe('provider'));
    } finally { failing.close(); }
  });
});
