/**
 * Очередь автономных запусков агентов Parley (план агентов, задача 3.3). Одна строка `agent_runs` на запуск; за раз идёт
 * `AGENT_RUNS_CONCURRENT` запусков, остальные ждут в порядке создания. Образец — `assistant/jobs.ts`: очередь на SQLite,
 * `recover`, `stop`, события изменения. Каждая смена состояния сначала пишется в базу, потом слышится слушателям; слушатель,
 * который бросил, очередь не ломает.
 *
 * Состояния и где они пишутся:
 * - `queued` — `submit`;
 * - `skipped` — `skip` (запуска не было);
 * - `running` — `start`, перед вызовом `execute`; pid процесса дописывает колбэк `started`;
 * - `done` / `nothing` / `needs_human` / `failed` / `interrupted` — `finish` по итогу исполнителя; `interrupted` с причиной
 *   `cancelled` — ещё `cancel` ждущей записи и отмена идущей до старта исполнителя; `failed` с причиной `start` или `other` —
 *   исполнитель бросил или его обещание отвергнуто;
 * - `interrupted` с причиной `host-restart` — `recover`; он же стирает папки `agents/runs/*`, оставшиеся от упавшего хоста.
 * Ни один путь живого хоста не оставляет запись в `queued` или `running`. Исключение одно: `stop()` не пишет ничего, запись
 * поправит `recover` следующего хоста. Конец, который не удалось записать (база занята), хранится в памяти и пишется заново в
 * начале каждого `pump`, `skip`, `alive` и `aliveManual` (ручной запуск до `submit` не доходит, пока `aliveManual` говорит «жив»);
 * `stop()` такие концы бросает. Запуск сам не повторяется никогда.
 */

import { execFile } from 'node:child_process';
import { lstat, readdir, rm } from 'node:fs/promises';
import path from 'node:path';
import { promisify } from 'node:util';
import type { DatabaseSync } from 'node:sqlite';
import { createRunStepsStore, type RunUsage } from '@parley/core';
import type { RunHandle, RunRequest, RunResult } from './run-executor.js';
import type { RunRecord } from './run-tokens.js';
import { reapOwnAttempt } from '../own-sandbox/run.js';

export function createRunJournal(db: DatabaseSync, changed: (runId: string) => void, log: (line: string) => void) {
  const scrubTokens = (text: string): string => text.replace(/run_[a-f0-9]{64}/g, '[redacted]');
  const store = createRunStepsStore(db);
  const cooling = new Map<string, { dirty: boolean; timer: NodeJS.Timeout }>();
  /** Фильтры идущих запусков: вырезают их секреты из аргументов и ответов инструментов до записи. */
  const filters = new Map<string, (text: string) => string>();
  const clean = (id: string, text: string): string => scrubTokens(filters.get(id)?.(text) ?? text);

  let stopped = false;

  function notify(runId: string): void {
    if (stopped) return;
    const current = cooling.get(runId);
    if (current) {
      current.dirty = true;
      return;
    }
    const timer = setTimeout(() => {
      const dirty = cooling.get(runId)?.dirty;
      cooling.delete(runId);
      if (dirty) notify(runId);
    }, 1000);
    cooling.set(runId, { dirty: false, timer });
    changed(runId);
  }

  function write<T>(runId: string, operation: () => T): T | null {
    try {
      const result = operation();
      if (result !== null) notify(runId);
      return result;
    } catch {
      log(`Could not record a step for agent run ${runId}.`);
      return null;
    }
  }

  return {
    /** Регистрирует фильтр на время запуска; вернувшаяся функция его снимает. */
    redact(id: string, filter: (text: string) => string): () => void {
      filters.set(id, filter);
      return () => { filters.delete(id); };
    },
    beginTool: (id: string, tool: string, args?: unknown) => write(id, () => {
      // Итог finish и результат чтения могут повторить токен или вход. Чистим только копию для журнала: сначала каждую
      // строку (в JSON кавычки экранированы), затем всю запись — так вырезаются и имена полей.
      const json = JSON.stringify(args, (_key, value: unknown) => (typeof value === 'string' ? clean(id, value) : value));
      return store.beginTool(id, tool, json === undefined ? args : JSON.parse(clean(id, json)));
    }),
    endTool: (id: string, seq: number, ok: boolean, output: string) => write(id, () => store.endTool(id, seq, ok, clean(id, output))),
    addNote: (id: string, note: string) => write(id, () => store.addNote(id, note)),
    listSteps: store.listSteps,
    stop() {
      stopped = true;
      for (const { timer } of cooling.values()) clearTimeout(timer);
      cooling.clear();
    },
  };
}

export type RunJournal = ReturnType<typeof createRunJournal>;

export const AGENT_RUNS_CONCURRENT = 1;
/** Общий ключ пробных запусков, недопустимый как stem сохранённого агента. */
export const DRAFT_AGENT = '~draft';
/** Сколько последних завершённых записей хранится на расписание и отдельно для ручных запусков (запуски из окна предела — сверх счёта). */
export const AGENT_RUNS_KEEP = 50;
/**
 * Окно, за которое считается суточный предел минут. Планировщик (задача 4.3) зовёт `spentMinutes(now() - RUN_SPENT_WINDOW_MS)`,
 * а обрезка не вправе его укорачивать: запись запуска, начатого в этом окне, не удаляется, сколько бы записей ни было.
 */
export const RUN_SPENT_WINDOW_MS = 24 * 60 * 60_000;
/**
 * Наибольший предел минут одного запуска. Исполнитель принимает предел `<= 0` за свои 10 минут, а `spentMinutes` режет запуск
 * по `max_minutes` записи: предел вне `1…RUN_MINUTES_MAX` недосчитал бы суточный расход, поэтому `submit` и `skip` его отвергают.
 */
export const RUN_MINUTES_MAX = 60;
/** Потолок `list` по запросу. */
const LIST_MAX = 200;
/** Длина итога в записи. */
const SUMMARY_LIMIT = 2000;
/** Сколько вывода `ps` читается: строка команды с длинным текстом задачи бывает за десятки килобайт. */
const PS_BUFFER = 8 * 1024 * 1024;

export type RunState = 'queued' | 'running' | 'done' | 'nothing' | 'needs_human' | 'failed' | 'interrupted' | 'skipped';

export interface AgentRun {
  id: string;
  scheduleId: string | null;
  agent: string;
  /** Хеш файла агента: у расписания — сохранённый при создании, у ручного запуска пуст до конца запуска, потом хеш исполнителя. */
  agentHash: string;
  projectPath: string;
  task: string;
  provider: string;
  model: string | null;
  trigger: 'manual' | 'schedule';
  state: RunState;
  reason: string | null;
  summary: string;
  toolCalls: number;
  toolRefs: RunRecord['toolRefs'];
  usage: RunUsage | null;
  maxMinutes: number;
  createdAt: string;
  startedAt: string | null;
  endedAt: string | null;
}

export interface RunInput {
  scheduleId: string | null;
  agent: string;
  draftText?: string;
  /** Решает запуск: у ручного — всегда `null` («Run now»: хеш не сверяется), у расписания — непустой сохранённый хеш. Иначе `submit` и `skip` бросают. */
  expectedHash: string | null;
  projectPath: string;
  task: string;
  provider: string;
  model: string | null;
  trigger: 'manual' | 'schedule';
  /** Целое от 1 до `RUN_MINUTES_MAX`; иначе `submit` и `skip` бросают. */
  maxMinutes: number;
}

export interface AgentRuns {
  /** Запись `queued`, затем очередь. Бросает на неверное сочетание триггера и хеша и на предел минут вне допустимого: это ошибка вызывающего, запись не создаётся. */
  submit(input: RunInput): AgentRun;
  /** Запись `skipped` без запуска; `reason` — код причины. */
  skip(input: RunInput, reason: string, summary?: string): AgentRun;
  /** `true` — запись ждала или шла и отмена принята; идущая завершится через `RunHandle.cancel`. */
  cancel(id: string): boolean;
  /**
   * Отменяет несколько записей и разбирает очередь один раз после всех: `cancel` по одной запускал бы следующую ждущую запись между
   * отменами, и она могла бы быть той, которую тоже нужно отменить. Возвращает число принятых отмен.
   */
  cancelMany(ids: readonly string[]): number;
  get(id: string): AgentRun | null;
  /** Новые первыми; без `scheduleId` — все запуски. */
  list(filter: { scheduleId?: string; limit?: number }): AgentRun[];
  /** У расписания есть `queued` или `running`. */
  alive(scheduleId: string): boolean;
  /** У агента есть ручной `queued` или `running`. */
  aliveManual(agent: string): boolean;
  /**
   * Сумма длительностей запусков, начатых не раньше `sinceMs`, в минутах. Идущий считается до `now()`; длительность одной записи
   * не больше её `maxMinutes`; начатые раньше окна не входят целиком.
   */
  spentMinutes(sinceMs: number): number;
  /**
   * Время, которое уже обещано запускам и ещё не вошло в `spentMinutes`: у каждой записи `queued` — её `max_minutes` целиком (любой
   * триггер), у каждой `running` — `max_minutes` минус то, что `spentMinutes` считает по ней сейчас (не меньше нуля; запись, давно
   * перешагнувшая предел, даёт ноль). Завершённые и пропущенные записи не дают ничего. Планировщик прибавляет её к расходу: идущий запуск
   * тогда считается по своему пределу целиком, а не по прошедшим минутам, и перебор суточного предела не больше одного запуска.
   */
  reservedMinutes(): number;
  onChanged(listener: (run: AgentRun) => void): () => void;
  /** Старт хоста. Зовётся один раз, до первых запусков. */
  recover(): Promise<void>;
  stop(): void;
}

export interface AgentRunsDeps {
  db: DatabaseSync;
  /** Дом Parley: от него считается папка запуска `agents/runs/<id>`, по которой узнаётся процесс-сирота. */
  home: string;
  execute(request: RunRequest, started: (pid: number | null) => void): RunHandle;
  /** Строка команды процесса; `null` — процесса нет. */
  commandOf?(pid: number): Promise<string | null>;
  kill?(pid: number): void;
  now?(): number;
  log?(line: string): void;
}

interface Raw {
  id: string;
  schedule_id: string | null;
  agent: string;
  agent_hash: string;
  draft_text: string | null;
  project_path: string;
  task: string;
  provider: string;
  model: string | null;
  trigger: 'manual' | 'schedule';
  state: RunState;
  reason: string | null;
  summary: string;
  tool_calls: number;
  result_json: string | null;
  pid: number | null;
  max_minutes: number;
  created_at: string;
  started_at: string | null;
  ended_at: string | null;
}

/** Идущий запуск этого хоста; `cancelled` — отмена пришла, пока исполнитель ещё не вернул ручку. */
interface Live {
  cancelled: boolean;
  handle: RunHandle | null;
}

/** Конечное состояние записи. */
interface Final {
  state: Exclude<RunState, 'queued' | 'running'>;
  reason: string | null;
  summary: string;
  calls?: number;
  resultJson?: string | null;
  providerSessionId?: string | null;
  agentHash?: string | null;
}

const iso = (ms: number): string => new Date(ms).toISOString();
const clip = (text: string, max: number): string => (text.length > max ? `${text.slice(0, max - 1)}…` : text);
const ID_CHAR = /[A-Za-z0-9_-]/;
const PATH_CHAR = /[A-Za-z0-9_.\-/]/;

function parseDetail(json: string | null): { toolRefs: RunRecord['toolRefs']; usage: RunUsage | null } {
  if (json === null) return { toolRefs: [], usage: null };
  try {
    const parsed = JSON.parse(json) as { toolRefs?: RunRecord['toolRefs']; usage?: RunUsage | null };
    return { toolRefs: Array.isArray(parsed.toolRefs) ? parsed.toolRefs : [], usage: parsed.usage ?? null };
  } catch {
    return { toolRefs: [], usage: null };
  }
}

const fromRaw = (row: Raw): AgentRun => {
  const detail = parseDetail(row.result_json);
  return {
    id: row.id,
    scheduleId: row.schedule_id,
    agent: row.agent,
    agentHash: row.agent_hash,
    projectPath: row.project_path,
    task: row.task,
    provider: row.provider,
    model: row.model,
    trigger: row.trigger,
    state: row.state,
    reason: row.reason,
    summary: row.summary,
    toolCalls: Number(row.tool_calls),
    toolRefs: detail.toolRefs,
    usage: detail.usage,
    maxMinutes: Number(row.max_minutes),
    createdAt: row.created_at,
    startedAt: row.started_at,
    endedAt: row.ended_at,
  };
};

/**
 * Строка команды называет папку запуска ровно этой записи: путь стоит целым словом. Слева — не продолжение другого пути
 * (`/y/x/home/...` не совпадает с `/x/home/...`), справа — не продолжение id (`run-ab` не совпадает с `run-abc`).
 */
export function commandNamesDir(command: string, dir: string): boolean {
  for (let at = command.indexOf(dir); at !== -1; at = command.indexOf(dir, at + 1)) {
    const before = at === 0 ? undefined : command[at - 1];
    const after = command[at + dir.length];
    if ((before === undefined || !PATH_CHAR.test(before)) && (after === undefined || !ID_CHAR.test(after))) return true;
  }
  return false;
}

const execFileAsync = promisify(execFile);

/** `ps -ww`: без второго `w` длинная строка команды обрезается, и путь папки запуска в её конце не виден. */
export async function psCommandOf(pid: number): Promise<string | null> {
  try {
    const { stdout } = await execFileAsync('ps', ['-ww', '-o', 'command=', '-p', String(pid)], { maxBuffer: PS_BUFFER });
    const command = stdout.trim();
    return command === '' ? null : command;
  } catch {
    // Код выхода 1 — процесса нет; `ps` недоступен — доказать нечего, процесс не трогаем.
    return null;
  }
}

const signalTerm = (pid: number): void => {
  process.kill(pid, 'SIGTERM');
};

export function createAgentRuns(deps: AgentRunsDeps): AgentRuns {
  const { db } = deps;
  const now = deps.now ?? Date.now;
  const commandOf = deps.commandOf ?? psCommandOf;
  const kill = deps.kill ?? signalTerm;
  const listeners = new Set<(run: AgentRun) => void>();
  /** Идущие запуски этого хоста. */
  const live = new Map<string, Live>();
  /** Записи, созданные этим хостом и ещё не закрытые: `recover` их не трогает. */
  const own = new Set<string>();
  /** Пока `recover` читает процессы, очередь ничего не запускает: старая сирота не должна идти рядом с новым запуском. */
  let recovering = false;
  let stopped = false;
  /** Концы запусков, которые не удалось записать: запись остаётся `running`, пока конец не запишется или не придёт `stop`. */
  const unwritten = new Map<string, Final>();

  const get = (id: string): AgentRun | null => {
    const row = db.prepare('SELECT * FROM agent_runs WHERE id = ?').get(id) as unknown as Raw | undefined;
    return row === undefined ? null : fromRaw(row);
  };
  const emit = (run: AgentRun): void => {
    for (const listener of [...listeners]) {
      try {
        listener(run);
      } catch (error) {
        deps.log?.(`agent runs: listener failed: ${(error as Error).message}`);
      }
    }
  };

  /** Вход запуска: проверку хеша решает триггер, а не сохранённая строка (пустой хеш у расписания её не отключает); предел минут — целое `1…RUN_MINUTES_MAX`. */
  function assertInput(input: RunInput): void {
    if (input.agent === DRAFT_AGENT
      ? !input.draftText || input.trigger !== 'manual' || input.scheduleId !== null
      : input.draftText !== undefined) {
      throw new Error('A draft snapshot is required for manual draft runs and forbidden for other runs.');
    }
    if (input.trigger === 'manual') {
      if (input.expectedHash !== null) throw new Error('A manual agent run must not carry a hash to check.');
    } else if (typeof input.expectedHash !== 'string' || input.expectedHash === '') {
      throw new Error('A scheduled agent run needs the saved hash of the agent file.');
    }
    if (!Number.isInteger(input.maxMinutes) || input.maxMinutes < 1 || input.maxMinutes > RUN_MINUTES_MAX) {
      throw new Error(`The minutes limit of an agent run must be a whole number from 1 to ${RUN_MINUTES_MAX}.`);
    }
  }

  /** Новая запись `queued` или `skipped`; события и очередь — на вызывающем. */
  function insert(input: RunInput, state: 'queued' | 'skipped', reason: string | null, summary = ''): AgentRun {
    assertInput(input);
    const stamp = now();
    const at = iso(stamp);
    const id = `run-${stamp.toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
    db.prepare(
      `INSERT INTO agent_runs (id, schedule_id, agent, agent_hash, draft_text, project_path, task, provider, model, "trigger", state, reason, summary, max_minutes, created_at, ended_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(id, input.scheduleId, input.agent, input.expectedHash ?? '', input.draftText ?? null, input.projectPath, input.task, input.provider, input.model, input.trigger, state, reason, summary, input.maxMinutes, at, state === 'skipped' ? at : null);
    return get(id) as AgentRun;
  }

  /**
   * Лишние завершённые записи группы (расписание или ручные) сверх `AGENT_RUNS_KEEP`, старейшие по времени конца: только что
   * закончившийся долгий запуск не уходит первым. Удаляется лишь запись, у которой нет `started_at` (пропуск, отмена в очереди)
   * или `started_at` старше `RUN_SPENT_WINDOW_MS`: запуск из окна суточного предела считается в `spentMinutes` и остаётся,
   * сколько бы записей ни было. Ждущие и идущие не удаляются.
   */
  function prune(scheduleId: string | null): void {
    try {
      db.prepare(
        `DELETE FROM agent_runs WHERE id IN (SELECT id FROM agent_runs WHERE schedule_id IS ? AND state NOT IN ('queued', 'running') ORDER BY COALESCE(ended_at, created_at) DESC, rowid DESC LIMIT -1 OFFSET ?) AND (started_at IS NULL OR started_at < ?)`,
      ).run(scheduleId, AGENT_RUNS_KEEP, iso(Math.max(0, now() - RUN_SPENT_WINDOW_MS)));
    } catch (error) {
      deps.log?.(`agent runs: pruning failed: ${(error as Error).message}`);
    }
  }

  /** Единственная запись конечного состояния: переход из `from`, обрезка, событие. `null` — запись уже не в `from`. */
  function settle(id: string, from: 'queued' | 'running', end: Final): AgentRun | null {
    const changed = db
      .prepare(
        `UPDATE agent_runs SET state = ?, reason = ?, summary = ?, tool_calls = ?, result_json = ?, provider_session_id = COALESCE(?, provider_session_id), agent_hash = CASE WHEN agent_hash = '' THEN ? ELSE agent_hash END, ended_at = ? WHERE id = ? AND state = ?`,
      )
      .run(end.state, end.reason, clip(end.summary, SUMMARY_LIMIT), end.calls ?? 0, end.resultJson ?? null, end.providerSessionId ?? null, end.agentHash ?? '', iso(now()), id, from).changes;
    if (Number(changed) !== 1) return null;
    own.delete(id);
    const run = get(id) as AgentRun;
    prune(run.scheduleId);
    emit(run);
    return run;
  }

  /** Конец запуска записывается; не вышло — хранится и пишется заново (`writeUnwritten`). */
  function writeEnd(id: string, end: Final): void {
    try {
      settle(id, 'running', end);
    } catch (error) {
      unwritten.set(id, end);
      deps.log?.(`agent runs: could not record the end of ${id}: ${(error as Error).message}; it will be written again`);
    }
  }

  /**
   * Повтор сохранённых концов: записанный ведёт себя как обычный конец (обрезка, событие). Запись, которая уже не `running`
   * (прошлая попытка дошла до базы, а упала позже), не пишется второй раз, но окно слышит её текущее состояние один раз.
   * Конец вынимается из хранилища до записи: слушатель, спросивший `alive` изнутри события, не повторит его.
   */
  function writeUnwritten(): void {
    for (const [id, end] of [...unwritten]) {
      unwritten.delete(id);
      try {
        if (settle(id, 'running', end) === null) {
          const run = get(id);
          if (run !== null) emit(run);
        }
      } catch (error) {
        unwritten.set(id, end);
        deps.log?.(`agent runs: could not record the end of ${id} again: ${(error as Error).message}`);
      }
    }
  }

  let pumping = false;
  let repump = false;
  /** `retry` — сперва записать сохранённые концы; `finish` зовёт без него: запись только что не удалась, повтор — при следующем случае. */
  function pump(retry = true): void {
    if (stopped) return;
    // Слушатель, зовущий submit или cancel изнутри события, не запускает второй разбор поверх первого.
    if (pumping) {
      repump = true;
      return;
    }
    pumping = true;
    try {
      if (retry) writeUnwritten();
      do {
        repump = false;
        pumpOnce();
      } while (repump && !stopped);
    } finally {
      pumping = false;
    }
  }

  function pumpOnce(): void {
    while (!stopped && !recovering && live.size < AGENT_RUNS_CONCURRENT) {
      const row = db.prepare(`SELECT * FROM agent_runs WHERE state = 'queued' ORDER BY created_at, rowid LIMIT 1`).get() as unknown as Raw | undefined;
      if (row === undefined) return;
      start(row);
    }
  }

  function start(row: Raw): void {
    const id = row.id;
    const entry: Live = { cancelled: false, handle: null };
    live.set(id, entry);
    const changed = db.prepare(`UPDATE agent_runs SET state = 'running', started_at = ? WHERE id = ? AND state = 'queued'`).run(iso(now()), id).changes;
    if (Number(changed) !== 1) {
      live.delete(id);
      return;
    }
    emit(get(id) as AgentRun);
    // Слушатель мог остановить очередь: запись остаётся `running` для `recover` следующего хоста.
    if (stopped) return;
    // Слушатель мог отменить запуск, пока ручки ещё нет: исполнитель не стартует.
    if (entry.cancelled) {
      live.delete(id);
      writeEnd(id, { state: 'interrupted', reason: 'cancelled', summary: 'The run was cancelled before it started.' });
      return;
    }
    let handle: RunHandle;
    try {
      handle = deps.execute(
        {
          runId: id,
          agent: row.agent,
          ...(row.draft_text === null ? {} : { draftText: row.draft_text }),
          expectedHash: row.trigger === 'manual' ? null : row.agent_hash,
          projectPath: row.project_path,
          task: row.task,
          provider: row.provider,
          model: row.model,
          maxMinutes: Number(row.max_minutes),
        },
        (pid) => {
          try {
            db.prepare(`UPDATE agent_runs SET pid = ? WHERE id = ? AND state = 'running'`).run(pid, id);
          } catch (error) {
            deps.log?.(`agent runs: could not record the process id of ${id}: ${(error as Error).message}`);
          }
        },
      );
    } catch (error) {
      live.delete(id);
      writeEnd(id, { state: 'failed', reason: 'start', summary: `The run could not start: ${(error as Error).message}` });
      return;
    }
    entry.handle = handle;
    void Promise.resolve(handle.done).then(
      (result) => finish(id, result, null),
      (error: unknown) => finish(id, null, error),
    );
  }

  /** Итог исполнителя или его отвергнутое обещание — в конечное состояние, затем очередь идёт дальше. */
  function finish(id: string, result: RunResult | null, error: unknown): void {
    live.delete(id);
    if (stopped) return; // запись остаётся `running`: её поправит `recover` следующего хоста
    if (result === null) {
      writeEnd(id, { state: 'failed', reason: 'other', summary: `The run ended with an error: ${(error as Error)?.message ?? String(error)}` });
    } else {
      const { end } = result;
      writeEnd(id, {
        state: end.state,
        reason: end.state === 'failed' ? end.reason : end.state === 'interrupted' ? 'cancelled' : null,
        summary: end.summary,
        calls: result.calls,
        resultJson: JSON.stringify({ toolRefs: result.toolRefs, usage: result.usage }),
        providerSessionId: result.providerSessionId,
        agentHash: result.agentHash,
      });
    }
    try {
      pump(false);
    } catch (pumpError) {
      deps.log?.(`agent runs: the queue stopped: ${(pumpError as Error).message}`);
    }
  }

  /**
   * Отмена без разбора очереди. `running` — запись идёт, итог придёт от исполнителя (записанный `finish` важнее отмены; без ручки отмена
   * ждёт её); `queued` — ждавшая запись закрыта как `interrupted`; `null` — такой записи нет или она уже кончилась.
   */
  function cancelQuiet(id: string): 'running' | 'queued' | null {
    const entry = live.get(id);
    if (entry !== undefined) {
      entry.cancelled = true;
      entry.handle?.cancel();
      return 'running';
    }
    return settle(id, 'queued', { state: 'interrupted', reason: 'cancelled', summary: 'The run was cancelled before it started.' }) === null ? null : 'queued';
  }

  /** Процесс-сирота записи `running`: сигнал только живому процессу, чья строка команды называет папку запуска этой записи. */
  async function terminate(row: Raw): Promise<void> {
    const pid = row.pid;
    // 0, 1 и отрицательные числа — группы процессов и init: такой pid не сигналится никогда.
    if (pid === null || !Number.isInteger(pid) || pid <= 1) return;
    let command: string | null;
    try {
      command = await commandOf(pid);
    } catch (error) {
      deps.log?.(`agent runs: could not read the command of process ${pid}: ${(error as Error).message}`);
      return;
    }
    if (command === null) return; // процесса нет — не ошибка
    const dir = path.join(deps.home, 'agents', 'runs', row.id);
    if (!commandNamesDir(command, dir)) {
      deps.log?.(`agent runs: process ${pid} is not run ${row.id}; left alone`);
      return;
    }
    try {
      kill(pid);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ESRCH') deps.log?.(`agent runs: could not signal process ${pid}: ${(error as Error).message}`);
    }
  }

  /**
   * Папки запуска (в них адрес и токен канала) стирает исполнитель в своём `finally`; после падения хоста или `stop()` он не
   * доходит. Остаются только папки запусков этого же хоста (`own`). Запись стирается по имени из папки; ссылка внутри папки
   * удаляется сама, а цель ссылки `rm` не трогает. Ошибка одной записи не мешает остальным и восстановлению.
   */
  async function removeLeftoverRunDirs(): Promise<void> {
    const runsDir = path.join(deps.home, 'agents', 'runs');
    let names: string[];
    try {
      // Сама `agents/runs`, ставшая ссылкой, — не наша папка: за ней не идём.
      if (!(await lstat(runsDir)).isDirectory()) return;
      names = await readdir(runsDir);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') deps.log?.(`agent runs: could not read the run folders: ${(error as Error).message}`);
      return;
    }
    for (const name of names) {
      if (own.has(name)) continue;
      try {
        const leftover = path.join(runsDir, name);
        // Ссылка или файл вместо папки запуска: уборщику за ними ходить нельзя, удаляется сама запись.
        // Запуск в общей песочнице (Codex, Kimi, Qwen) мог оставить процессы: пока их не добили, папку не трогаем.
        const survived = (await lstat(leftover)).isDirectory() ? await reapOwnAttempt(leftover) : null;
        if (survived !== null) {
          deps.log?.(`agent runs: processes of ${name} outlived the previous host, the run folder is kept: ${survived}`);
          continue;
        }
        await rm(leftover, { recursive: true, force: true });
      } catch (error) {
        deps.log?.(`agent runs: could not remove the run folder ${name}: ${(error as Error).message}`);
      }
    }
  }

  return {
    submit(input) {
      const run = insert(input, 'queued', null);
      own.add(run.id);
      emit(run);
      pump();
      return run;
    },
    skip(input, reason, summary) {
      writeUnwritten();
      const run = insert(input, 'skipped', reason, summary);
      prune(run.scheduleId);
      emit(run);
      return run;
    },
    cancel(id) {
      const kind = cancelQuiet(id);
      if (kind === 'queued') pump();
      return kind !== null;
    },
    cancelMany(ids) {
      let cancelled = 0;
      let queued = false;
      for (const id of ids) {
        const kind = cancelQuiet(id);
        if (kind === null) continue;
        cancelled += 1;
        if (kind === 'queued') queued = true;
      }
      // Очередь разбирается один раз после всех отмен: иначе отмена первой ждущей записи запустила бы следующую, тоже отменяемую.
      if (queued) pump();
      return cancelled;
    },
    get,
    list(filter) {
      const limit = filter.limit !== undefined && Number.isInteger(filter.limit) && filter.limit > 0 ? Math.min(filter.limit, LIST_MAX) : AGENT_RUNS_KEEP;
      const rows =
        filter.scheduleId === undefined
          ? db.prepare('SELECT * FROM agent_runs ORDER BY created_at DESC, rowid DESC LIMIT ?').all(limit)
          : db.prepare('SELECT * FROM agent_runs WHERE schedule_id = ? ORDER BY created_at DESC, rowid DESC LIMIT ?').all(filter.scheduleId, limit);
      return (rows as unknown as Raw[]).map(fromRaw);
    },
    alive(scheduleId) {
      writeUnwritten();
      return db.prepare(`SELECT 1 AS found FROM agent_runs WHERE schedule_id = ? AND state IN ('queued', 'running') LIMIT 1`).get(scheduleId) !== undefined;
    },
    aliveManual(agent) {
      writeUnwritten();
      return db.prepare(`SELECT 1 AS found FROM agent_runs WHERE agent = ? AND "trigger" = 'manual' AND state IN ('queued', 'running') LIMIT 1`).get(agent) !== undefined;
    },
    spentMinutes(sinceMs) {
      const stamp = now();
      const since = Number.isFinite(sinceMs) ? Math.max(0, sinceMs) : 0;
      const rows = db.prepare(`SELECT state, started_at, ended_at, max_minutes FROM agent_runs WHERE started_at IS NOT NULL AND started_at >= ?`).all(iso(since)) as unknown as Array<{
        state: RunState;
        started_at: string;
        ended_at: string | null;
        max_minutes: number;
      }>;
      let total = 0;
      for (const row of rows) {
        const from = Date.parse(row.started_at);
        // Идущий считается до сейчас; `running` без конца и без живого запуска (хост упал) до `recover` — тоже до сейчас.
        const to = row.ended_at === null ? stamp : Date.parse(row.ended_at);
        if (!Number.isFinite(from) || !Number.isFinite(to)) continue;
        total += Math.min(Math.max(0, to - from) / 60_000, Number(row.max_minutes));
      }
      return total;
    },
    reservedMinutes() {
      const stamp = now();
      const rows = db.prepare(`SELECT state, started_at, max_minutes FROM agent_runs WHERE state IN ('queued', 'running')`).all() as unknown as Array<{
        state: RunState;
        started_at: string | null;
        max_minutes: number;
      }>;
      let total = 0;
      for (const row of rows) {
        const max = Number(row.max_minutes);
        if (row.state === 'queued') {
          total += max;
          continue;
        }
        // Идущий: столько, сколько `spentMinutes` уже считает по нему (до сейчас, не больше предела), вычитается из предела.
        const from = row.started_at === null ? Number.NaN : Date.parse(row.started_at);
        const spent = Number.isFinite(from) ? Math.min(Math.max(0, stamp - from) / 60_000, max) : 0;
        total += Math.max(0, max - spent);
      }
      return total;
    },
    onChanged(listener) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    async recover() {
      recovering = true;
      try {
        const rows = (db.prepare(`SELECT * FROM agent_runs WHERE state IN ('queued', 'running') ORDER BY created_at, rowid`).all() as unknown as Raw[]).filter((row) => !own.has(row.id));
        for (const row of rows) {
          try {
            if (row.state === 'running') await terminate(row);
            settle(row.id, row.state as 'queued' | 'running', {
              state: 'interrupted',
              reason: 'host-restart',
              summary: row.state === 'running' ? 'The host restarted while this run was going.' : 'The host restarted before this run started.',
            });
          } catch (error) {
            deps.log?.(`agent runs: recover ${row.id} failed: ${(error as Error).message}`);
          }
        }
        await removeLeftoverRunDirs();
      } finally {
        recovering = false;
      }
      // Запуски, поставленные, пока шло восстановление, стартуют только теперь. Старые записи не повторяются.
      pump();
    },
    stop() {
      stopped = true;
      for (const entry of live.values()) {
        entry.cancelled = true;
        entry.handle?.cancel();
      }
      live.clear();
      unwritten.clear();
    },
  };
}
