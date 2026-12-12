/**
 * Токены автономных запусков агентов (план агентов, задача 2.3): у каждого запуска свой токен канала инструментов,
 * привязанный к `runId`. Токен живёт только в памяти хоста и только пока идёт запуск: после `revoke` маршруты
 * `/agent-run/*` отвечают ему 401. С токеном хранится неизменяемая запись допуска запуска (какой агент, какая папка
 * проекта, какие инструменты); модель её не видит и не правит. Здесь же хост сам записывает, что запуск делал
 * (вызовы инструментов, итог `finish`): модель этих записей не пишет. Устройство — как у `assistant/job-tokens.ts`.
 */

import { randomBytes, timingSafeEqual } from 'node:crypto';

/** Префикс токена запуска: по нему токен видно в разборе утечки. */
export const RUN_TOKEN_PREFIX = 'run_';
/** Сколько вызовов инструментов (кроме `finish`) запуск может сделать; дальше маршрут отвечает 429. */
export const RUN_TOOL_CALLS_MAX = 200;

/** Запись допуска запуска: хост создаёт её вместе с токеном и не меняет. */
export interface RunAdmission {
  readonly runId: string;
  readonly agent: string;
  /** Абсолютная папка проекта, в которой запуск читает файлы и git. */
  readonly projectPath: string;
  /** Инструменты, открытые запуску; список ответа `/agent-run/list` берётся отсюда. */
  readonly tools: readonly string[];
}

export interface RunFinish {
  outcome: 'done' | 'nothing' | 'needs_human';
  summary: string;
}

/** Вызов инструмента запуска, как его увидел хост. Аргументов тут нет. */
export interface RunToolRef {
  tool: string;
  /** Хост ответил 2xx. */
  ok: boolean;
  at: number;
}

export interface RunRecord {
  /** Сколько вызовов инструментов, кроме `finish`, зарезервировано (`reserve`): число растёт до исполнения, а не после ответа. */
  calls: number;
  toolRefs: RunToolRef[];
  finish: RunFinish | null;
}

export interface RunTokens {
  /** Новый токен запуска `run_<64 hex>` с записью допуска; прежний токен того же запуска перестаёт действовать. */
  issue(admission: RunAdmission, flushNote?: () => void): string;
  /** Поток stdout и HTTP независимы: записать уже полученный текст до шага инструмента. */
  flushNote(runId: string): void;
  /** Запись допуска по токену; `null` — это не токен действующего запуска. Сравнение в постоянное время. */
  admissionOf(token: string): RunAdmission | null;
  /** Токен перестаёт действовать; записи о запуске остаются до `take`. */
  revoke(runId: string): void;
  /**
   * Резервирует один вызов инструмента (не `finish`) до исполнения: `true` — запуск жив, итог не записан и вызовов меньше
   * `RUN_TOOL_CALLS_MAX`, счётчик вырос на один; иначе `false`, и записи не изменены. Синхронна: параллельные вызовы
   * не могут пройти предел вместе.
   */
  reserve(runId: string): boolean;
  /** Дописывает ссылку на вызов (счётчик ведёт `reserve`); после отзыва токена не меняет ничего. */
  recordTool(runId: string, tool: string, ok: boolean): void;
  /** Записывает итог; `false` — итог уже записан (или токен отозван), записи не изменены. */
  recordFinish(runId: string, finish: RunFinish): boolean;
  /** Записи о запуске без изъятия. */
  peek(runId: string): RunRecord;
  /** Записи о запуске; забирает их: повторный вызов вернёт пустую запись. */
  take(runId: string): RunRecord;
}

const emptyRecord = (): RunRecord => ({ calls: 0, toolRefs: [], finish: null });

export function createRunTokens(now: () => number = Date.now): RunTokens {
  const byRun = new Map<string, { token: Buffer; admission: RunAdmission; flushNote: (() => void) | undefined }>();
  const records = new Map<string, RunRecord>();
  const recordOf = (runId: string): RunRecord => {
    let record = records.get(runId);
    if (record === undefined) {
      record = emptyRecord();
      records.set(runId, record);
    }
    return record;
  };
  const copyOf = (record: RunRecord): RunRecord => ({
    calls: record.calls,
    toolRefs: record.toolRefs.map((ref) => ({ ...ref })),
    finish: record.finish === null ? null : { ...record.finish },
  });
  return {
    issue(admission, flushNote) {
      const token = `${RUN_TOKEN_PREFIX}${randomBytes(32).toString('hex')}`;
      // Копия с замороженным списком: правка исходного объекта после выпуска допуск не меняет.
      const frozen: RunAdmission = Object.freeze({ ...admission, tools: Object.freeze([...admission.tools]) });
      byRun.set(admission.runId, { token: Buffer.from(token), admission: frozen, flushNote });
      return token;
    },
    flushNote(runId) {
      byRun.get(runId)?.flushNote?.();
    },
    admissionOf(token) {
      const given = Buffer.from(token);
      let found: RunAdmission | null = null;
      // Перебор без раннего выхода: время не зависит от того, чей токен подошёл.
      for (const { token: expected, admission } of byRun.values()) {
        if (given.length === expected.length && timingSafeEqual(given, expected)) found = admission;
      }
      return found;
    },
    revoke(runId) {
      byRun.delete(runId);
    },
    reserve(runId) {
      if (!byRun.has(runId)) return false;
      const record = recordOf(runId);
      if (record.finish !== null || record.calls >= RUN_TOOL_CALLS_MAX) return false;
      record.calls += 1;
      return true;
    },
    recordTool(runId, tool, ok) {
      if (!byRun.has(runId)) return; // отозванный токен ничего не пишет
      const record = recordOf(runId);
      record.toolRefs.push({ tool, ok, at: now() });
    },
    recordFinish(runId, finish) {
      if (!byRun.has(runId)) return false;
      const record = recordOf(runId);
      if (record.finish !== null) return false;
      record.finish = { outcome: finish.outcome, summary: finish.summary };
      return true;
    },
    peek: (runId) => copyOf(records.get(runId) ?? emptyRecord()),
    take(runId) {
      const record = records.get(runId) ?? emptyRecord();
      records.delete(runId);
      return record;
    },
  };
}
