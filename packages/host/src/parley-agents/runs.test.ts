import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { openMemoryDb } from '@parley/core';
import {
  AGENT_RUNS_CONCURRENT,
  AGENT_RUNS_KEEP,
  commandNamesDir,
  createAgentRuns,
  createRunJournal,
  psCommandOf,
  RUN_MINUTES_MAX,
  RUN_SPENT_WINDOW_MS,
  type AgentRun,
  type AgentRunsDeps,
  type RunInput,
  type RunState,
} from './runs.js';
import type { RunEnd, RunHandle, RunRequest, RunResult } from './run-executor.js';

const HOME = '/home/parley-test';
const dirOf = (id: string): string => `${HOME}/agents/runs/${id}`;
const T0 = Date.UTC(2026, 11, 7, 10, 0, 0);
const MINUTE = 60_000;

interface Fake {
  request: RunRequest;
  started(pid: number | null): void;
  end(result: RunResult): void;
  fail(error: Error): void;
  cancelled: boolean;
}

function setup(extra: Partial<AgentRunsDeps> = {}, db: DatabaseSync = openMemoryDb()) {
  const fakes: Fake[] = [];
  const clock = { at: T0 };
  const execute = vi.fn((request: RunRequest, started: (pid: number | null) => void): RunHandle => {
    let resolve: (result: RunResult) => void = () => {};
    let reject: (error: Error) => void = () => {};
    const fake: Fake = { request, started, end: (result) => resolve(result), fail: (error) => reject(error), cancelled: false };
    fakes.push(fake);
    return {
      // Как настоящий исполнитель: отмена снаружи даёт итог `interrupted`.
      cancel: () => {
        fake.cancelled = true;
        resolve(ended({ state: 'interrupted', summary: 'The run was cancelled.' }));
      },
      done: new Promise<RunResult>((res, rej) => {
        resolve = res;
        reject = rej;
      }),
    };
  });
  const log = vi.fn();
  const runs = createAgentRuns({ db, home: HOME, execute, now: () => clock.at, log, ...extra });
  return { runs, fakes, execute, db, clock, log };
}

const input = (extra: Partial<RunInput> = {}): RunInput => ({
  scheduleId: null,
  agent: 'daily',
  expectedHash: null,
  projectPath: '/project',
  task: 'check the build',
  provider: 'claude',
  model: null,
  trigger: 'manual',
  maxMinutes: 10,
  ...extra,
});
const ended = (end: RunEnd, extra: Partial<RunResult> = {}): RunResult => ({ end, agentHash: 'hash-real', calls: 0, toolRefs: [], usage: null, providerSessionId: null, ...extra });
const done = (summary = 'all good'): RunResult => ended({ state: 'done', summary });
const settled = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 0));
const rowOf = (db: DatabaseSync, id: string) => db.prepare('SELECT * FROM agent_runs WHERE id = ?').get(id) as unknown as Record<string, unknown> | undefined;

/** Запись, оставшаяся от прежнего хоста (минуя очередь). */
function seed(db: DatabaseSync, row: { id: string; state: RunState; pid?: number | null; scheduleId?: string | null; minute?: number }): void {
  const created = new Date(T0 - 60 * MINUTE + (row.minute ?? 0) * MINUTE).toISOString();
  db.prepare(
    `INSERT INTO agent_runs (id, schedule_id, agent, agent_hash, project_path, task, provider, model, "trigger", state, pid, max_minutes, created_at, started_at) VALUES (?, ?, 'daily', '', '/project', 'task', 'claude', NULL, 'manual', ?, ?, 10, ?, ?)`,
  ).run(row.id, row.scheduleId ?? null, row.state, row.pid ?? null, created, row.state === 'running' ? created : null);
}

describe('журнал шагов запуска', () => {
  it('показывает открытый шаг и сглаживает начальные и завершающие события отдельно по запускам', () => {
    vi.useFakeTimers();
    const db = openMemoryDb();
    const changed = vi.fn();
    const journal = createRunJournal(db, changed, vi.fn());
    try {
      for (const id of ['a', 'b']) seed(db, { id, state: 'running' });
      const token = 'run_' + 'a'.repeat(64);
      const seq = journal.beginTool('a', 'read_file', { path: 'a.txt', token })!;
      expect(journal.listSteps('a')).toMatchObject([{ seq, input: '{"path":"a.txt","token":"[redacted]"}', output: null, ok: null }]);
      journal.addNote('b', 'Working');
      vi.advanceTimersByTime(800);
      journal.endTool('a', seq, true, 'contents ' + token);
      journal.addNote('a', 'Ready');
      expect(journal.listSteps('a', seq)).toMatchObject([{ kind: 'note', output: 'Ready' }]);
      expect(journal.listSteps('a')[0]).toMatchObject({ seq, ok: true, output: 'contents [redacted]', durationMs: 800 });
      expect(changed.mock.calls).toEqual([['a'], ['b']]);
      vi.advanceTimersByTime(200);
      expect(changed.mock.calls).toEqual([['a'], ['b'], ['a']]);
      vi.advanceTimersByTime(2000);
      expect(changed).toHaveBeenCalledTimes(3);
    } finally {
      journal.stop();
      db.close();
      vi.useRealTimers();
    }
  });

  it('ошибка записи попадает в журнал хоста и не прерывает вызывающую сторону', () => {
    const db = openMemoryDb();
    const log = vi.fn();
    const changed = vi.fn();
    const journal = createRunJournal(db, changed, log);
    db.close();
    expect(journal.beginTool('a', 'read_file')).toBeNull();
    expect(journal.addNote('a', 'note')).toBeNull();
    expect(log).toHaveBeenCalledTimes(2);
    expect(changed).not.toHaveBeenCalled();
  });
});

describe('очередь запусков агентов', () => {
  it('второй запуск ждёт первого; порядок по созданию', async () => {
    const { runs, fakes, execute } = setup();
    expect(AGENT_RUNS_CONCURRENT).toBe(1);
    const a = runs.submit(input({ task: 'a' }));
    const b = runs.submit(input({ task: 'b' }));
    const c = runs.submit(input({ task: 'c' }));
    expect(execute).toHaveBeenCalledTimes(1);
    expect(fakes[0]!.request.runId).toBe(a.id);
    expect([runs.get(a.id)?.state, runs.get(b.id)?.state, runs.get(c.id)?.state]).toEqual(['running', 'queued', 'queued']);
    fakes[0]!.end(done());
    await settled();
    expect(execute).toHaveBeenCalledTimes(2);
    expect(fakes[1]!.request.runId).toBe(b.id);
    expect(runs.get(c.id)?.state).toBe('queued');
    fakes[1]!.end(done());
    await settled();
    expect(fakes[2]!.request.runId).toBe(c.id);
    fakes[2]!.end(done());
    await settled();
    expect([a, b, c].map((run) => runs.get(run.id)?.state)).toEqual(['done', 'done', 'done']);
  });

  it('каждое состояние пишется в базу раньше, чем его услышит слушатель', async () => {
    const { runs, fakes, db } = setup();
    const heard: Array<{ event: RunState; stored: unknown }> = [];
    runs.onChanged((run) => heard.push({ event: run.state, stored: rowOf(db, run.id)?.state }));
    const run = runs.submit(input());
    fakes[0]!.end(done());
    await settled();
    expect(heard.map((item) => item.event)).toEqual(['queued', 'running', 'done']);
    for (const item of heard) expect(item.stored).toBe(item.event);
    expect(runs.get(run.id)?.state).toBe('done');
  });

  it('запрос исполнителю собран из записи: ручной запуск без хеша, расписание с хешем', () => {
    const { runs, fakes } = setup();
    const manual = runs.submit(input({ model: 'haiku', maxMinutes: 7, task: 'x' }));
    expect(fakes[0]!.request).toEqual({ runId: manual.id, agent: 'daily', expectedHash: null, projectPath: '/project', task: 'x', provider: 'claude', model: 'haiku', maxMinutes: 7 });
    fakes[0]!.end(done());
    return settled().then(() => {
      const scheduled = runs.submit(input({ scheduleId: 's1', expectedHash: 'hash-saved', trigger: 'schedule' }));
      expect(fakes[1]!.request).toMatchObject({ runId: scheduled.id, expectedHash: 'hash-saved' });
    });
  });

  it('триггер решает проверку хеша: расписание без хеша или с пустым и ручной с хешем отвергаются, запись не создаётся', () => {
    const { runs, execute, db } = setup();
    const rows = (): number => countRows(db, '1 = 1');
    for (const expectedHash of [null, '']) {
      expect(() => runs.submit(input({ scheduleId: 's1', expectedHash, trigger: 'schedule' }))).toThrow('needs the saved hash');
      expect(() => runs.skip(input({ scheduleId: 's1', expectedHash, trigger: 'schedule' }), 'previous-run-alive')).toThrow('needs the saved hash');
    }
    expect(() => runs.submit(input({ expectedHash: 'hash-saved' }))).toThrow('must not carry a hash');
    expect(() => runs.skip(input({ expectedHash: 'hash-saved' }), 'x')).toThrow('must not carry a hash');
    expect(() => runs.submit(input({ expectedHash: '' }))).toThrow('must not carry a hash');
    expect(rows()).toBe(0);
    expect(execute).not.toHaveBeenCalled();
  });

  it('исполнителю уходит хеш расписания из записи, у ручного запуска — null', async () => {
    const { runs, fakes, db } = setup();
    runs.submit(input({ scheduleId: 's1', expectedHash: 'hash-saved', trigger: 'schedule' }));
    expect(fakes[0]!.request.expectedHash).toBe('hash-saved');
    fakes[0]!.end(done());
    await settled();
    // Ручной запуск: в записи хеш пуст до конца запуска, исполнителю всё равно уходит null.
    const manual = runs.submit(input());
    expect(rowOf(db, manual.id)?.agent_hash).toBe('');
    expect(fakes[1]!.request.expectedHash).toBeNull();
    fakes[1]!.end(done());
    await settled();
    // Запись расписания с пустым хешем (ошибка записи, минуя submit) проверку не отключает: исполнитель получает пустую строку, а не null.
    db.prepare(
      `INSERT INTO agent_runs (id, schedule_id, agent, agent_hash, project_path, task, provider, model, "trigger", state, max_minutes, created_at) VALUES ('run-empty-hash', 's9', 'daily', '', '/project', 't', 'claude', NULL, 'schedule', 'queued', 10, ?)`,
    ).run(new Date(T0).toISOString());
    runs.submit(input());
    expect(fakes.find((fake) => fake.request.runId === 'run-empty-hash')?.request.expectedHash).toBe('');
  });

  it('предел минут: 0, -1, 1.5, NaN и больше RUN_MINUTES_MAX отвергаются в submit и skip без записи; 1 и RUN_MINUTES_MAX принимаются', () => {
    expect(RUN_MINUTES_MAX).toBe(60);
    const { runs, execute, db } = setup();
    for (const maxMinutes of [0, -1, 1.5, Number.NaN, RUN_MINUTES_MAX + 1]) {
      expect(() => runs.submit(input({ maxMinutes }))).toThrow('minutes limit');
      expect(() => runs.skip(input({ maxMinutes }), 'x')).toThrow('minutes limit');
    }
    expect(countRows(db, '1 = 1')).toBe(0);
    expect(execute).not.toHaveBeenCalled();
    const low = runs.skip(input({ maxMinutes: 1 }), 'x');
    const high = runs.submit(input({ maxMinutes: RUN_MINUTES_MAX }));
    expect([low.maxMinutes, high.maxMinutes]).toEqual([1, 60]);
  });

  it('pid от исполнителя пишется в запись идущего запуска', () => {
    const { runs, fakes, db } = setup();
    const run = runs.submit(input());
    expect(rowOf(db, run.id)?.pid).toBeNull();
    fakes[0]!.started(4321);
    expect(rowOf(db, run.id)?.pid).toBe(4321);
  });

  it('итог исполнителя записан целиком: состояние, причина, вызовы, расход, сессия провайдера', async () => {
    const { runs, fakes, db } = setup();
    const toolRefs = [{ tool: 'read_file', ok: true, at: 5 }];
    const usage = { inputTokens: 10, outputTokens: 20, costUsd: 0.5 };
    const manual = runs.submit(input());
    fakes[0]!.end(ended({ state: 'needs_human', summary: 'look at this' }, { calls: 3, toolRefs, usage, providerSessionId: 'sess-1' }));
    await settled();
    expect(runs.get(manual.id)).toMatchObject({ state: 'needs_human', reason: null, summary: 'look at this', toolCalls: 3, toolRefs, usage, agentHash: 'hash-real' });
    expect(rowOf(db, manual.id)).toMatchObject({ provider_session_id: 'sess-1', tool_calls: 3 });
    expect(runs.get(manual.id)?.startedAt).toBe(new Date(T0).toISOString());
    expect(runs.get(manual.id)?.endedAt).toBe(new Date(T0).toISOString());

    // У расписания сохранённый хеш остаётся: исполнитель при `agent-changed` вернёт чужой.
    const scheduled = runs.submit(input({ scheduleId: 's1', expectedHash: 'hash-saved', trigger: 'schedule' }));
    fakes[1]!.end(ended({ state: 'failed', reason: 'agent-changed', summary: 'edited' }));
    await settled();
    expect(runs.get(scheduled.id)).toMatchObject({ state: 'failed', reason: 'agent-changed', agentHash: 'hash-saved', toolRefs: [], usage: null });
  });

  it('итоги nothing и interrupted от исполнителя; у отмены причина cancelled', async () => {
    const { runs, fakes } = setup();
    const a = runs.submit(input());
    fakes[0]!.end(ended({ state: 'nothing', summary: 'nothing to do' }));
    await settled();
    const b = runs.submit(input());
    runs.cancel(b.id);
    await settled();
    expect(runs.get(a.id)).toMatchObject({ state: 'nothing', reason: null });
    expect(runs.get(b.id)).toMatchObject({ state: 'interrupted', reason: 'cancelled' });
  });

  it('отвергнутое обещание исполнителя — failed/other, а исключение при старте — failed/start; очередь идёт дальше', async () => {
    let calls = 0;
    const fakeSetup = setup();
    const execute = vi.fn((request: RunRequest, started: (pid: number | null) => void): RunHandle => {
      calls += 1;
      if (calls === 1) throw new Error('no binary');
      return fakeSetup.execute(request, started);
    });
    const { runs, db } = setup({ execute });
    const first = runs.submit(input());
    // Исключение синхронное: запись уже закрыта, а второй запуск не завис в очереди.
    expect(runs.get(first.id)).toMatchObject({ state: 'failed', reason: 'start' });
    expect(runs.get(first.id)?.summary).toContain('no binary');
    const second = runs.submit(input());
    expect(execute).toHaveBeenCalledTimes(2);
    expect(rowOf(db, second.id)?.state).toBe('running');
    const rejected = fakeSetup.fakes[0]!;
    rejected.fail(new Error('boom'));
    await settled();
    expect(runs.get(second.id)).toMatchObject({ state: 'failed', reason: 'other' });
    expect(runs.get(second.id)?.summary).toContain('boom');
    const third = runs.submit(input());
    expect(runs.get(third.id)?.state).toBe('running');
  });

  it('ни одна запись не остаётся queued или running после конца всех путей', async () => {
    const { runs, fakes, db } = setup();
    runs.submit(input());
    const b = runs.submit(input());
    const c = runs.submit(input());
    runs.cancel(b.id);
    fakes[0]!.end(done());
    await settled();
    runs.cancel(c.id);
    await settled();
    expect(db.prepare(`SELECT COUNT(*) AS n FROM agent_runs WHERE state IN ('queued', 'running')`).get()).toEqual({ n: 0 });
  });

  it('skip даёт запись skipped без запуска и сообщает слушателям', () => {
    const { runs, execute, db } = setup();
    const heard: AgentRun[] = [];
    runs.onChanged((run) => heard.push(run));
    const run = runs.skip(input({ scheduleId: 's1', expectedHash: 'h', trigger: 'schedule' }), 'previous-run-alive');
    expect(execute).not.toHaveBeenCalled();
    expect(run).toMatchObject({ state: 'skipped', reason: 'previous-run-alive', scheduleId: 's1', startedAt: null, toolCalls: 0 });
    expect(run.endedAt).toBe(run.createdAt);
    expect(heard.map((item) => item.state)).toEqual(['skipped']);
    expect(rowOf(db, run.id)?.state).toBe('skipped');
  });

  it('alive и aliveManual видят очередь и идущий, но не конец', async () => {
    const { runs, fakes } = setup();
    expect(runs.alive('s1')).toBe(false);
    expect(runs.aliveManual('daily')).toBe(false);
    runs.submit(input({ scheduleId: 's1', expectedHash: 'h', trigger: 'schedule' })); // идёт
    runs.submit(input({ agent: 'other' })); // ждёт
    expect(runs.alive('s1')).toBe(true);
    expect(runs.alive('s2')).toBe(false);
    expect(runs.aliveManual('daily')).toBe(false); // ручного запуска daily нет: идёт запуск расписания
    expect(runs.aliveManual('other')).toBe(true); // ручной стоит в очереди
    fakes[0]!.end(done());
    await settled();
    expect(runs.alive('s1')).toBe(false);
    fakes[1]!.end(done());
    await settled();
    expect(runs.aliveManual('other')).toBe(false);
  });

  it('cancelMany: отмена из слушателя конца запуска не запускает отменяемые записи, очередь идёт дальше к остальным; идущая считается, неизвестная нет', async () => {
    const { runs, fakes, execute } = setup();
    const a = runs.submit(input({ task: 'a' }));
    const b = runs.submit(input({ task: 'b' }));
    const c = runs.submit(input({ task: 'c' }));
    const d = runs.submit(input({ task: 'd' }));
    let cancelled = -1;
    runs.onChanged((run) => {
      if (run.id === a.id && run.state === 'done') cancelled = runs.cancelMany([b.id, c.id, 'run-unknown']);
    });
    fakes[0]!.end(done());
    await settled();
    expect(cancelled).toBe(2);
    // по одной `cancel` отмена b запустила бы c, пока слушатель ещё не дошёл до неё; здесь исполнитель звался только для a и d
    expect(execute).toHaveBeenCalledTimes(2);
    expect(fakes[1]!.request.runId).toBe(d.id);
    expect([b.id, c.id].map((id) => [runs.get(id)?.state, runs.get(id)?.reason, runs.get(id)?.startedAt])).toEqual([
      ['interrupted', 'cancelled', null],
      ['interrupted', 'cancelled', null],
    ]);
    expect(runs.get(d.id)?.state).toBe('running');
    expect(runs.cancelMany([d.id])).toBe(1); // идущая: итог придёт от исполнителя
    await settled();
    expect(runs.get(d.id)).toMatchObject({ state: 'interrupted', reason: 'cancelled' });
    expect(runs.cancelMany([d.id, 'run-unknown'])).toBe(0);
  });

  it('reservedMinutes: ждущие целиком, идущий по остатку предела, идущий за пределом — ноль; завершённые и пропуски ничего не дают; сумма с spentMinutes не падает от раннего конца', async () => {
    const { runs, fakes, clock } = setup();
    expect(runs.reservedMinutes()).toBe(0);
    runs.submit(input({ maxMinutes: 30 })); // идёт: сразу стартует, в T0
    expect(runs.reservedMinutes()).toBe(30); // прошло ноль минут — обещан весь предел
    runs.submit(input({ maxMinutes: 7 })); // ручной, ждёт
    runs.submit(input({ scheduleId: 's1', trigger: 'schedule', expectedHash: 'hash-1', maxMinutes: 5 })); // по расписанию, ждёт
    runs.skip(input({ maxMinutes: 40 }), 'previous-run-alive'); // пропуск ничего не обещает
    expect(runs.reservedMinutes()).toBe(30 + 7 + 5);
    // идущий минуту из тридцати: тратит 1, остаток 29; ждущие целиком
    clock.at = T0 + MINUTE;
    expect(runs.spentMinutes(0)).toBe(1);
    expect(runs.reservedMinutes()).toBe(29 + 7 + 5);
    expect(runs.spentMinutes(0) + runs.reservedMinutes()).toBe(30 + 7 + 5);
    // идущий дошёл до своего предела и перешагнул его (исполнитель ещё не закончил): ноль, а не отрицательное
    clock.at = T0 + 45 * MINUTE;
    expect(runs.reservedMinutes()).toBe(7 + 5);
    // он кончился, второй стал идущим: его предел обещан целиком, у ждущего третьего тоже
    fakes[0]!.end(done());
    await settled();
    expect(runs.reservedMinutes()).toBe(7 + 5);
    clock.at = T0 + 47 * MINUTE;
    expect(runs.reservedMinutes()).toBe(5 + 5); // второй идёт 2 из 7
    fakes[1]!.end(done());
    await settled();
    fakes[2]!.end(done());
    await settled();
    expect(runs.reservedMinutes()).toBe(0);
  });

  it('spentMinutes: завершённые, идущий до now, начатые раньше окна не входят, длительность не больше maxMinutes', async () => {
    const { runs, fakes, clock } = setup();
    runs.submit(input()); // A: T0 … T0+4
    clock.at = T0 + 4 * MINUTE;
    fakes[0]!.end(done());
    await settled();
    runs.submit(input()); // B: T0+4 … T0+7
    clock.at = T0 + 7 * MINUTE;
    fakes[1]!.end(done());
    await settled();
    runs.submit(input()); // C идёт с T0+7
    runs.submit(input({ maxMinutes: 1 })); // D ждёт: минут не тратит
    runs.skip(input(), 'previous-run-alive'); // пропуск тоже
    clock.at = T0 + 9 * MINUTE;
    expect(runs.spentMinutes(0)).toBe(4 + 3 + 2);
    expect(runs.spentMinutes(T0 + 1)).toBe(3 + 2); // A начат до окна
    expect(runs.spentMinutes(T0 + 7 * MINUTE)).toBe(2);
    expect(runs.spentMinutes(T0 + 8 * MINUTE)).toBe(0);
    // C кончился, D стартовал в T0+9 и длился час при пределе в минуту: считается не больше предела.
    fakes[2]!.end(done());
    await settled();
    clock.at = T0 + 59 * MINUTE;
    fakes[3]!.end(done());
    await settled();
    expect(runs.spentMinutes(T0 + 9 * MINUTE)).toBe(1);
  });

  it('отмена в очереди сразу даёт interrupted; исполнитель для неё не зовётся', () => {
    const { runs, execute, fakes } = setup();
    runs.submit(input());
    const waiting = runs.submit(input());
    expect(runs.cancel(waiting.id)).toBe(true);
    expect(runs.get(waiting.id)).toMatchObject({ state: 'interrupted', reason: 'cancelled', startedAt: null });
    expect(runs.cancel(waiting.id)).toBe(false);
    fakes[0]!.end(done());
    return settled().then(() => expect(execute).toHaveBeenCalledTimes(1));
  });

  it('отмена идущего идёт через RunHandle.cancel; запись закрывается итогом исполнителя', async () => {
    const { runs, fakes } = setup();
    const run = runs.submit(input());
    expect(runs.cancel(run.id)).toBe(true);
    expect(fakes[0]!.cancelled).toBe(true);
    await settled();
    expect(runs.get(run.id)).toMatchObject({ state: 'interrupted', reason: 'cancelled' });
    expect(runs.cancel(run.id)).toBe(false);
    expect(runs.cancel('run-unknown')).toBe(false);
  });

  it('если запись finish уже сделана, отмена не затирает её исходом interrupted', async () => {
    const { runs, fakes } = setup();
    const run = runs.submit(input());
    // Исполнитель и после отмены вернул исход из записи `finish`.
    fakes[0]!.end(done('finished before the cancel'));
    runs.cancel(run.id);
    await settled();
    expect(runs.get(run.id)).toMatchObject({ state: 'done', summary: 'finished before the cancel' });
  });

  it('слушатель, отменивший запуск в момент running, до исполнителя не доводит его', () => {
    const { runs, execute } = setup();
    runs.onChanged((run) => {
      if (run.state === 'running') runs.cancel(run.id);
    });
    const run = runs.submit(input());
    expect(execute).not.toHaveBeenCalled();
    expect(runs.get(run.id)).toMatchObject({ state: 'interrupted', reason: 'cancelled' });
  });

  it('обрезка: до AGENT_RUNS_KEEP завершённых на расписание и отдельно для ручных; ждущие и идущие целы', async () => {
    const { runs, fakes, db, clock } = setup();
    const running = runs.submit(input());
    const waiting = runs.submit(input());
    const manual: string[] = [];
    for (let i = 0; i < AGENT_RUNS_KEEP + 3; i += 1) manual.push(runs.skip(input({ task: `m${i}` }), 'previous-run-alive').id);
    const scheduled: string[] = [];
    for (let i = 0; i < 3; i += 1) scheduled.push(runs.skip(input({ scheduleId: 's1', expectedHash: 'h', trigger: 'schedule' }), 'previous-run-alive').id);
    const count = (where: string): number => Number((db.prepare(`SELECT COUNT(*) AS n FROM agent_runs WHERE ${where}`).get() as { n: number }).n);
    expect(count(`schedule_id IS NULL AND state = 'skipped'`)).toBe(AGENT_RUNS_KEEP);
    expect(count(`schedule_id = 's1'`)).toBe(3);
    expect(runs.get(manual[0]!)).toBeNull(); // самые старые ушли
    expect(runs.get(manual.at(-1)!)).not.toBeNull();
    expect(runs.get(running.id)?.state).toBe('running');
    expect(runs.get(waiting.id)?.state).toBe('queued');
    // Конец запуска тоже обрезает: к 50 пропускам добавился завершённый, самый свежий по концу, хотя создан первым.
    clock.at = T0 + MINUTE;
    fakes[0]!.end(done());
    await settled();
    expect(count(`schedule_id IS NULL AND state NOT IN ('queued', 'running')`)).toBe(AGENT_RUNS_KEEP);
    expect(runs.get(running.id)?.state).toBe('done');
  });

  /** `count` завершённых запусков группы: i-й начат в T0 + 10·i минут и длится 5; возвращает их id. */
  async function finishedRuns(ctx: ReturnType<typeof setup>, count: number, schedule: boolean): Promise<string[]> {
    const ids: string[] = [];
    for (let i = 0; i < count; i += 1) {
      ctx.clock.at = T0 + i * 10 * MINUTE;
      const run = ctx.runs.submit(schedule ? input({ scheduleId: 's1', expectedHash: 'h', trigger: 'schedule', maxMinutes: 10 }) : input());
      ids.push(run.id);
      ctx.clock.at += 5 * MINUTE;
      ctx.fakes.at(-1)!.end(done());
      await settled();
    }
    return ids;
  }
  const countRows = (db: DatabaseSync, where: string): number => Number((db.prepare(`SELECT COUNT(*) AS n FROM agent_runs WHERE ${where}`).get() as { n: number }).n);

  it('обрезка не трогает запуски из окна суточного предела: ни по числу запусков, ни под потоком пропусков', async () => {
    expect(RUN_SPENT_WINDOW_MS).toBe(24 * 60 * MINUTE);
    const ctx = setup();
    const { runs, db, clock } = ctx;
    // 60 запусков расписания за 10 часов: больше AGENT_RUNS_KEEP, но все в окне.
    const started = await finishedRuns(ctx, 60, true);
    clock.at = T0 + 600 * MINUTE;
    expect(countRows(db, `schedule_id = 's1' AND state = 'done'`)).toBe(60);
    expect(runs.spentMinutes(clock.at - RUN_SPENT_WINDOW_MS)).toBe(60 * 5);
    // 60 пропусков того же расписания: пропуски режутся по счёту (остаётся AGENT_RUNS_KEEP), 60 начатых целы, расход не изменился.
    for (let i = 0; i < 60; i += 1) runs.skip(input({ scheduleId: 's1', expectedHash: 'h', trigger: 'schedule' }), 'previous-run-alive');
    expect(countRows(db, `schedule_id = 's1' AND state = 'done'`)).toBe(60);
    expect(countRows(db, `schedule_id = 's1' AND state = 'skipped'`)).toBe(AGENT_RUNS_KEEP);
    expect(runs.spentMinutes(clock.at - RUN_SPENT_WINDOW_MS)).toBe(60 * 5);
    // Часы ушли за окно: запуск кончается через 5 минут, так что cutoff при обрезке = T0 + 310 мин, начатые раньше (i = 0…30) вышли из окна. Конец ещё одного запуска обрезает.
    clock.at = T0 + RUN_SPENT_WINDOW_MS + 305 * MINUTE;
    const last = runs.submit(input({ scheduleId: 's1', expectedHash: 'h', trigger: 'schedule' }));
    clock.at += 5 * MINUTE;
    ctx.fakes.at(-1)!.end(done());
    await settled();
    // Позиции по концу: новый запуск, 50 пропусков, 60 начатых. Сверх счёта: самый старый пропуск и все начатые;
    // из начатых удаляются только вышедшие из окна (i = 0…30), остальные 29 остаются, хотя тоже сверх счёта.
    expect(countRows(db, `schedule_id = 's1' AND state = 'skipped'`)).toBe(AGENT_RUNS_KEEP - 1);
    expect(countRows(db, `schedule_id = 's1' AND state = 'done'`)).toBe(29 + 1);
    for (const id of started.slice(0, 31)) expect(runs.get(id)).toBeNull();
    for (const id of started.slice(31)) expect(runs.get(id)?.state).toBe('done');
    expect(runs.get(last.id)?.state).toBe('done');
    expect(runs.spentMinutes(clock.at - RUN_SPENT_WINDOW_MS)).toBe(29 * 5 + 5);
  });

  it('то же для ручной группы: из окна не удаляется ничего, вышедшие из окна и сверх счёта уходят', async () => {
    const ctx = setup();
    const { runs, db, clock } = ctx;
    const started = await finishedRuns(ctx, 55, false);
    expect(countRows(db, `schedule_id IS NULL AND state = 'done'`)).toBe(55);
    clock.at = T0 + 600 * MINUTE;
    expect(runs.spentMinutes(clock.at - RUN_SPENT_WINDOW_MS)).toBe(55 * 5);
    // cutoff = T0 + 205 мин: вышли из окна i = 0…20. Новый запуск занимает верхнюю позицию, сверх счёта остаются i = 5…0.
    clock.at = T0 + RUN_SPENT_WINDOW_MS + 205 * MINUTE;
    runs.submit(input());
    clock.at += 5 * MINUTE;
    ctx.fakes.at(-1)!.end(done());
    await settled();
    expect(countRows(db, `schedule_id IS NULL AND state = 'done'`)).toBe(AGENT_RUNS_KEEP);
    for (const id of started.slice(0, 6)) expect(runs.get(id)).toBeNull();
    for (const id of started.slice(6)) expect(runs.get(id)?.state).toBe('done');
  });

  it('list: новые первыми, фильтр по расписанию, предел; get неизвестной записи — null', () => {
    const { runs } = setup();
    const a = runs.skip(input({ scheduleId: 's1', expectedHash: 'h', trigger: 'schedule' }), 'x');
    const b = runs.skip(input(), 'x');
    const c = runs.skip(input({ scheduleId: 's1', expectedHash: 'h', trigger: 'schedule' }), 'x');
    expect(runs.list({}).map((run) => run.id)).toEqual([c.id, b.id, a.id]);
    expect(runs.list({ scheduleId: 's1' }).map((run) => run.id)).toEqual([c.id, a.id]);
    expect(runs.list({ limit: 1 }).map((run) => run.id)).toEqual([c.id]);
    expect(runs.list({ scheduleId: 'none' })).toEqual([]);
    expect(runs.get('run-unknown')).toBeNull();
  });

  it('слушатель, бросивший исключение, очередь не ломает; отписка работает', async () => {
    const { runs, fakes, log } = setup();
    runs.onChanged(() => {
      throw new Error('listener broke');
    });
    const heard: RunState[] = [];
    const off = runs.onChanged((run) => heard.push(run.state));
    const run = runs.submit(input());
    fakes[0]!.end(done());
    await settled();
    expect(runs.get(run.id)?.state).toBe('done');
    expect(heard).toEqual(['queued', 'running', 'done']);
    expect(log).toHaveBeenCalledWith(expect.stringContaining('listener failed: listener broke'));
    off();
    runs.skip(input(), 'x');
    expect(heard).toHaveLength(3);
  });

  it('stop отменяет идущий запуск и не меняет запись; после stop очередь не стартует', async () => {
    const { runs, fakes, execute, db } = setup();
    const heard: RunState[] = [];
    const run = runs.submit(input());
    const waiting = runs.submit(input());
    runs.onChanged((item) => heard.push(item.state));
    runs.stop();
    expect(fakes[0]!.cancelled).toBe(true);
    await settled();
    expect(rowOf(db, run.id)?.state).toBe('running');
    expect(rowOf(db, waiting.id)?.state).toBe('queued');
    expect(heard).toEqual([]);
    expect(execute).toHaveBeenCalledTimes(1);
    // Её поправит recover следующего хоста.
    const next = setup({}, db);
    await next.runs.recover();
    expect(next.runs.get(run.id)).toMatchObject({ state: 'interrupted', reason: 'host-restart' });
    expect(next.runs.get(waiting.id)).toMatchObject({ state: 'interrupted', reason: 'host-restart' });
    expect(next.execute).not.toHaveBeenCalled();
  });

  it.each([['итог'], ['отказ']])('%s исполнителя после stop ничего не пишет и не запускает следующий; запись поправит recover', async (kind) => {
    // Исполнитель, который на отмену не отвечает: его обещание кончается позже, уже после stop().
    let settle: { resolve(result: RunResult): void; reject(error: Error): void } = { resolve: () => {}, reject: () => {} };
    const execute = vi.fn(
      (): RunHandle => ({
        cancel: () => {},
        done: new Promise<RunResult>((resolve, reject) => {
          settle = { resolve, reject };
        }),
      }),
    );
    const { runs, db } = setup({ execute });
    const run = runs.submit(input());
    const waiting = runs.submit(input());
    const heard: RunState[] = [];
    runs.onChanged((item) => heard.push(item.state));
    runs.stop();
    if (kind === 'итог') settle.resolve(done('too late'));
    else settle.reject(new Error('too late'));
    await settled();
    expect(rowOf(db, run.id)).toMatchObject({ state: 'running', summary: '', ended_at: null });
    expect(rowOf(db, waiting.id)?.state).toBe('queued');
    expect(heard).toEqual([]);
    expect(execute).toHaveBeenCalledTimes(1);
    const next = setup({}, db);
    await next.runs.recover();
    expect(next.runs.get(run.id)).toMatchObject({ state: 'interrupted', reason: 'host-restart' });
    expect(next.runs.get(waiting.id)).toMatchObject({ state: 'interrupted', reason: 'host-restart' });
    expect(next.execute).not.toHaveBeenCalled();
  });
});

describe('конец запуска, который не удалось записать', () => {
  /** База отказывает `times` раз (по умолчанию один) — на записи конечного состояния (`settle`). */
  function refuseOneEndWrite(db: DatabaseSync, times = 1): void {
    const prepare = db.prepare.bind(db);
    let refuse = times;
    Object.assign(db, {
      prepare: (sql: string) => {
        if (refuse > 0 && sql.startsWith('UPDATE agent_runs SET state = ?')) {
          refuse -= 1;
          throw new Error('database is locked');
        }
        return prepare(sql);
      },
    });
  }
  /** Запуск расписания закончился, запись конца отвергнута: запись `running`, следующий запуск уже идёт. */
  async function failedEnd(refusals = 1) {
    const db = openMemoryDb();
    const ctx = setup({}, db);
    const first = ctx.runs.submit(input({ scheduleId: 's1', expectedHash: 'h', trigger: 'schedule' }));
    const second = ctx.runs.submit(input({ task: 'next' }));
    const heard: RunState[] = [];
    ctx.runs.onChanged((run) => {
      if (run.id === first.id) heard.push(run.state);
    });
    refuseOneEndWrite(db, refusals);
    ctx.fakes[0]!.end(done('real outcome'));
    await settled();
    return { ...ctx, first, second, heard };
  }

  it('запись конца отвергнута: запись остаётся running, расписание живо, а следующий запуск всё равно стартует', async () => {
    // Два отказа: второй приходится на повтор внутри `alive` — пока база отказывает, расписание живо.
    const { runs, db, execute, fakes, first, second, heard, log } = await failedEnd(2);
    expect(rowOf(db, first.id)).toMatchObject({ state: 'running', ended_at: null });
    expect(runs.alive('s1')).toBe(true);
    expect(execute).toHaveBeenCalledTimes(2);
    expect(fakes[1]!.request.runId).toBe(second.id);
    expect(runs.get(second.id)?.state).toBe('running');
    expect(heard).toEqual([]);
    expect(log).toHaveBeenCalledWith(expect.stringContaining(`could not record the end of ${first.id}: database is locked`));
    // База ожила: следующий вопрос «жив ли» пишет конец, расписание свободно, окно слышит итог один раз.
    expect(runs.alive('s1')).toBe(false);
    expect(runs.get(first.id)).toMatchObject({ state: 'done', summary: 'real outcome' });
    expect(heard).toEqual(['done']);
  });

  it.each([['submit'], ['skip']])('следующий %s пишет сохранённый конец: настоящий итог в записи, слушатель слышит его один раз', async (kind) => {
    const { runs, first, heard } = await failedEnd();
    if (kind === 'submit') runs.submit(input({ task: 'third' }));
    else runs.skip(input({ scheduleId: 's1', expectedHash: 'h', trigger: 'schedule' }), 'previous-run-alive');
    expect(runs.get(first.id)).toMatchObject({ state: 'done', summary: 'real outcome', agentHash: 'h' });
    expect(runs.get(first.id)?.endedAt).not.toBeNull();
    expect(runs.alive('s1')).toBe(false);
    expect(heard).toEqual(['done']);
    // Записанный конец больше не хранится: ещё один случай ничего не повторяет.
    runs.skip(input(), 'x');
    expect(heard).toEqual(['done']);
  });

  it('исполнитель бросил при старте, запись конца отвергнута: submit не бросает, запись running, следующий submit пишет failed/start, слушатель слышит один раз', () => {
    const base = setup();
    let calls = 0;
    const execute = vi.fn((request: RunRequest, started: (pid: number | null) => void): RunHandle => {
      calls += 1;
      if (calls === 1) throw new Error('no binary');
      return base.execute(request, started);
    });
    const db = openMemoryDb();
    const { runs, log } = setup({ execute }, db);
    const heard: Array<[string, RunState]> = [];
    runs.onChanged((run) => heard.push([run.id, run.state]));
    refuseOneEndWrite(db);
    // Исключение из записи конца наружу не выходит: submit возвращает запись.
    const id = runs.submit(input()).id;
    expect(rowOf(db, id)).toMatchObject({ state: 'running', ended_at: null });
    expect(log).toHaveBeenCalledWith(expect.stringContaining(`could not record the end of ${id}: database is locked`));
    expect(heard.filter(([who]) => who === id).map(([, state]) => state)).toEqual(['queued', 'running']);
    runs.submit(input({ task: 'next' }));
    expect(runs.get(id)).toMatchObject({ state: 'failed', reason: 'start' });
    expect(runs.get(id)?.summary).toContain('no binary');
    expect(heard.filter(([who]) => who === id).map(([, state]) => state)).toEqual(['queued', 'running', 'failed']);
    expect(execute).toHaveBeenCalledTimes(2);
  });

  it('отмена слушателем в момент running, запись конца отвергнута: submit не бросает, после повтора interrupted/cancelled', () => {
    const db = openMemoryDb();
    const { runs, execute } = setup({}, db);
    let target: string | null = null;
    const heard: RunState[] = [];
    runs.onChanged((run) => {
      if (run.state === 'running' && target === null) {
        target = run.id;
        runs.cancel(run.id);
      }
      if (run.id === target) heard.push(run.state);
    });
    refuseOneEndWrite(db);
    // Исключение из записи конца наружу не выходит: submit возвращает запись.
    const id = runs.submit(input()).id;
    expect(execute).not.toHaveBeenCalled();
    expect(rowOf(db, id)?.state).toBe('running');
    expect(heard).toEqual(['running']);
    runs.skip(input(), 'x');
    expect(runs.get(id)).toMatchObject({ state: 'interrupted', reason: 'cancelled' });
    expect(heard).toEqual(['running', 'interrupted']);
  });

  it('ручной запуск с отвергнутым концом: aliveManual сам пишет конец, агент свободен, слушатель слышит итог один раз', async () => {
    const db = openMemoryDb();
    const { runs, fakes } = setup({}, db);
    const run = runs.submit(input());
    const heard: RunState[] = [];
    runs.onChanged((changed) => {
      if (changed.id === run.id) heard.push(changed.state);
    });
    refuseOneEndWrite(db);
    fakes[0]!.end(done('real outcome'));
    await settled();
    expect(rowOf(db, run.id)?.state).toBe('running');
    expect(heard).toEqual([]);
    // Запись `running` без запуска не держит агента: ответ приходит после повторной записи конца.
    expect(runs.aliveManual('daily')).toBe(false);
    expect(runs.get(run.id)).toMatchObject({ state: 'done', summary: 'real outcome' });
    expect(heard).toEqual(['done']);
    expect(runs.aliveManual('daily')).toBe(false);
    expect(heard).toEqual(['done']);
  });

  it('запуск расписания с отвергнутым концом: alive сам пишет конец, расписание свободно, слушатель слышит итог один раз', async () => {
    const db = openMemoryDb();
    const { runs, fakes } = setup({}, db);
    const run = runs.submit(input({ scheduleId: 's1', expectedHash: 'h', trigger: 'schedule' }));
    const heard: RunState[] = [];
    runs.onChanged((changed) => {
      if (changed.id === run.id) heard.push(changed.state);
    });
    refuseOneEndWrite(db);
    fakes[0]!.end(done('real outcome'));
    await settled();
    expect(rowOf(db, run.id)?.state).toBe('running');
    expect(runs.alive('s1')).toBe(false);
    expect(runs.get(run.id)).toMatchObject({ state: 'done', summary: 'real outcome' });
    expect(heard).toEqual(['done']);
    expect(runs.alive('s1')).toBe(false);
    expect(heard).toEqual(['done']);
  });

  it('запись дошла до базы, а чтение после неё бросило: следующий вопрос «жив ли» всё равно отдаёт окну итог, ровно один раз', async () => {
    const db = openMemoryDb();
    const { runs, fakes, log } = setup({}, db);
    const run = runs.submit(input());
    const heard: RunState[] = [];
    runs.onChanged((changed) => {
      if (changed.id === run.id) heard.push(changed.state);
    });
    // Конечная запись проходит, а `get` сразу за ней (в `settle`) бросает один раз.
    const prepare = db.prepare.bind(db);
    let written = false;
    let thrown = false;
    Object.assign(db, {
      prepare: (sql: string) => {
        if (written && !thrown && sql === 'SELECT * FROM agent_runs WHERE id = ?') {
          thrown = true;
          throw new Error('database is locked');
        }
        if (sql.startsWith('UPDATE agent_runs SET state = ?')) written = true;
        return prepare(sql);
      },
    });
    fakes[0]!.end(done('real outcome'));
    await settled();
    expect(thrown).toBe(true);
    expect(log).toHaveBeenCalledWith(expect.stringContaining(`could not record the end of ${run.id}: database is locked`));
    expect(rowOf(db, run.id)).toMatchObject({ state: 'done', summary: 'real outcome' });
    expect(heard).toEqual([]);
    expect(runs.aliveManual('daily')).toBe(false);
    expect(heard).toEqual(['done']);
    expect(runs.aliveManual('daily')).toBe(false);
    runs.skip(input(), 'x');
    expect(heard).toEqual(['done']);
  });

  it('stop бросает сохранённые концы: запись остаётся running до recover следующего хоста', async () => {
    const { runs, db, first } = await failedEnd();
    runs.stop();
    runs.skip(input(), 'x');
    expect(rowOf(db, first.id)?.state).toBe('running');
    const next = setup({}, db);
    await next.runs.recover();
    expect(next.runs.get(first.id)).toMatchObject({ state: 'interrupted', reason: 'host-restart' });
  });
});

describe('восстановление после перезапуска хоста', () => {
  it('queued и running становятся interrupted с host-restart; ничего не запускается; завершённые не тронуты', async () => {
    const db = openMemoryDb();
    seed(db, { id: 'run-old-q', state: 'queued', minute: 1 });
    seed(db, { id: 'run-old-r', state: 'running', minute: 0 });
    seed(db, { id: 'run-old-d', state: 'done', minute: 2 });
    const commandOf = vi.fn(async () => null);
    const { runs, execute } = setup({ commandOf }, db);
    const heard: Array<[string, RunState]> = [];
    runs.onChanged((run) => heard.push([run.id, run.state]));
    await runs.recover();
    expect(runs.get('run-old-r')).toMatchObject({ state: 'interrupted', reason: 'host-restart', summary: 'The host restarted while this run was going.' });
    expect(runs.get('run-old-q')).toMatchObject({ state: 'interrupted', reason: 'host-restart', summary: 'The host restarted before this run started.' });
    expect(runs.get('run-old-d')).toMatchObject({ state: 'done', reason: null });
    expect(runs.get('run-old-r')?.endedAt).toBe(new Date(T0).toISOString());
    expect(heard).toEqual([['run-old-r', 'interrupted'], ['run-old-q', 'interrupted']]);
    expect(execute).not.toHaveBeenCalled();
    expect(commandOf).not.toHaveBeenCalled(); // у записей нет pid
    await runs.recover();
    expect(execute).not.toHaveBeenCalled();
  });

  it('живой процесс, чья строка команды называет папку запуска записи, получает сигнал', async () => {
    const db = openMemoryDb();
    seed(db, { id: 'run-old-r', state: 'running', pid: 4242 });
    const commandOf = vi.fn(async () => `claude -p --mcp-config ${dirOf('run-old-r')}/mcp.json --max-turns 100 Task: go`);
    const kill = vi.fn();
    const { runs } = setup({ commandOf, kill }, db);
    await runs.recover();
    expect(commandOf).toHaveBeenCalledWith(4242);
    expect(kill).toHaveBeenCalledTimes(1);
    expect(kill).toHaveBeenCalledWith(4242);
    expect(runs.get('run-old-r')).toMatchObject({ state: 'interrupted', reason: 'host-restart' });
  });

  it('pid занят чужим процессом: сигнала нет, запись всё равно interrupted', async () => {
    const db = openMemoryDb();
    seed(db, { id: 'run-old-r', state: 'running', pid: 4242 });
    const kill = vi.fn();
    const log = vi.fn();
    const { runs } = setup({ commandOf: async () => '/usr/bin/vim notes.txt', kill, log }, db);
    await runs.recover();
    expect(kill).not.toHaveBeenCalled();
    expect(runs.get('run-old-r')).toMatchObject({ state: 'interrupted', reason: 'host-restart' });
    expect(log).toHaveBeenCalledWith(expect.stringContaining('left alone'));
  });

  it('чужие пути, похожие на папку запуска, не совпадают: другой id, другой дом, чужой префикс', async () => {
    const db = openMemoryDb();
    seed(db, { id: 'run-ab', state: 'running', pid: 11 });
    seed(db, { id: 'run-cd', state: 'running', pid: 12, minute: 1 });
    seed(db, { id: 'run-ef', state: 'running', pid: 13, minute: 2 });
    const lines: Record<number, string> = {
      11: `claude --mcp-config ${dirOf('run-abc')}/mcp.json`, // id записи — начало чужого id
      12: `claude --mcp-config /elsewhere${dirOf('run-cd')}/mcp.json`, // тот же хвост пути под другим домом
      13: `claude --mcp-config ${dirOf('run-ef')}-copy/mcp.json`, // продолжение id
    };
    const kill = vi.fn();
    const { runs } = setup({ commandOf: async (pid) => lines[pid] ?? null, kill }, db);
    await runs.recover();
    expect(kill).not.toHaveBeenCalled();
    for (const id of ['run-ab', 'run-cd', 'run-ef']) expect(runs.get(id)?.state).toBe('interrupted');
  });

  it('путь папки запуска в конце строки длиной больше 30 КиБ находится', async () => {
    const db = openMemoryDb();
    seed(db, { id: 'run-old-r', state: 'running', pid: 4242 });
    const long = `claude -p ${'a'.repeat(31 * 1024)} --mcp-config ${dirOf('run-old-r')}`;
    expect(long.length).toBeGreaterThan(30 * 1024);
    const kill = vi.fn();
    const { runs } = setup({ commandOf: async () => long, kill }, db);
    await runs.recover();
    expect(kill).toHaveBeenCalledWith(4242);
  });

  it('pid без процесса — не ошибка; ошибка чтения строки и ошибка сигнала тоже не мешают закрыть запись', async () => {
    const db = openMemoryDb();
    seed(db, { id: 'run-gone', state: 'running', pid: 100 });
    seed(db, { id: 'run-ps-broke', state: 'running', pid: 101, minute: 1 });
    seed(db, { id: 'run-kill-broke', state: 'running', pid: 102, minute: 2 });
    seed(db, { id: 'run-esrch', state: 'running', pid: 103, minute: 3 });
    const kill = vi.fn((pid: number) => {
      throw Object.assign(new Error('kill failed'), { code: pid === 102 ? 'EPERM' : 'ESRCH' });
    });
    const log = vi.fn();
    const commandOf = vi.fn(async (pid: number) => {
      if (pid === 100) return null;
      if (pid === 101) throw new Error('ps failed');
      return `claude ${dirOf(pid === 102 ? 'run-kill-broke' : 'run-esrch')}/mcp.json`;
    });
    const { runs } = setup({ commandOf, kill, log }, db);
    await expect(runs.recover()).resolves.toBeUndefined();
    for (const id of ['run-gone', 'run-ps-broke', 'run-kill-broke', 'run-esrch']) expect(runs.get(id)).toMatchObject({ state: 'interrupted', reason: 'host-restart' });
    expect(kill).toHaveBeenCalledTimes(2);
    expect(log).not.toHaveBeenCalledWith(expect.stringContaining('could not signal process 103'));
    expect(log).toHaveBeenCalledWith(expect.stringContaining('could not read the command of process 101'));
    expect(log).toHaveBeenCalledWith(expect.stringContaining('could not signal process 102'));
  });

  it('pid 0, 1, отрицательный и дробный не сигналятся и даже не читаются', async () => {
    const db = openMemoryDb();
    seed(db, { id: 'run-p0', state: 'running', pid: 0 });
    seed(db, { id: 'run-p1', state: 'running', pid: 1, minute: 1 });
    seed(db, { id: 'run-pn', state: 'running', pid: -7, minute: 2 });
    seed(db, { id: 'run-pf', state: 'running', pid: 5.5, minute: 3 });
    const commandOf = vi.fn(async () => `claude ${HOME}`);
    const kill = vi.fn();
    const { runs } = setup({ commandOf, kill }, db);
    await runs.recover();
    expect(commandOf).not.toHaveBeenCalled();
    expect(kill).not.toHaveBeenCalled();
    for (const id of ['run-p0', 'run-p1', 'run-pn', 'run-pf']) expect(runs.get(id)?.state).toBe('interrupted');
  });

  it('запуск, поставленный во время recover, ждёт его конца и не закрывается как сирота', async () => {
    const db = openMemoryDb();
    seed(db, { id: 'run-old-r', state: 'running', pid: 4242 });
    let release: (command: string | null) => void = () => {};
    const commandOf = vi.fn(() => new Promise<string | null>((resolve) => (release = resolve)));
    const kill = vi.fn();
    const { runs, execute, fakes } = setup({ commandOf, kill }, db);
    const recovering = runs.recover();
    const fresh = runs.submit(input());
    expect(execute).not.toHaveBeenCalled();
    expect(runs.get(fresh.id)?.state).toBe('queued');
    release(`claude ${dirOf('run-old-r')}/mcp.json`);
    await recovering;
    expect(kill).toHaveBeenCalledWith(4242);
    expect(runs.get('run-old-r')).toMatchObject({ state: 'interrupted', reason: 'host-restart' });
    expect(execute).toHaveBeenCalledTimes(1);
    expect(fakes[0]!.request.runId).toBe(fresh.id);
    expect(runs.get(fresh.id)?.state).toBe('running');
  });

  it('recover не закрывает запуски, созданные этим же хостом до него', async () => {
    const db = openMemoryDb();
    seed(db, { id: 'run-old-r', state: 'running' });
    const { runs, execute } = setup({}, db);
    const mine = runs.submit(input());
    const next = runs.submit(input());
    await runs.recover();
    expect(runs.get('run-old-r')?.state).toBe('interrupted');
    expect(runs.get(mine.id)?.state).toBe('running');
    expect(runs.get(next.id)?.state).toBe('queued');
    expect(execute).toHaveBeenCalledTimes(1);
  });

  it('после recover очередь работает как обычно', async () => {
    const db = openMemoryDb();
    seed(db, { id: 'run-old-q', state: 'queued' });
    const { runs, fakes } = setup({}, db);
    await runs.recover();
    const run = runs.submit(input());
    expect(fakes).toHaveLength(1);
    fakes[0]!.end(done());
    await settled();
    expect(runs.get(run.id)?.state).toBe('done');
    expect(runs.get('run-old-q')?.state).toBe('interrupted');
  });
});

describe('папки запусков после падения хоста', () => {
  const homes: string[] = [];
  afterEach(async () => {
    for (const home of homes.splice(0)) await rm(home, { recursive: true, force: true });
  });
  const newHome = async (): Promise<string> => {
    const home = await mkdtemp(path.join(tmpdir(), 'parley-runs-'));
    homes.push(home);
    return home;
  };
  const runDir = async (home: string, id: string): Promise<string> => {
    const dir = path.join(home, 'agents', 'runs', id);
    await mkdir(dir, { recursive: true });
    await writeFile(path.join(dir, 'mcp.json'), '{"token":"secret"}');
    return dir;
  };

  it('папка записи running и папка записи, которой уже нет, стираются; папка запуска этого хоста остаётся', async () => {
    const home = await newHome();
    const db = openMemoryDb();
    seed(db, { id: 'run-old-r', state: 'running' });
    const orphan = await runDir(home, 'run-old-r');
    const unknown = await runDir(home, 'run-no-row');
    const { runs } = setup({ home }, db);
    const mine = runs.submit(input());
    const mineDir = await runDir(home, mine.id);
    await runs.recover();
    expect(existsSync(orphan)).toBe(false);
    expect(existsSync(unknown)).toBe(false);
    expect(existsSync(path.join(mineDir, 'mcp.json'))).toBe(true);
    expect(runs.get(mine.id)?.state).toBe('running');
  });

  it('ссылка внутри agents/runs удаляется сама; папка и файл, на которые она указывает, целы', async () => {
    const home = await newHome();
    const outside = await mkdtemp(path.join(tmpdir(), 'parley-outside-'));
    homes.push(outside);
    await writeFile(path.join(outside, 'keep.txt'), 'keep');
    await runDir(home, 'run-real');
    const link = path.join(home, 'agents', 'runs', 'run-link');
    await symlink(outside, link);
    const { runs } = setup({ home });
    await runs.recover();
    expect(existsSync(link)).toBe(false);
    expect(existsSync(path.join(home, 'agents', 'runs', 'run-real'))).toBe(false);
    expect(await readFile(path.join(outside, 'keep.txt'), 'utf8')).toBe('keep');
  });

  it('за ссылкой в agents/runs уборщик не идёт: токен и профиль в её цели целы, процессы чужого запуска не ищут', async () => {
    const home = await newHome();
    const outside = await mkdtemp(path.join(tmpdir(), 'parley-outside-'));
    homes.push(outside);
    // Так выглядит папка попытки общей песочницы: уборщик удалил бы токен и добил процессы по метке этого пути.
    await writeFile(path.join(outside, 'own-token'), 'token');
    await writeFile(path.join(outside, 'own-sandbox.sb'), '(version 1)');
    await mkdir(path.join(home, 'agents', 'runs'), { recursive: true });
    const link = path.join(home, 'agents', 'runs', 'run-link');
    await symlink(outside, link);
    const { runs, log } = setup({ home });
    await runs.recover();
    expect(existsSync(link)).toBe(false);
    expect(await readFile(path.join(outside, 'own-token'), 'utf8')).toBe('token');
    expect(log).not.toHaveBeenCalled();
  });

  it('agents/runs нет совсем — recover проходит без ошибки и без записи в журнал', async () => {
    const home = await newHome();
    const { runs, log } = setup({ home });
    await expect(runs.recover()).resolves.toBeUndefined();
    expect(log).not.toHaveBeenCalled();
  });
});

describe('чтение процесса', () => {
  it('commandNamesDir: путь целым словом', () => {
    const dir = dirOf('run-1');
    expect(commandNamesDir(`x --cfg=${dir}/mcp.json`, dir)).toBe(true);
    expect(commandNamesDir(`x ${dir}`, dir)).toBe(true);
    expect(commandNamesDir(dir, dir)).toBe(true);
    expect(commandNamesDir(`x ${dir}2/mcp.json`, dir)).toBe(false);
    expect(commandNamesDir(`x /y${dir}/mcp.json`, dir)).toBe(false);
    expect(commandNamesDir(`x ${dir}2 ${dir}/mcp.json`, dir)).toBe(true);
    expect(commandNamesDir('x', dir)).toBe(false);
  });

  it('psCommandOf: длинная строка команды не обрезается, а исчезнувший процесс даёт null', async () => {
    const marker = `${'z'.repeat(40_000)}-end`;
    const child = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 20000)', marker], { stdio: 'ignore' });
    try {
      const pid = child.pid as number;
      await vi.waitFor(async () => {
        const command = await psCommandOf(pid);
        expect(command?.endsWith(marker)).toBe(true);
      });
    } finally {
      child.kill();
      // Тест не оставляет процесса: ждём настоящего выхода (если он уже случился, события не будет).
      if (child.exitCode === null && child.signalCode === null) await new Promise((resolve) => child.once('exit', resolve));
    }
    const gone = spawn(process.execPath, ['-e', ''], { stdio: 'ignore' });
    await new Promise((resolve) => gone.once('exit', resolve));
    expect(await psCommandOf(gone.pid as number)).toBeNull();
  });
});
