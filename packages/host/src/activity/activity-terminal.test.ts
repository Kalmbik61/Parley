/**
 * Состояние сессии codex по терминалу (спека комнат Organic, 3.6): хуков Codex харнесс не включает,
 * сигналы заголовка и уведомлений (`pty/codex-terminal.ts`) идут в тот же сервис активности, что и
 * хуки Claude Code, и дальше — тем же путём: `activity.changed`, внимание окна, уведомления macOS.
 */

import { appendFile, mkdir, mkdtemp, rm, stat, utimes, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  addSession,
  createWork,
  hookedSince,
  transitionSession,
  updateMap,
  workPaths,
} from '@parley/core';
import type { EventData, EventName, SessionRef } from '@parley/protocol';
import { refKey } from '@parley/protocol';
import type { HostContext } from '../context.js';
import { hostText } from '../host-text.js';
import type { CodexSignal } from '../pty/codex-terminal.js';
import { createWorksService } from '../works/works-service.js';
import type { WorksService } from '../works/works-service.js';
import { createActivityService, startupWaitFromEnv } from './activity-service.js';
import type { ActivityService, ActivityServiceOptions } from './activity-service.js';

let home = '';
let project = '';
let claudeRoot = '';
let codexRoot = '';
let broadcasts: Array<{ event: EventName; data: unknown }>;
let services: Array<{ stop: () => Promise<void> }> = [];

function fakeHost(): HostContext {
  return {
    version: '0.0.0',
    startedAt: new Date().toISOString(),
    paths: { dir: '', socket: '', token: '', pid: '', log: '' },
    log: { info: () => {}, warn: () => {}, error: () => {} },
    clients: () => [],
    liveSessions: () => 0,
    broadcast: (event, data) => broadcasts.push({ event, data: data as EventData<EventName> }),
    onShutdown: () => {},
    shutdown: async () => {},
    busy: () => {},
  };
}

beforeEach(async () => {
  home = await mkdtemp(path.join(tmpdir(), 'parley-home-'));
  project = await mkdtemp(path.join(tmpdir(), 'parley-project-'));
  claudeRoot = await mkdtemp(path.join(tmpdir(), 'parley-claude-'));
  codexRoot = await mkdtemp(path.join(tmpdir(), 'parley-codex-'));
  process.env['PARLEY_HOME'] = home;
  broadcasts = [];
});

afterEach(async () => {
  await Promise.all(services.map((service) => service.stop()));
  services = [];
  delete process.env['PARLEY_HOME'];
  await Promise.all(
    [home, project, claudeRoot, codexRoot].map((dir) => rm(dir, { recursive: true, force: true })),
  );
});

async function works(): Promise<WorksService> {
  const service = createWorksService(fakeHost());
  services.push(service);
  await service.start();
  return service;
}

function activity(
  worksService: WorksService,
  options: ActivityServiceOptions = {},
): ActivityService {
  const service = createActivityService(fakeHost(), worksService, {
    silenceThresholdMs: 30_000,
    startupWaitMs: 60_000,
    claudeRoot,
    codexRoot,
    ...options,
  });
  services.push(service);
  return service;
}

const settle = (ms = 250): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

const waitFor = async (check: () => boolean, timeoutMs = 5000): Promise<void> => {
  const started = Date.now();
  while (!check()) {
    if (Date.now() - started > timeoutMs) throw new Error('не дождались условия');
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
};

let touches = 0;

/**
 * Настоящая запись в карту работы (меняется цель): она будит службу работ, а с ней и наблюдателя журнала событий.
 * Пустой `updateMap` ничего не пишет и версию не поднимает (план 4, задача 1) — им работу не разбудить.
 */
const touchMap = (workId: string): Promise<unknown> =>
  updateMap(project, workId, (current) => {
    touches += 1;
    current.work.goal = `запись ${touches}`;
  });

/** Заводит активную сессию codex `s-01`; журнала `events/` нет: его заводит запуск или notify. */
async function codexSession(
  over: { provider?: string; providerSessionId?: string | null; eventsDir?: boolean } = {},
): Promise<{ workId: string; ref: SessionRef }> {
  const map = await createWork(project, { title: 'Работа' });
  let sessionId = '';
  await updateMap(project, map.work.id, (current) => {
    const created = addSession(current, {
      provider: over.provider ?? 'codex',
      label: 'кодекс',
      task: 'сделать',
    });
    sessionId = created.id;
    created.launchedBy = 'host';
    if (over.providerSessionId !== undefined) created.providerSessionId = over.providerSessionId;
    transitionSession(current, created.id, 'active');
  });
  if (over.eventsDir === true) {
    await mkdir(workPaths(project, map.work.id).events, { recursive: true });
  }
  return { workId: map.work.id, ref: { projectPath: project, workId: map.work.id, sessionId } };
}

const WORKING: CodexSignal = { kind: 'working' };
const READY: CodexSignal = { kind: 'ready' };
const ACTION: CodexSignal = { kind: 'needs-you', reason: 'action-required', detail: null };
/** OSC 9 «Approval requested: ls -la» — то, что печатает `STUB_APPROVAL` перед заголовком Action Required. */
const APPROVAL: CodexSignal = { kind: 'needs-you', reason: 'approval-requested', detail: 'ls -la' };

it('keeps a scheduled Codex approval out of activity broadcasts and listeners', async () => {
  const { ref } = await codexSession();
  const { ref: manual } = await codexSession();
  const work = await works();
  const refused: string[] = [];
  const service = activity(work, {
    refuseScheduledPrompt: (candidate, kind) => {
      if (candidate.workId !== ref.workId) return false;
      refused.push(kind);
      return true;
    },
  });
  await service.start();
  const needs: SessionRef[] = [];
  service.onChange((candidate, live) => {
    if (live.activity.need !== null) needs.push(candidate);
  });
  service.terminalStarted(ref);
  service.terminalStarted(manual);
  service.terminalSignal(ref, APPROVAL);
  service.terminalSignal(manual, APPROVAL);
  expect(refused).toEqual(['approval']);
  expect(changes(ref)).not.toContain('blocked');
  expect(changes(manual)).toContain('blocked');
  expect(needs).toEqual([manual]);
});

it('consumes a scheduled Notification from the journal without publishing its text', async () => {
  const { ref, workId } = await codexSession({ provider: 'claude', eventsDir: true });
  const work = await works();
  const kinds: string[] = [];
  const service = activity(work, {
    refuseScheduledPrompt: (candidate, kind) => {
      if (candidate.workId !== workId) return false;
      kinds.push(kind);
      return true;
    },
  });
  await service.start();
  await writeFile(path.join(workPaths(project, workId).events, `${ref.sessionId}.jsonl`), JSON.stringify({
    hook_event_name: 'Notification', notification_type: 'permission_prompt', message: 'private tool argument',
  }) + '\n');
  await waitFor(() => kinds.includes('approval'));
  expect(changes(ref)).not.toContain('blocked');
  expect(JSON.stringify(broadcasts)).not.toContain('private tool argument');
});

it('keeps an unattended Codex startup wait away from notifications', async () => {
  const { ref } = await codexSession();
  const work = await works();
  const startupWaits: SessionRef[] = [];
  const service = activity(work, {
    startupWaitMs: 15,
    suppressScheduledStartup: candidate => {
      startupWaits.push(candidate);
      return true;
    },
  });
  await service.start();
  service.terminalStarted(ref);
  await waitFor(() => startupWaits.length > 0);
  expect(broadcasts.some(event => event.event === 'host.notice')).toBe(false);
  expect(changes(ref)).not.toContain('blocked');
});

describe('scheduled Session startup deadline', () => {
  afterEach(() => { vi.useRealTimers(); });

  it.each([
    { provider: 'claude', worktree: true }, { provider: 'claude', worktree: false },
    { provider: 'glm', worktree: false }, { provider: 'codex', worktree: false },
    { provider: 'qwen', worktree: false }, { provider: 'opencode', worktree: false },
    { provider: 'kimi', worktree: false }, { provider: 'grok', worktree: false },
  ])('ends a silent $provider startup (worktree=$worktree) without asking the human', async ({ provider, worktree }) => {
    const { ref } = await codexSession({ provider });
    if (worktree) {
      await updateMap(project, ref.workId, (map) => {
        map.sessions[0]!.worktree = {
          path: path.join(project, 'worktree'), branch: 'test', base: 'main', createdAt: new Date().toISOString(),
        };
      });
    }
    const timedOut = vi.fn();
    const service = activity(await works(), {
      startupWaitMs: 20_000, isScheduledSession: () => true, onScheduledStartupTimeout: timedOut,
    });
    await service.start();
    vi.useFakeTimers();
    if (provider === 'codex') service.terminalStarted(ref);
    else service.processStarted(ref);
    await vi.advanceTimersByTimeAsync(19_999);
    expect(timedOut).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(timedOut.mock.calls).toEqual([[ref, 20_000]]);
    expect(broadcasts.filter(event => event.event === 'host.notice')).toEqual([]);
    expect(changes(ref)).not.toContain('blocked');
  });

  it('starts the deadline before the session appears in the snapshot and cancels it on readiness, exit, replacement and stop', async () => {
    const timedOut = vi.fn();
    const service = activity(await works(), {
      startupWaitMs: 20, isScheduledSession: () => true, onScheduledStartupTimeout: timedOut,
    });
    await service.start();
    const ref = { projectPath: project, workId: 'w-9999', sessionId: 's-01' };
    vi.useFakeTimers();

    service.processStarted(ref);
    await vi.advanceTimersByTimeAsync(20);
    expect(timedOut.mock.calls).toEqual([[ref, 20]]);
    timedOut.mockClear();

    service.processStarted(ref);
    service.scheduledStartupReady(ref);
    await vi.advanceTimersByTimeAsync(20);
    service.terminalStarted(ref);
    service.terminalStopped(ref);
    await vi.advanceTimersByTimeAsync(20);

    service.terminalStarted(ref);
    await vi.advanceTimersByTimeAsync(19);
    service.terminalStarted(ref);
    await vi.advanceTimersByTimeAsync(1);
    expect(timedOut).not.toHaveBeenCalled();
    expect(service.waitingForScheduledStartup(ref)).toBe(true);
    await service.stop();
    await vi.advanceTimersByTimeAsync(20);
    expect(timedOut).not.toHaveBeenCalled();
    expect(service.waitingForScheduledStartup(ref)).toBe(false);
  });

  it('gives native Kimi time for its bootstrap without treating a bootstrap error as a permission prompt', async () => {
    const { ref } = await codexSession({ provider: 'kimi' });
    const timedOut = vi.fn();
    const refused = vi.fn();
    const service = createActivityService(fakeHost(), await works(), {
      silenceThresholdMs: 30_000, claudeRoot, codexRoot,
      isScheduledSession: () => true, onScheduledStartupTimeout: timedOut, refuseScheduledPrompt: refused,
    });
    services.push(service);
    await service.start();
    vi.useFakeTimers();
    service.processStarted(ref, Date.now(), 'kimi');
    service.kimiActivity(ref, 'blocked');
    await vi.advanceTimersByTimeAsync(59_999);
    expect(timedOut).not.toHaveBeenCalled();
    expect(refused).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(timedOut.mock.calls).toEqual([[ref, 60_000]]);
  });

  it.each([
    { provider: 'codex', signal: (a: ActivityService, ref: SessionRef) => a.terminalSignal(ref, READY) },
    { provider: 'qwen', signal: (a: ActivityService, ref: SessionRef) =>
      a.qwenStatus(ref, { state: 'working', kind: null, msg: null }) },
    { provider: 'kimi', signal: (a: ActivityService, ref: SessionRef) => a.kimiActivity(ref, 'working') },
    { provider: 'grok', signal: (a: ActivityService, ref: SessionRef) => a.grokActivity(ref, 'ready') },
  ])('does not limit the runtime of a responding $provider process', async ({ provider, signal }) => {
    const { ref } = await codexSession({ provider });
    const timedOut = vi.fn();
    const service = activity(await works(), {
      startupWaitMs: 20, isScheduledSession: () => true, onScheduledStartupTimeout: timedOut,
    });
    await service.start();
    vi.useFakeTimers();
    if (provider === 'codex') service.terminalStarted(ref);
    else service.processStarted(ref);
    signal(service, ref);
    expect(service.waitingForScheduledStartup(ref)).toBe(false);
    await vi.advanceTimersByTimeAsync(120_000);
    expect(timedOut).not.toHaveBeenCalled();
  });

  it('counts a fresh OpenCode startup event and ignores an old event on resume', async () => {
    const { ref, workId } = await codexSession({ provider: 'opencode', eventsDir: true });
    const file = path.join(workPaths(project, workId).events, `${ref.sessionId}.jsonl`);
    const old = new Date(Date.now() - 60_000);
    const startup = (at: Date) => JSON.stringify({ hook_event_name: 'SessionStart', timestamp: at.toISOString() }) + '\n';
    await writeFile(file, startup(old));
    await utimes(file, old, old);
    const timedOut = vi.fn();
    const service = activity(await works(), {
      startupWaitMs: 4000, isScheduledSession: () => true, onScheduledStartupTimeout: timedOut,
    });
    await service.start();
    await waitFor(() => service.get(ref)?.activity.lastEventAt != null);
    service.processStarted(ref);
    expect(service.waitingForScheduledStartup(ref)).toBe(true);
    await appendFile(file, startup(new Date()));
    await touchMap(workId);
    await waitFor(() => !service.waitingForScheduledStartup(ref));
    expect(timedOut).not.toHaveBeenCalled();
  });

  it('keeps the Claude startup deadline when the first journal read mixes an old SessionStart and a fresh Notification', async () => {
    const { ref, workId } = await codexSession({ provider: 'claude', providerSessionId: 'claude-resume', eventsDir: true });
    const file = path.join(workPaths(project, workId).events, `${ref.sessionId}.jsonl`);
    const old = new Date(Date.now() - 60_000);
    await writeFile(file, '{"hook_event_name":"SessionStart","source":"startup"}\n');
    await utimes(file, old, old);
    const timedOut = vi.fn();
    const service = activity(await works(), {
      startupWaitMs: 20_000, isScheduledSession: () => true, onScheduledStartupTimeout: timedOut,
    });
    vi.useFakeTimers();
    service.processStarted(ref);
    const fresh = new Date(Date.now() + 1000);
    await appendFile(file, '{"hook_event_name":"Notification","notification_type":"idle_prompt"}\n');
    await utimes(file, fresh, fresh);
    await service.start();

    await vi.waitFor(() => expect(service.get(ref)?.activity.lastEventAt).toBe(fresh.toISOString()));
    expect(service.waitingForScheduledStartup(ref)).toBe(true);
    await vi.advanceTimersByTimeAsync(20_000);
    expect(timedOut.mock.calls).toEqual([[ref, 20_000]]);

    service.processStarted(ref);
    expect(service.waitingForScheduledStartup(ref)).toBe(true);
    service.scheduledStartupReady(ref); // The host calls this on the current process's HTTP SessionStart.
    expect(service.waitingForScheduledStartup(ref)).toBe(false);
    await vi.advanceTimersByTimeAsync(20_000);
    expect(timedOut).toHaveBeenCalledTimes(1);
  });

  it.each([
    { type: 'system', fields: { subtype: 'stop_hook_summary' }, waiting: true },
    { type: 'assistant', fields: { message: { role: 'assistant', content: 'current turn' } }, waiting: false },
  ])('uses the Claude transcript work record time for scheduled startup ($type)', async ({ type, fields, waiting }) => {
    const id = 'claude-resume';
    const { ref } = await codexSession({ provider: 'claude', providerSessionId: id });
    const dir = path.join(claudeRoot, '-project');
    await mkdir(dir);
    const file = path.join(dir, `${id}.jsonl`);
    const spawnedAt = Date.now();
    const old = new Date(spawnedAt - 60_000).toISOString();
    const fresh = new Date(spawnedAt + 1000).toISOString();
    const record = (type: string, timestamp: string, fields: Record<string, unknown>): string =>
      `${JSON.stringify({ type, sessionId: id, timestamp, ...fields })}\n`;
    await writeFile(file,
      record('user', old, { message: { role: 'user', content: 'previous turn' } }) +
      record(type, fresh, fields),
    );
    const service = activity(await works(), { isScheduledSession: () => true });
    service.processStarted(ref, spawnedAt);
    await service.start();
    expect(await service.historyLog({ provider: 'claude', providerSessionId: id }, true)).toEqual({ file, root: claudeRoot });
    expect(service.waitingForScheduledStartup(ref)).toBe(waiting);
  });
});

function changes(ref: SessionRef): string[] {
  return broadcasts
    .filter((entry) => entry.event === 'activity.changed')
    .map((entry) => entry.data as { ref: SessionRef; activity: { activity: string } })
    .filter((entry) => refKey(entry.ref) === refKey(ref))
    .map((entry) => entry.activity.activity);
}

it('publishes a silent native Kimi turn as working until the actual end, and preserves permissions', async () => {
  const { ref } = await codexSession({ provider: 'kimi' });
  const w = await works();
  let now = Date.now();
  const a = activity(w, { now: () => now, silenceThresholdMs: 30, quietTurnHoldMs: 60 });
  await a.start();
  a.processStarted(ref);
  a.kimiActivity(ref, 'working');
  expect(a.get(ref)?.activity.activity).toBe('working');
  expect(changes(ref).at(-1)).toBe('working');

  now += 1_000;
  await settle(100);
  expect(a.get(ref)?.activity).toMatchObject({ activity: 'working', turnEndedAt: null });
  expect(a.current().find(({ ref: target }) => refKey(target) === refKey(ref))?.activity.activity).toBe('working');
  expect(changes(ref)).not.toContain('unseen');

  a.kimiActivity(ref, 'blocked');
  expect(changes(ref).at(-1)).toBe('blocked');
  a.kimiActivity(ref, 'working');
  expect(changes(ref).at(-1)).toBe('working');
  now += 1;
  a.kimiActivity(ref, 'ended');
  expect(a.get(ref)?.activity).toMatchObject({ activity: 'unseen', turnEndedAt: new Date(now).toISOString() });
  expect(changes(ref).at(-1)).toBe('unseen');
  a.markSeen(ref, new Date(now).toISOString());
  expect(changes(ref).at(-1)).toBe('idle');

  a.kimiActivity(ref, 'working');
  expect(changes(ref).at(-1)).toBe('working');
  a.terminalStopped(ref);
  expect(changes(ref).at(-1)).toBe('idle');
});

it.each(['kimi', 'grok'] as const)('%s: ошибка вендора в конце хода — failure, следующий ход её снимает', async (provider) => {
  const { ref } = await codexSession({ provider });
  const w = await works();
  let now = Date.now();
  const a = activity(w, { now: () => now });
  await a.start();
  a.processStarted(ref);
  const say = provider === 'kimi' ? a.kimiActivity.bind(a) : a.grokActivity.bind(a);
  say(ref, 'working');
  now += 1_000;
  // Хук без текста приходит раньше строки журнала с ошибкой.
  say(ref, 'ended');
  const at = new Date(now).toISOString();
  now += 500;
  say(ref, 'ended', undefined, { error: 'provider.api_error', text: 'model not found', at, turnId: 't1' });
  expect(a.get(ref)?.activity).toMatchObject({ activity: 'unseen', need: null, failure: { since: at, error: 'provider.api_error', text: 'model not found', turnId: 't1' } });
  now += 1_000;
  say(ref, 'working');
  expect(a.get(ref)?.activity.failure).toBeUndefined();
});

const notices = (kind: string): Array<Record<string, unknown>> =>
  broadcasts
    .filter((entry) => entry.event === 'host.notice')
    .map((entry) => entry.data as Record<string, unknown>)
    .filter((notice) => notice['kind'] === kind);

/** Сервис с запущенной сессией codex: процесс «под хостом» уже стартовал. */
async function started(options: ActivityServiceOptions = {}, over = {}) {
  const { workId, ref } = await codexSession(over);
  const w = await works();
  const a = activity(w, options);
  await a.start();
  a.terminalStarted(ref);
  await settle(100);
  return { a, w, workId, ref };
}

describe('сигналы терминала codex → активность', () => {
  it.each(['task_complete', 'turn_aborted'])(
    '%s в rollout завершает ход без Ready и notify, следующий ход снова работает',
    async (type) => {
      const { a, ref } = await started({}, { providerSessionId: 'rollout-state' });
      const dir = path.join(codexRoot, '2026', '10', '05');
      await mkdir(dir, { recursive: true });
      const file = path.join(dir, 'rollout-2026-10-05T10-00-00-rollout-state.jsonl');
      const record = (type: string, timestamp: string) =>
        `${JSON.stringify({ timestamp, type: 'event_msg', payload: { type } })}\n`;
      a.terminalSignal(ref, WORKING);
      await settle(40);
      const endedAt = new Date().toISOString();
      await writeFile(
        file,
        `${JSON.stringify({ timestamp: endedAt, type: 'session_meta', payload: { id: 'rollout-state', cwd: project, source: 'cli' } })}\n` +
          record(type, endedAt),
      );
      await waitFor(() => a.get(ref)?.activity.activity === 'unseen');
      expect(a.get(ref)?.activity.turnEndedAt).toBe(endedAt);
      // Явное событие хода из rollout (в том числе прерывание человеком) — граница хода для брошенного `wait_for`.
      expect(a.get(ref)?.activity.turnBoundaryAt).toBe(endedAt);
      a.markSeen(ref);
      expect(a.get(ref)?.activity.activity).toBe('idle');

      // Служебные записи после ответа не означают новый ход.
      await appendFile(file, record('token_count', new Date().toISOString()));
      await settle(300);
      expect(a.get(ref)?.activity.activity).toBe('idle');

      await appendFile(file, record('task_started', new Date().toISOString()));
      await waitFor(() => a.get(ref)?.activity.activity === 'working');
      a.terminalSignal(ref, ACTION);
      expect(a.get(ref)?.activity.activity).toBe('blocked');
      await appendFile(file, record('token_count', new Date().toISOString()));
      await settle(300);
      expect(a.get(ref)?.activity.activity).toBe('blocked');
    },
    15_000,
  );

  it('turnBoundaryAt: граница от turn_aborted переживает начало следующего хода, а task_complete её поднимает', async () => {
    const { a, ref } = await started({}, { providerSessionId: 'rollout-boundary' });
    const dir = path.join(codexRoot, '2026', '10', '27');
    await mkdir(dir, { recursive: true });
    const file = path.join(dir, 'rollout-2026-10-27T10-00-00-rollout-boundary.jsonl');
    const record = (type: string, timestamp: string) =>
      `${JSON.stringify({ timestamp, type: 'event_msg', payload: { type } })}\n`;
    a.terminalSignal(ref, WORKING);
    await settle(40);
    const abortedAt = new Date().toISOString();
    await writeFile(
      file,
      `${JSON.stringify({ timestamp: abortedAt, type: 'session_meta', payload: { id: 'rollout-boundary', cwd: project, source: 'cli' } })}\n` +
        record('turn_aborted', abortedAt),
    );
    await waitFor(() => a.get(ref)?.activity.activity === 'unseen');
    expect(a.get(ref)?.activity.turnBoundaryAt).toBe(abortedAt);

    // Следующий ход: в потоке Codex остаётся одно последнее событие хода (`task_started`), `Stop` от прерывания из него
    // пропал, но граница держится на прежнем времени.
    await appendFile(file, record('task_started', new Date(Date.parse(abortedAt) + 1000).toISOString()));
    await waitFor(() => a.get(ref)?.activity.activity === 'working');
    expect(a.get(ref)?.activity.turnEndedAt).toBeNull();
    expect(a.get(ref)?.activity.turnBoundaryAt).toBe(abortedAt);

    // Конец следующего хода двигает границу вперёд.
    const completedAt = new Date(Date.parse(abortedAt) + 2000).toISOString();
    await appendFile(file, record('task_complete', completedAt));
    await waitFor(() => a.get(ref)?.activity.activity === 'unseen');
    expect(a.get(ref)?.activity.turnBoundaryAt).toBe(completedAt);
  }, 20_000);

  it('без строк notify в журнале событий конец хода и «хуки приходили» берутся из терминала и rollout', async () => {
    // Журнала `events/` нет вовсе: ни одной строки Stop от notify.
    const startedAtMs = Date.now();
    const { a, ref } = await started({}, { providerSessionId: 'rollout-no-notify' });
    const dir = path.join(codexRoot, '2026', '10', '07');
    await mkdir(dir, { recursive: true });
    const file = path.join(dir, 'rollout-2026-10-07T10-00-00-rollout-no-notify.jsonl');
    const record = (type: string, timestamp: string) =>
      `${JSON.stringify({ timestamp, type: 'event_msg', payload: { type } })}\n`;
    a.terminalSignal(ref, WORKING);
    await settle(40);
    a.terminalSignal(ref, { kind: 'turn-complete' });
    await settle(40);
    const at = new Date().toISOString();
    await writeFile(
      file,
      `${JSON.stringify({ timestamp: at, type: 'session_meta', payload: { id: 'rollout-no-notify', cwd: project, source: 'cli' } })}\n` +
        record('task_started', at) +
        record('task_complete', new Date(Date.now() + 10).toISOString()),
    );
    await settle(600);
    const live = a.get(ref);
    expect(live?.activity.turnEndedAt).not.toBeNull();
    expect(hookedSince(live?.activity, startedAtMs)).toBe(true);
    expect(live?.activity.activity).not.toBe('working');
  }, 20_000);

  it('working → working; ready → unseen; markSeen → idle', async () => {
    const { a, ref } = await started();

    a.terminalSignal(ref, WORKING);
    expect(a.get(ref)?.activity.activity).toBe('working');

    a.terminalSignal(ref, READY);
    expect(a.get(ref)?.activity.activity).toBe('unseen');

    a.markSeen(ref);
    await settle(50);
    expect(a.get(ref)?.activity.activity).toBe('idle');
  });

  it('заголовок Action Required и уведомление об одобрении — blocked («нужен ты»)', async () => {
    const { a, ref } = await started();
    a.terminalSignal(ref, WORKING);

    a.terminalSignal(ref, ACTION);
    expect(a.get(ref)?.activity.activity).toBe('blocked');

    // Ответили — спиннер снова: blocked снимает работа.
    a.terminalSignal(ref, WORKING);
    expect(a.get(ref)?.activity.activity).toBe('working');

    a.terminalSignal(ref, APPROVAL);
    expect(a.get(ref)?.activity.activity).toBe('blocked');
  });

  it('turn-complete — конец хода, как ready', async () => {
    const { a, ref } = await started();
    a.terminalSignal(ref, WORKING);
    a.terminalSignal(ref, { kind: 'turn-complete' });
    expect(a.get(ref)?.activity.activity).toBe('unseen');
  });

  it('неизвестное состояния не меняет: ни «работает», ни сброса, ни рассылки', async () => {
    const { a, ref } = await started();
    a.terminalSignal(ref, WORKING);
    a.terminalSignal(ref, READY);
    const before = changes(ref).length;

    a.terminalSignal(ref, { kind: 'unknown', source: 'title' });
    a.terminalSignal(ref, { kind: 'unknown', source: 'notification' });
    expect(a.get(ref)?.activity.activity).toBe('unseen');
    expect(changes(ref).length).toBe(before);
  });

  it('до первого известного сигнала состояние тусклое (idle), а не «работает»', async () => {
    const { a, ref } = await started();
    a.terminalSignal(ref, { kind: 'unknown', source: 'title' });
    expect(a.get(ref)?.activity.activity).toBe('idle');
    expect(a.get(ref)?.activity.lastEventAt).toBeNull();
  });

  it('Waiting у Codex: кадры спиннера новее ParleyWaitStart ожидания не снимают, конец хода — снимает', async () => {
    const { a, ref, workId } = await started({}, { eventsDir: true });
    const journal = path.join(workPaths(project, workId).events, `${ref.sessionId}.jsonl`);
    const line = (extra: Record<string, unknown>): string =>
      `${JSON.stringify({ hook_event_name: 'ParleyWaitStart', ...extra })}\n`;

    a.terminalSignal(ref, WORKING);
    // MCP-сервер сессии записал начало ожидания: wait_for внутри хода.
    await appendFile(journal, line({ parley_wait_target: 's-02', parley_wait_id: 'w1' }));
    await waitFor(() => a.get(ref)?.activity.waitingFor === 's-02');

    // Спиннер крутится дальше: время сигнала обновляется на каждом кадре и новее строки ожидания.
    await settle(30);
    for (let frame = 0; frame < 5; frame += 1) a.terminalSignal(ref, WORKING);
    // Пересчёт от постороннего события (запись журнала): прежде синтетический UserPromptSubmit снимал ожидание.
    await appendFile(journal, `${JSON.stringify({ hook_event_name: 'StubReady' })}\n`);
    await settle(400);
    expect(a.get(ref)?.activity.activity).toBe('working');
    expect(a.get(ref)?.activity.waitingFor).toBe('s-02');
    expect(a.get(ref)?.metrics?.waitingFor).toBe('s-02');

    // Ход кончился: ожидание не переживает его.
    a.terminalSignal(ref, READY);
    expect(a.get(ref)?.activity.activity).toBe('unseen');
    expect(a.get(ref)?.activity.waitingFor).toBeNull();
  }, 20_000);

  it('повторные сигналы того же состояния (кадры спиннера) не рассылают activity.changed', async () => {
    const { a, ref } = await started();
    a.terminalSignal(ref, WORKING);
    const count = changes(ref).length;
    for (let frame = 0; frame < 20; frame += 1) a.terminalSignal(ref, WORKING);
    expect(changes(ref).length).toBe(count);
  });

  it('под хостом порог тишины ход не кончает: ни кадров, ни сигналов дольше порога — сессия работает', async () => {
    // Codex с личным `tui.animations=false` или долгий инструмент не пишут заголовок весь ход; процесс под
    // хостом жив (его выход — `terminalStopped`), а конец хода — `Ready`, OSC 9 или `Stop` от notify.
    const { a, ref } = await started({ silenceThresholdMs: 400 });
    a.terminalSignal(ref, WORKING);

    await settle(1000);
    expect(a.get(ref)?.activity.activity).toBe('working');

    // Кадры вернулись после паузы — всё ещё «работает», и рассылка на них не идёт.
    const count = changes(ref).length;
    for (let frame = 0; frame < 6; frame += 1) a.terminalSignal(ref, WORKING);
    expect(a.get(ref)?.activity.activity).toBe('working');
    expect(changes(ref).length).toBe(count);

    // Конец хода приходит сигналом, а не тишиной.
    a.terminalSignal(ref, READY);
    expect(a.get(ref)?.activity.activity).toBe('unseen');
  }, 20_000);

  it('порог тишины по-прежнему роняет `working` сессии codex, чей процесс не под хостом', async () => {
    // Сессия записана в карте как codex, но запущена не окном (например, CLI): терминала у хоста нет,
    // состояние — по журналу, как у всякой, и порог тишины действует.
    const { workId, ref } = await codexSession({ eventsDir: true });
    // Строка — до старта: её приносит первое чтение журнала, а не уведомление fs.watch. Старт заводит
    // наблюдателей (журналы, индекс логов), на macOS каждый новый пересоздаёт общий для процесса поток
    // FSEvents, и запись в этот миг не доходила ни до одного из них: `working` не наступало вовсе.
    const journal = path.join(workPaths(project, workId).events, `${ref.sessionId}.jsonl`);
    await appendFile(journal, `${JSON.stringify({ hook_event_name: 'UserPromptSubmit' })}\n`);
    // Часы сервиса стоят на времени строки (событие журнала получает mtime файла): порог не истечёт,
    // как бы ни запоздало чтение, пока часы не сдвинуты.
    const at = (await stat(journal)).mtime.getTime();
    let now = at;
    const w = await works();
    const a = activity(w, { silenceThresholdMs: 1500, now: () => now });
    await a.start();
    await waitFor(() => a.get(ref)?.activity.activity === 'working');

    // Порог позади: сессию пересчитывает таймер тишины, и ход окончен.
    now = at + 1501;
    await waitFor(() => a.get(ref)?.activity.activity === 'unseen', 6000);
  }, 20_000);

  it('Stop от notify новее сигнала работы завершает ход, но следующий кадр спиннера возвращает `working`', async () => {
    // Журнал даёт событию время файла на момент чтения; `Stop`, который скрипт notify дописал позже
    // последнего кадра, перекрывает сигнал терминала. Ход при этом идёт (следующий ход из очереди Tab
    // начинается сразу после конца предыдущего), и повторный кадр того же вида обязан это исправить.
    const { a, ref, workId } = await started();
    a.terminalSignal(ref, WORKING);
    await settle(30);

    const dir = workPaths(project, workId).events;
    await mkdir(dir, { recursive: true });
    await appendFile(path.join(dir, `${ref.sessionId}.jsonl`), `${JSON.stringify({ hook_event_name: 'Stop' })}\n`);
    await touchMap(workId);
    await waitFor(() => a.get(ref)?.activity.activity === 'unseen');

    await settle(30);
    a.terminalSignal(ref, WORKING);
    expect(a.get(ref)?.activity.activity).toBe('working');
    // И держится: пересчёт от чужого события (запись в карту) порядок не ломает.
    await touchMap(workId);
    await settle(200);
    expect(a.get(ref)?.activity.activity).toBe('working');
  }, 20_000);

  it('Stop от notify во время Action Required не снимает «нужен ты»: следующее мигание заголовка возвращает blocked', async () => {
    const { a, ref, workId } = await started();
    a.terminalSignal(ref, WORKING);
    a.terminalSignal(ref, ACTION);
    expect(a.get(ref)?.activity.activity).toBe('blocked');
    await settle(30);

    const dir = workPaths(project, workId).events;
    await mkdir(dir, { recursive: true });
    await appendFile(path.join(dir, `${ref.sessionId}.jsonl`), `${JSON.stringify({ hook_event_name: 'Stop' })}\n`);
    await touchMap(workId);
    await waitFor(() => a.get(ref)?.activity.activity === 'unseen');

    // Заголовок Action Required мигает, пока Codex ждёт человека: следующее мигание — тот же вид сигнала.
    await settle(30);
    a.terminalSignal(ref, ACTION);
    expect(a.get(ref)?.activity.activity).toBe('blocked');
  }, 20_000);

  it('повторный сигнал, с которым состояние согласно, пересчёта не заводит', async () => {
    const { a, ref } = await started();
    a.terminalSignal(ref, WORKING);
    a.terminalSignal(ref, WORKING);
    const count = changes(ref).length;
    for (let frame = 0; frame < 30; frame += 1) a.terminalSignal(ref, WORKING);
    a.terminalSignal(ref, READY);
    for (let frame = 0; frame < 5; frame += 1) a.terminalSignal(ref, READY);
    expect(changes(ref).length).toBe(count + 1);
  });

  it('первый Ready с запуска — агент у приглашения, а не конец хода: не unseen и без «finished»', async () => {
    const before = Date.now();
    const { a, ref } = await started();
    a.terminalSignal(ref, READY);

    // Тусклое состояние, как у свежей сессии Claude, но хост «в курсе»: по сигналу можно отправлять и будить.
    expect(a.get(ref)?.activity.activity).toBe('idle');
    expect(a.get(ref)?.activity.turnEndedAt).toBeNull();
    expect(hookedSince(a.get(ref)?.activity, before)).toBe(true);

    // Повторные Ready (заголовок переписывается при смене ветки или модели) ничего не меняют.
    for (let repeat = 0; repeat < 3; repeat += 1) a.terminalSignal(ref, READY);
    expect(a.get(ref)?.activity.activity).toBe('idle');
    expect(changes(ref)).not.toContain('unseen');
  });

  it('Ready после хода — конец хода; следующий за ним Ready ничего не меняет', async () => {
    const { a, ref } = await started();
    a.terminalSignal(ref, READY);
    a.terminalSignal(ref, WORKING);
    a.terminalSignal(ref, READY);
    expect(a.get(ref)?.activity.activity).toBe('unseen');
    a.terminalSignal(ref, READY);
    expect(a.get(ref)?.activity.activity).toBe('unseen');
  });

  it('agent-turn-complete до всякого заголовка работы — конец хода, а не приглашение', async () => {
    const { a, ref } = await started();
    a.terminalSignal(ref, { kind: 'turn-complete' });
    expect(a.get(ref)?.activity.activity).toBe('unseen');
    a.terminalSignal(ref, READY);
    expect(a.get(ref)?.activity.activity).toBe('unseen');
  });

  it('конец хода от notify (Stop в журнале) после сигнала работы завершает ход', async () => {
    const { a, ref, workId } = await started();
    a.terminalSignal(ref, WORKING);
    await settle(30);

    const dir = workPaths(project, workId).events;
    await mkdir(dir, { recursive: true });
    await appendFile(
      path.join(dir, `${ref.sessionId}.jsonl`),
      `${JSON.stringify({ hook_event_name: 'Stop', last_assistant_message: 'Готово.' })}\n`,
    );
    // Журнал заведён после старта: наблюдатель подхватит его по следующей настоящей записи в карту.
    await touchMap(workId);
    await waitFor(() => a.get(ref)?.activity.activity === 'unseen');
  }, 20_000);

  it('замена агента: лимит прежнего процесса (StopFailure в журнале) новому процессу Codex need не даёт', async () => {
    const { workId, ref } = await codexSession({ eventsDir: true });
    // Журнал общий у сессии: прежний агент (Claude) упёрся в лимит до замены.
    await appendFile(
      path.join(workPaths(project, workId).events, `${ref.sessionId}.jsonl`),
      `${JSON.stringify({ hook_event_name: 'StopFailure', error: 'rate_limit', last_assistant_message: "You've hit your session limit" })}\n`,
    );
    const w = await works();
    const a = activity(w);
    await a.start();
    // Журнал прежнего процесса хост уже прочитал: без границы его лимит стоял бы и у нового агента.
    await waitFor(() => a.get(ref)?.activity.need?.kind === 'limit');
    a.terminalStarted(ref);
    await settle(150);
    expect(a.get(ref)?.activity.need ?? null).toBeNull();
    a.terminalSignal(ref, READY);
    await settle(50);
    expect(a.get(ref)?.activity.need ?? null).toBeNull();
    // Новая строка журнала — уже нового процесса — по-прежнему читается.
    a.terminalSignal(ref, WORKING);
    await settle(30);
    await appendFile(
      path.join(workPaths(project, workId).events, `${ref.sessionId}.jsonl`),
      `${JSON.stringify({ hook_event_name: 'Stop', last_assistant_message: 'Готово.' })}\n`,
    );
    await touchMap(workId);
    await waitFor(() => a.get(ref)?.activity.activity === 'unseen');
  }, 20_000);

  it('Stop, записанный до последнего сигнала работы, следующий ход не перекрывает', async () => {
    const { a, ref, workId } = await started();
    const dir = workPaths(project, workId).events;
    await mkdir(dir, { recursive: true });
    await appendFile(
      path.join(dir, `${ref.sessionId}.jsonl`),
      `${JSON.stringify({ hook_event_name: 'Stop' })}\n`,
    );
    await touchMap(workId);
    await waitFor(() => a.get(ref)?.activity.activity === 'unseen');

    await settle(60);
    a.terminalSignal(ref, WORKING);
    expect(a.get(ref)?.activity.activity).toBe('working');
    // Пересчёт от чужого события (запись в карту) порядок не ломает: Stop старше сигнала.
    await touchMap(workId);
    await settle(200);
    expect(a.get(ref)?.activity.activity).toBe('working');
  }, 20_000);

  it('лог rollout не возвращает working после конца хода: под хостом состояние ведёт терминал', async () => {
    const started1 = new Date().toISOString();
    const { a, ref } = await started({}, { providerSessionId: 'нить-лога' });
    // Запись лога новее сигнала конца хода — как `task_complete` и `token_count` после хода.
    const dir = path.join(codexRoot, '2026', '09', '29');
    await mkdir(dir, { recursive: true });
    a.terminalSignal(ref, WORKING);
    await settle(40);
    a.terminalSignal(ref, READY);
    await settle(40);
    await writeFile(
      path.join(dir, 'rollout-2026-09-29T10-00-00-нить-лога.jsonl'),
      `${JSON.stringify({
        timestamp: new Date().toISOString(),
        type: 'session_meta',
        payload: { id: 'нить-лога', timestamp: started1, cwd: project, source: 'cli' },
      })}\n${JSON.stringify({
        timestamp: new Date(Date.now() + 5000).toISOString(),
        type: 'event_msg',
        payload: { type: 'task_complete' },
      })}\n`,
    );
    await settle(600);
    expect(a.get(ref)?.activity.activity).toBe('unseen');
  }, 20_000);

  it('сигнал для сессии, чей процесс хостом не запускался, ничего не меняет', async () => {
    const { ref } = await codexSession();
    const w = await works();
    const a = activity(w);
    await a.start();
    await settle(100);

    a.terminalSignal(ref, WORKING);
    expect(a.get(ref)?.activity.activity).not.toBe('working');
  });

  it('незапущенный процесс (terminalStopped) забывает состояние: сессия читается по журналу', async () => {
    const { a, ref } = await started();
    a.terminalSignal(ref, WORKING);
    expect(a.get(ref)?.activity.activity).toBe('working');

    a.terminalStopped(ref);
    // Процесс вышел без Stop: терминал больше не «работает», журнал пуст — тусклое состояние.
    expect(a.get(ref)?.activity.activity).toBe('idle');
    // И поздний сигнал прошлого процесса уже ничего не меняет.
    a.terminalSignal(ref, WORKING);
    expect(a.get(ref)?.activity.activity).toBe('idle');
  });

  it('новый процесс той же сессии (resume) начинает с чистого состояния', async () => {
    const { a, ref } = await started();
    a.terminalSignal(ref, ACTION);
    expect(a.get(ref)?.activity.activity).toBe('blocked');

    a.terminalStarted(ref);
    expect(a.get(ref)?.activity.activity).toBe('idle');
    expect(a.get(ref)?.activity.lastEventAt).toBeNull();
  });

  it('у нового процесса (resume) первый Ready снова приглашение, хотя у прошлого были ходы', async () => {
    const { a, ref } = await started();
    a.terminalSignal(ref, WORKING);
    a.terminalSignal(ref, READY);
    expect(a.get(ref)?.activity.activity).toBe('unseen');

    a.terminalStarted(ref);
    a.terminalSignal(ref, READY);
    expect(a.get(ref)?.activity.activity).toBe('idle');
    expect(a.get(ref)?.activity.lastEventAt).not.toBeNull();
  });

  it('lastEventAt — момент известного сигнала: по нему pty.send и будильник знают, что хост «в курсе»', async () => {
    const before = Date.now();
    const { a, ref } = await started();
    expect(hookedSince(a.get(ref)?.activity, before)).toBe(false);

    a.terminalSignal(ref, READY);
    expect(hookedSince(a.get(ref)?.activity, before)).toBe(true);
  });

  it('сигнал claude-сессии терминалом не считается: ссылка на сессию без состояния — пусто', async () => {
    const { ref } = await codexSession({ provider: 'claude' });
    const w = await works();
    const a = activity(w);
    await a.start();
    await settle(100);
    a.terminalSignal(ref, WORKING);
    expect(a.get(ref)?.activity.activity).toBe('idle');
  });
});

describe('экраны старта codex — «нужен ты» с причиной', () => {
  it('нет ни Ready, ни Working за срок — blocked и одно уведомление startup-wait', async () => {
    const { a, ref } = await started({ startupWaitMs: 150 });
    expect(a.get(ref)?.activity.activity).toBe('idle');

    await waitFor(() => a.get(ref)?.activity.activity === 'blocked');
    expect(a.get(ref)?.activity.need).toMatchObject({ kind: 'startup', detail: null });
    expect(notices('startup-wait')).toHaveLength(1);
    expect(notices('startup-wait')[0]).toMatchObject({ kind: 'startup-wait', ref });
    expect(String(notices('startup-wait')[0]?.['text'])).toMatch(
      /^S\d+ has not shown a status since launch — it may be waiting for sign-in or folder trust in the Codex terminal$/,
    );

    // Повторных уведомлений нет.
    await settle(400);
    expect(notices('startup-wait')).toHaveLength(1);
  }, 20_000);

  it('Ready пришёл в срок — ни blocked, ни уведомления', async () => {
    const { a, ref } = await started({ startupWaitMs: 300 });
    a.terminalSignal(ref, READY);
    await settle(600);
    expect(a.get(ref)?.activity.activity).toBe('idle');
    expect(a.get(ref)?.activity.lastEventAt).not.toBeNull();
    expect(notices('startup-wait')).toHaveLength(0);
  }, 20_000);

  it('Working в срок — тоже снимает ожидание', async () => {
    const { a, ref } = await started({ startupWaitMs: 200 });
    a.terminalSignal(ref, WORKING);
    await settle(500);
    expect(a.get(ref)?.activity.activity).toBe('working');
    expect(notices('startup-wait')).toHaveLength(0);
  }, 20_000);

  it('после экрана старта человек прошёл доверие — Ready снимает blocked: агент у приглашения, ход не кончался', async () => {
    const { a, ref } = await started({ startupWaitMs: 100 });
    await waitFor(() => a.get(ref)?.activity.activity === 'blocked');

    a.terminalSignal(ref, READY);
    expect(a.get(ref)?.activity.activity).toBe('idle');
    expect(a.get(ref)?.activity.need).toBeNull();
    expect(changes(ref)).not.toContain('unseen');
  }, 20_000);

  it('незнакомые заголовки срок не снимают: их «неизвестно» — это и есть экран, которого не узнали', async () => {
    const { a, ref } = await started({ startupWaitMs: 150 });
    a.terminalSignal(ref, { kind: 'unknown', source: 'title' });
    await waitFor(() => a.get(ref)?.activity.activity === 'blocked');
  }, 20_000);

  it('процесс вышел до срока — таймер снят, уведомления нет', async () => {
    const { a, ref } = await started({ startupWaitMs: 150 });
    a.terminalStopped(ref);
    await settle(400);
    expect(notices('startup-wait')).toHaveLength(0);
    expect(a.get(ref)?.activity.activity).toBe('idle');
  }, 20_000);

  it('перезапуск процесса заводит срок заново', async () => {
    const { a, ref } = await started({ startupWaitMs: 500 });
    await settle(300);
    a.terminalStarted(ref);
    await settle(300);
    // С первого запуска прошло больше срока (около 700 мс при 500), со второго — 300: срок не вышел.
    expect(notices('startup-wait')).toHaveLength(0);
    await waitFor(() => notices('startup-wait').length === 1);
  }, 20_000);

  it('остановка сервиса снимает таймеры срока', async () => {
    const { a, ref } = await started({ startupWaitMs: 150 });
    await a.stop();
    await settle(400);
    expect(notices('startup-wait')).toHaveLength(0);
    void ref;
  }, 20_000);
});

describe('need у codex: причина ожидания человека (спека «Застрявшие сессии», 3.2)', () => {
  it('поток STUB_APPROVAL (OSC 9, затем заголовок) — approval с командой; мигание заголовка вид не понижает', async () => {
    const { a, ref } = await started();
    a.terminalSignal(ref, WORKING);
    a.terminalSignal(ref, APPROVAL);
    a.terminalSignal(ref, ACTION);

    expect(a.get(ref)?.activity.activity).toBe('blocked');
    const need = a.get(ref)?.activity.need;
    expect(need).toMatchObject({
      kind: 'approval',
      detail: 'ls -la',
      resetsAt: null,
      window: null,
      account: null,
    });

    // Заголовок мигает, пока Codex ждёт человека: ни вид, ни начало эпизода не меняются.
    await settle(30);
    a.terminalSignal(ref, ACTION);
    expect(a.get(ref)?.activity.need).toEqual(need);

    // Ответили: кадр спиннера снимает ожидание.
    a.terminalSignal(ref, WORKING);
    expect(a.get(ref)?.activity.need).toBeNull();
  });

  it('один заголовок Action Required — question без текста', async () => {
    const { a, ref } = await started();
    a.terminalSignal(ref, WORKING);
    a.terminalSignal(ref, ACTION);

    expect(a.get(ref)?.activity.activity).toBe('blocked');
    expect(a.get(ref)?.activity.need).toMatchObject({ kind: 'question', detail: null });
  });

  it('заголовок, затем OSC 9 об одобрении — approval с прежним since', async () => {
    const { a, ref } = await started();
    a.terminalSignal(ref, WORKING);
    a.terminalSignal(ref, ACTION);
    const question = a.get(ref)?.activity.need;
    expect(question?.kind).toBe('question');

    await settle(30);
    a.terminalSignal(ref, APPROVAL);
    expect(a.get(ref)?.activity.need).toMatchObject({
      kind: 'approval',
      detail: 'ls -la',
      since: question?.since,
    });
  });
});

describe('need у codex: лимит и вход из rollout (спека «Застрявшие сессии», 3.2)', () => {
  // Настоящая форма записи: `error` лежит в самом `task_complete` (core/codex/codex.test.ts).
  const LIMIT_TEXT =
    "You've hit your usage limit. Upgrade to Pro (https://chatgpt.com/explore/pro) or try again at Jan 5th, 2031 7:27 PM.";
  const AUTH_TEXT = 'Your access token could not be refreshed. Please log out and sign in again.';

  /** Rollout сессии `thread`, ход которой кончился ошибкой Codex в момент `at`. */
  async function failedRollout(
    thread: string,
    at: string,
    error: { message: string; codex_error_info: unknown },
  ): Promise<void> {
    const dir = path.join(codexRoot, '2026', '10', '13');
    await mkdir(dir, { recursive: true });
    const line = (timestamp: string, type: string, payload: Record<string, unknown>): string =>
      `${JSON.stringify({ timestamp, type, payload })}\n`;
    await writeFile(
      path.join(dir, `rollout-2026-10-13T10-00-00-${thread}.jsonl`),
      line(at, 'session_meta', { id: thread, cwd: project, source: 'cli' }) +
        line(at, 'event_msg', { type: 'task_started', turn_id: 't1' }) +
        line(at, 'event_msg', {
          type: 'task_complete',
          turn_id: 't1',
          last_agent_message: null,
          error,
        }),
    );
  }

  it('usage_limit_exceeded, а следом Ready — limit с временем из «try again at»; новый ход его снимает', async () => {
    const { a, ref } = await started({}, { providerSessionId: 'rollout-limit' });
    a.terminalSignal(ref, WORKING);
    await settle(40);
    const at = new Date().toISOString();
    await failedRollout('rollout-limit', at, {
      message: LIMIT_TEXT,
      codex_error_info: 'usage_limit_exceeded',
    });
    await waitFor(() => a.get(ref)?.activity.need?.kind === 'limit');

    // Codex пишет заголовок Ready сразу за ошибкой: конец хода от терминала новее ошибки и её не теряет.
    await settle(30);
    a.terminalSignal(ref, READY);
    expect(a.get(ref)?.activity.activity).toBe('unseen');
    expect(a.get(ref)?.activity.need).toEqual({
      kind: 'limit',
      since: at,
      detail: LIMIT_TEXT,
      // Пояс — машины хоста: время без привязки к поясу тест строит от него же.
      resetsAt: new Date(2031, 0, 5, 19, 27).toISOString(),
      window: null,
      account: null,
    });

    // Ход кончен и просмотрен — лимит остаётся: ждёт он человека, а не просмотра.
    a.markSeen(ref);
    expect(a.get(ref)?.activity.activity).toBe('idle');
    expect(a.get(ref)?.activity.need?.kind).toBe('limit');

    a.terminalSignal(ref, WORKING);
    expect(a.get(ref)?.activity.need).toBeNull();
  }, 20_000);

  it('unauthorized — sign-in (вход)', async () => {
    const { a, ref } = await started({}, { providerSessionId: 'rollout-auth' });
    a.terminalSignal(ref, WORKING);
    await settle(40);
    await failedRollout('rollout-auth', new Date().toISOString(), {
      message: AUTH_TEXT,
      codex_error_info: 'unauthorized',
    });
    await waitFor(() => a.get(ref)?.activity.need?.kind === 'sign-in');

    await settle(30);
    a.terminalSignal(ref, READY);
    expect(a.get(ref)?.activity.need).toMatchObject({
      kind: 'sign-in',
      account: 'auth',
      detail: AUTH_TEXT,
      resetsAt: null,
    });
  }, 20_000);

  it('прочая ошибка, кончившая ход (rate_limit_exceeded), — failure с текстом и ходом Codex, а не need; новый ход её снимает', async () => {
    const { a, ref } = await started({}, { providerSessionId: 'rollout-retry' });
    a.terminalSignal(ref, WORKING);
    await settle(40);
    const at = new Date().toISOString();
    await failedRollout('rollout-retry', at, {
      message: 'Rate limit reached',
      codex_error_info: 'rate_limit_exceeded',
    });
    await waitFor(() => a.get(ref)?.activity.activity === 'unseen');
    expect(a.get(ref)?.activity.need).toBeNull();
    expect(a.get(ref)?.activity.failure).toEqual({ since: at, error: 'rate_limit_exceeded', text: 'Rate limit reached', turnId: 't1' });
    await settle(30);
    a.terminalSignal(ref, WORKING);
    expect(a.get(ref)?.activity.failure).toBeUndefined();
  }, 20_000);

  it('новый процесс (resume) ошибку прошлого не наследует', async () => {
    const { a, ref } = await started({}, { providerSessionId: 'rollout-resume' });
    a.terminalSignal(ref, WORKING);
    await settle(40);
    await failedRollout('rollout-resume', new Date().toISOString(), {
      message: LIMIT_TEXT,
      codex_error_info: 'usage_limit_exceeded',
    });
    await waitFor(() => a.get(ref)?.activity.need?.kind === 'limit');

    await settle(30);
    a.terminalStarted(ref);
    a.terminalSignal(ref, READY);
    expect(a.get(ref)?.activity.activity).toBe('idle');
    expect(a.get(ref)?.activity.need).toBeNull();
  }, 20_000);
});

describe('у codex нет хуков — предупреждений о них нет', () => {
  it('hooks-missing и trust-wait для сессии codex не приходят, хотя журнала нет', async () => {
    const { ref } = await codexSession();
    const w = await works();
    const a = activity(w, { trustWaitMs: 100 });
    await a.start();
    a.terminalStarted(ref);
    a.terminalSignal(ref, READY);
    await settle(500);

    expect(notices('hooks-missing')).toHaveLength(0);
    expect(notices('trust-wait')).toHaveLength(0);
  }, 20_000);

  it('и без процесса под хостом (запущена не им) — сессия codex без журнала не «сломанные хуки»', async () => {
    await codexSession();
    const w = await works();
    const a = activity(w);
    await a.start();
    await settle(300);
    expect(notices('hooks-missing')).toHaveLength(0);
  }, 20_000);

  it('OpenCode has no Claude Code hooks: before its bridge writes the journal (no events/ yet) there is no hooks-missing', async () => {
    await codexSession({ provider: 'opencode' });
    const w = await works();
    const a = activity(w);
    await a.start();
    await settle(300);
    expect(notices('hooks-missing')).toHaveLength(0);
  }, 20_000);
});

describe('startupWaitFromEnv — рычаг E2E', () => {
  it('целое от 100 мс до десяти минут принимается', () => {
    expect(startupWaitFromEnv({ PARLEY_CODEX_STARTUP_MS: '1500' })).toBe(1500);
    expect(startupWaitFromEnv({ PARLEY_CODEX_STARTUP_MS: ' 100 ' })).toBe(100);
    expect(startupWaitFromEnv({ PARLEY_CODEX_STARTUP_MS: '600000' })).toBe(600_000);
  });

  it('прежнее имя HARNAS_CODEX_STARTUP_MS читается как запасное; PARLEY_* главнее; пустое новое не перекрывает', () => {
    expect(startupWaitFromEnv({ HARNAS_CODEX_STARTUP_MS: '1500' })).toBe(1500);
    expect(startupWaitFromEnv({ PARLEY_CODEX_STARTUP_MS: '200', HARNAS_CODEX_STARTUP_MS: '1500' })).toBe(200);
    expect(startupWaitFromEnv({ PARLEY_CODEX_STARTUP_MS: '', HARNAS_CODEX_STARTUP_MS: '1500' })).toBe(1500);
  });

  it('нет переменной, пустая, не число, дробная, слишком малая или большая — игнорируется', () => {
    for (const value of [undefined, '', ' ', 'много', '1.5', '99', '600001', '-5']) {
      expect(
        startupWaitFromEnv(value === undefined ? {} : { PARLEY_CODEX_STARTUP_MS: value }),
        String(value),
      ).toBeUndefined();
    }
  });
});

/**
 * Сторож Codex сообщает о долгом вызове или незавершённой ячейке. Срок сам по себе не доказывает,
 * что ход ждёт человека: состояние и `need` определяются событиями провайдера.
 */
describe('сторож Codex: нейтральная диагностика code mode без вывода', () => {
  const row = (record: unknown) => `${JSON.stringify(record)}\n`;
  const exec = (at: string, input: string, callId = 'call_exec') =>
    row({ timestamp: at, type: 'response_item', payload: { type: 'custom_tool_call', name: 'exec', call_id: callId, input } });
  const execOutput = (at: string, callId = 'call_exec') =>
    row({ timestamp: at, type: 'response_item', payload: { type: 'custom_tool_call_output', call_id: callId, output: 'Script completed' } });
  const fn = (at: string, name: string, args: string, callId: string) =>
    row({ timestamp: at, type: 'response_item', payload: { type: 'function_call', name, call_id: callId, arguments: args } });
  const now = () => new Date().toISOString();

  async function rollout(a: ActivityService, id: string, body: string, at = now()): Promise<string> {
    const dir = path.join(codexRoot, '2026', '10', '16');
    await mkdir(dir, { recursive: true });
    const file = path.join(dir, `rollout-2026-10-16T10-00-00-${id}.jsonl`);
    await writeFile(
      file,
      row({ timestamp: at, type: 'session_meta', payload: { id, cwd: project, source: 'cli' } }) +
        row({ timestamp: at, type: 'event_msg', payload: { type: 'task_started' } }) +
        body,
    );
    // На macOS fs.watch может пропустить создание или дозапись rollout: используем путь поллера хоста.
    await a.reindexLog(file);
    return file;
  }

  async function appendRollout(a: ActivityService, file: string, body: string): Promise<void> {
    await appendFile(file, body);
    await a.reindexLog(file);
  }

  const STUCK_TEXT = /^S\d+ has not returned from a Codex tool call\.$/;

  it('русская диагностика называет незавершённую операцию без инструкции одобрить её', () => {
    expect(hostText('codexCallWaiting', { session: 'S01' }).in('ru')).toBe(
      'Сессия S01 ждёт завершения вызова инструмента Codex.',
    );
    expect(hostText('codexCallUnfinished', { session: 'S01' }).in('ru')).toBe(
      'Сессия S01 завершила ход, пока инструмент ещё работал.',
    );
  });

  it('s21: a completed turn with a yielded cell keeps its provider state and emits one diagnostic', async () => {
    const { a, ref } = await started({ codexCallGraceMs: 150 }, { providerSessionId: 'yielded-cell' });
    a.terminalSignal(ref, WORKING);
    const stamp = now();
    const file = await rollout(a, 'yielded-cell', exec(stamp, 'text(await tools.exec_command({cmd:"git fetch"}));') +
      row({ timestamp: stamp, type: 'response_item', payload: { type: 'custom_tool_call_output', call_id: 'call_exec', output: 'Script running with cell ID 58\nOutput:\n' } }) +
      row({ timestamp: stamp, type: 'event_msg', payload: { type: 'task_complete' } }));
    await waitFor(() => notices('codex-call-wait').length === 1);
    expect(a.get(ref)?.activity).toMatchObject({ activity: 'unseen', need: null });
    expect(notices('codex-call-wait')).toHaveLength(1);
    expect(String(notices('codex-call-wait')[0]?.['text'])).toContain('finished its turn with an unfinished tool operation');
    await settle(400);
    expect(notices('codex-call-wait')).toHaveLength(1);
    await appendRollout(a, file, fn(now(), 'wait', '{"cell_id":"58"}', 'finish') +
      row({ timestamp: now(), type: 'response_item', payload: { type: 'function_call_output', call_id: 'finish', output: 'Script completed\nOutput:\n' } }));
    expect(a.get(ref)?.activity.activity).toBe('unseen');
    expect(a.get(ref)?.activity.need).toBeNull();
    expect(changes(ref)).not.toContain('blocked');
  }, 15_000);

  it('a yielded cell in an active turn does not trigger the finished-turn alert', async () => {
    const { a, ref } = await started({ codexCallGraceMs: 150 }, { providerSessionId: 'active-cell' });
    a.terminalSignal(ref, WORKING);
    const stamp = now();
    await rollout(a, 'active-cell', exec(stamp, 'text(await tools.exec_command({cmd:"pnpm test"}));') +
      row({ timestamp: stamp, type: 'response_item', payload: { type: 'custom_tool_call_output', call_id: 'call_exec', output: 'Script running with cell ID 58\nOutput:\n' } }));
    await settle(700);
    expect(a.get(ref)?.activity.activity).toBe('working');
    expect(notices('codex-call-wait')).toHaveLength(0);
  }, 15_000);

  it('exec без вывода дольше ожидания и запаса — working и одно уведомление codex-call-wait', async () => {
    const { a, ref } = await started({ codexCallGraceMs: 150 }, { providerSessionId: 'stuck-exec' });
    a.terminalSignal(ref, WORKING);
    const file = await rollout(
      a,
      'stuck-exec',
      exec(now(), '// @exec: {"yield_time_ms": 1}\ntext(await tools.mcp__parley__check_inbox({}));'),
    );

    await waitFor(() => notices('codex-call-wait').length === 1);
    expect(notices('codex-call-wait')).toHaveLength(1);
    expect(notices('codex-call-wait')[0]).toMatchObject({ kind: 'codex-call-wait', ref });
    expect(String(notices('codex-call-wait')[0]?.['text'])).toMatch(STUCK_TEXT);

    // Повторных уведомлений о том же вызове нет.
    await settle(400);
    expect(notices('codex-call-wait')).toHaveLength(1);
    expect(a.get(ref)?.activity).toMatchObject({ activity: 'working', need: null });

    // Вывод пришёл — ход по-прежнему идёт.
    await appendRollout(a, file, execOutput(now()));
    await waitFor(() => a.get(ref)?.activity.activity === 'working');
    expect(notices('codex-call-wait')).toHaveLength(1);
  }, 15_000);

  it('до срока — working без уведомления; явное ожидание ячейки срок продлевает', async () => {
    const { a, ref } = await started({ codexCallGraceMs: 150 }, { providerSessionId: 'long-yield' });
    a.terminalSignal(ref, WORKING);
    await rollout(a, 'long-yield', exec(now(), '// @exec: {"yield_time_ms": 60000}\ntext(await tools.exec_command({cmd:"pnpm test"}));'));
    await settle(700);
    expect(a.get(ref)?.activity.activity).toBe('working');
    expect(notices('codex-call-wait')).toHaveLength(0);
  }, 15_000);

  it('без прагмы ожидание по умолчанию — 30 с: за полсекунды сторож не срабатывает', async () => {
    const { a, ref } = await started({ codexCallGraceMs: 150 }, { providerSessionId: 'default-yield' });
    a.terminalSignal(ref, WORKING);
    await rollout(a, 'default-yield', exec(now(), 'text(await tools.mcp__parley__get_map({}));'));
    await settle(700);
    expect(a.get(ref)?.activity.activity).toBe('working');
    expect(notices('codex-call-wait')).toHaveLength(0);
  }, 15_000);

  it('wait (function_call) без вывода сторожится так же', async () => {
    const { a, ref } = await started({ codexCallGraceMs: 150 }, { providerSessionId: 'stuck-wait' });
    a.terminalSignal(ref, WORKING);
    await rollout(a, 'stuck-wait', fn(now(), 'wait', '{"cell_id":"41","yield_time_ms":1}', 'call_wait'));
    await waitFor(() => notices('codex-call-wait').length === 1);
    expect(notices('codex-call-wait')).toHaveLength(1);
    expect(a.get(ref)?.activity).toMatchObject({ activity: 'working', need: null });
  }, 15_000);

  it('прочие вызовы без вывода не сторожатся: MCP напрямую (wait_for ждёт до получаса), shell', async () => {
    const { a, ref } = await started({ codexCallGraceMs: 150 }, { providerSessionId: 'not-code-mode' });
    a.terminalSignal(ref, WORKING);
    await rollout(
      a,
      'not-code-mode',
      fn(now(), 'mcp__parley__wait_for', '{"target":"inbox"}', 'c1') + fn(now(), 'shell_command', '{}', 'c2'),
    );
    await settle(700);
    expect(a.get(ref)?.activity.activity).toBe('working');
    expect(notices('codex-call-wait')).toHaveLength(0);
  }, 15_000);

  it('«нужен ты» от терминала не дублируется уведомлением сторожа, пока терминал сам говорит Action Required', async () => {
    const { a, ref } = await started({ codexCallGraceMs: 150 }, { providerSessionId: 'action-required' });
    // Ход и вызов в rollout — раньше окна одобрения в терминале, как в жизни: `task_started` не старше сигнала (в ту же
    // миллисекунду тоже) `eventsFor` считает новым ходом и вернул бы working.
    const before = new Date(Date.now() - 1000).toISOString();
    await rollout(
      a,
      'action-required',
      exec(before, '// @exec: {"yield_time_ms": 1}\ntext(await tools.mcp__parley__check_inbox({}));'),
      before,
    );
    a.terminalSignal(ref, ACTION);
    await settle(700);
    expect(a.get(ref)?.activity.activity).toBe('blocked');
    expect(notices('codex-call-wait')).toHaveLength(0);
  }, 15_000);

  // Служебная запись в rollout после конца хода: пересчёт сессии без новых событий хода.
  const tokenCount = () => row({ timestamp: now(), type: 'event_msg', payload: { type: 'token_count' } });

  it('an inner command exit does not turn a delayed outer result into an approval', async () => {
    const { a, ref } = await started({ codexCallGraceMs: 150 }, { providerSessionId: 'delayed-outer' });
    a.terminalSignal(ref, WORKING);
    const callAt = now();
    const file = await rollout(
      a,
      'delayed-outer',
      exec(callAt, '// @exec: {"yield_time_ms": 1}\ntext(await tools.exec_command({cmd:"git fetch"}));') +
        fn(callAt, 'exec_command', '{"cmd":"git fetch"}', 'inner') +
        row({ timestamp: callAt, type: 'response_item', payload: { type: 'function_call_output', call_id: 'inner', output: 'Process exited with code 128' } }),
      callAt,
    );

    await waitFor(() => notices('codex-call-wait').length === 1);
    expect(String(notices('codex-call-wait')[0]?.['text'])).toMatch(STUCK_TEXT);
    expect(a.get(ref)?.activity).toMatchObject({ activity: 'working', need: null });
    expect(changes(ref)).not.toContain('blocked');

    // Пересчёт не создаёт ожидание и не дублирует диагностику.
    await appendRollout(a, file, tokenCount());
    await settle(400);
    expect(a.get(ref)?.activity).toMatchObject({ activity: 'working', need: null });
    expect(notices('codex-call-wait')).toHaveLength(1);

    await appendRollout(a, file, execOutput(now()) +
      row({ timestamp: now(), type: 'event_msg', payload: { type: 'task_complete' } }));
    await waitFor(() => a.get(ref)?.activity.activity === 'unseen');
    expect(a.get(ref)?.activity.need).toBeNull();
    expect(notices('codex-call-wait')).toHaveLength(1);
  }, 15_000);

  it('a real terminal approval after an overdue diagnostic clears when work resumes', async () => {
    const { a, ref } = await started({ codexCallGraceMs: 150 }, { providerSessionId: 'overdue-approval' });
    a.terminalSignal(ref, WORKING);
    const stamp = new Date(Date.now() - 1000).toISOString();
    const file = await rollout(
      a,
      'overdue-approval',
      exec(stamp, '// @exec: {"yield_time_ms": 1}\ntext(await tools.exec_command({cmd:"ls -la"}));'),
      stamp,
    );
    await waitFor(() => notices('codex-call-wait').length === 1);
    expect(a.get(ref)?.activity).toMatchObject({ activity: 'working', need: null });

    a.terminalSignal(ref, APPROVAL);
    a.terminalSignal(ref, ACTION);
    expect(a.get(ref)?.activity).toMatchObject({ activity: 'blocked', need: { kind: 'approval', detail: 'ls -la' } });
    const need = a.get(ref)?.activity.need;
    await appendRollout(a, file, tokenCount());
    await settle(300);
    expect(a.get(ref)?.activity.need).toEqual(need);

    a.terminalSignal(ref, WORKING);
    expect(a.get(ref)?.activity).toMatchObject({ activity: 'working', need: null });
    await appendRollout(a, file, execOutput(now()));
    await settle(300);
    expect(a.get(ref)?.activity).toMatchObject({ activity: 'working', need: null });
    expect(notices('codex-call-wait')).toHaveLength(1);
  }, 15_000);

  it('a finished turn with an unfinished cell stays finished across recomputes', async () => {
    const { a, ref } = await started({ codexCallGraceMs: 150 }, { providerSessionId: 'cell-diagnostic' });
    a.terminalSignal(ref, WORKING);
    const stamp = now();
    const file = await rollout(
      a,
      'cell-diagnostic',
      exec(stamp, 'text(await tools.exec_command({cmd:"git fetch"}));') +
        row({ timestamp: stamp, type: 'response_item', payload: { type: 'custom_tool_call_output', call_id: 'call_exec', output: 'Script running with cell ID 58\nOutput:\n' } }) +
        row({ timestamp: stamp, type: 'event_msg', payload: { type: 'task_complete' } }),
      stamp,
    );

    await waitFor(() => notices('codex-call-wait').length === 1);
    expect(String(notices('codex-call-wait')[0]?.['text'])).toMatch(/^S\d+ finished its turn with an unfinished tool operation\.$/);
    expect(a.get(ref)?.activity).toMatchObject({ activity: 'unseen', need: null });

    await appendRollout(a, file, tokenCount());
    await settle(300);
    expect(a.get(ref)?.activity).toMatchObject({ activity: 'unseen', need: null });
    expect(notices('codex-call-wait')).toHaveLength(1);
    expect(changes(ref)).not.toContain('blocked');
  }, 15_000);

  it('a stuck cell while the fold holds a limit need: the limit need stays, the watcher adds no approval', async () => {
    const limitText =
      "You've hit your usage limit. Upgrade to Pro (https://chatgpt.com/explore/pro) or try again at Jan 5th, 2031 7:27 PM.";
    const { a, ref } = await started({ codexCallGraceMs: 150 }, { providerSessionId: 'cell-limit' });
    a.terminalSignal(ref, WORKING);
    const stamp = now();
    await rollout(
      a,
      'cell-limit',
      exec(stamp, 'text(await tools.exec_command({cmd:"git fetch"}));') +
        row({ timestamp: stamp, type: 'response_item', payload: { type: 'custom_tool_call_output', call_id: 'call_exec', output: 'Script running with cell ID 58\nOutput:\n' } }) +
        row({
          timestamp: stamp,
          type: 'event_msg',
          payload: {
            type: 'task_complete',
            last_agent_message: null,
            error: { message: limitText, codex_error_info: 'usage_limit_exceeded' },
          },
        }),
      stamp,
    );

    // Сторож сработал на том же пересчёте, что увидел ошибку лимита.
    await waitFor(() => notices('codex-call-wait').length === 1);
    await waitFor(() => a.get(ref)?.activity.need?.kind === 'limit');
    expect(a.get(ref)?.activity.need).toMatchObject({ kind: 'limit', since: stamp, detail: limitText });
    expect(a.get(ref)?.activity.activity).not.toBe('blocked');
    await settle(300);
    expect(a.get(ref)?.activity.need?.kind).toBe('limit');
  }, 15_000);
});
