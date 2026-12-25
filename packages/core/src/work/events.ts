/**
 * Журнал событий хуков работы: `events/<session-id>.jsonl`, куда хук дописывает
 * stdin-JSON Claude Code как есть (дизайн TUI v2, раздел 4.2). Строки со своим
 * `hook_event_name` дописывает и MCP-сервер сессии — начало и конец `wait_for`
 * (`ParleyWaitStart`, `ParleyWaitEnd`).
 *
 * Читатель помнит смещение по каждому файлу: первое чтение — целиком, дальше
 * только новые байты. Логики состояния здесь нет — её выводит `activityOf`; из
 * строки берутся лишь поля, которые ему нужны.
 */

import { watch, type FSWatcher } from 'node:fs';
import { open, stat } from 'node:fs/promises';
import path from 'node:path';
import type { ProviderFamily } from '../providers.js';
import { clampDetail } from './stuck.js';

/**
 * Фоновая задача из `background_tasks` хука — снимок на момент события. Claude Code
 * кладёт его в КАЖДОЕ событие: `Stop`, `SubagentStop`, `Notification`… `id` совпадает
 * с `agent_id` из `SubagentStart`.
 */
export interface BackgroundTask {
  id: string;
  /** Вид задачи: `subagent`; у других видов (фоновая команда…) своя семантика. */
  type: string;
  /** `running`, `completed`… */
  status: string;
  /** `agent_type` задачи; пустая строка и отсутствие — `null`. */
  agentType: string | null;
  /** Короткое описание задачи; пустая строка и отсутствие — `null`. */
  description: string | null;
}

/** Одна строка журнала: что произошло и когда журнал это получил. */
export interface EventRecord {
  /**
   * Момент появления события в журнале. Хук пишет stdin Claude Code как есть, и
   * своего времени в нём нет, поэтому берётся mtime журнала на момент чтения.
   */
  at: string;
  /** `hook_event_name`: `Stop`, `Notification`, `SubagentStart`… */
  name: string;
  /** `notification_type` у `Notification`; у остальных событий его нет. */
  notificationType: string | null;
  /** `agent_id` у `SubagentStart` и `SubagentStop`; у остальных событий его нет. */
  agentId: string | null;
  /** `agent_type`; пустая строка (у `SubagentStop` она частая) — `null`. */
  agentType: string | null;
  /** `transcript_path` — транскрипт родителя; субагенты лежат рядом с ним. */
  transcriptPath: string | null;
  /**
   * `background_tasks` — снимок фоновых задач. `null` — поля в строке нет (или оно не
   * список): сведений нет, прежний снимок остаётся; `[]` — поле есть, задач нет.
   */
  backgroundTasks: BackgroundTask[] | null;
  /** `parley_wait_target` у `ParleyWaitStart`: на что ждёт `wait_for` (id сессии или `inbox`). */
  waitTarget: string | null;
  /**
   * `parley_wait_id` у `ParleyWaitStart` и `ParleyWaitEnd`: случайный id одного вызова `wait_for`. Вызовов
   * бывает несколько сразу, и конец снимает только своё ожидание. Строк прежних версий без него — `null`.
   */
  waitId: string | null;
  /**
   * `source` у `SessionStart`: `startup`, `resume`, `clear` или `compact` — откуда взялась сессия. У остальных
   * событий и у строк без поля — `null`.
   */
  source: string | null;
  /**
   * `error` у `StopFailure`: что оборвало ход (`rate_limit`, `authentication_failed`, `billing_error`…); читается
   * у любого события с таким полем. Нет поля — `null`.
   */
  error: string | null;
  /** `error_details` — только у `StopFailure`: подробности ошибки («429 Too Many Requests»). Иначе — `null`. */
  errorDetails: string | null;
  /**
   * `last_assistant_message` — только у `StopFailure`: текст ошибки, каким его видит человек (в нём бывает время
   * сброса лимита: «resets 2:50pm (Europe/Moscow)»). У остальных событий — `null`, даже если поле в stdin есть: у
   * `Stop` и `SubagentStop` там весь последний ответ, а журнал держит события в памяти всю сессию.
   */
  lastAssistantMessage: string | null;
  /** Ход, который оборвала ошибка, — у `StopFailure`, где вендор его называет. */
  turnId?: string;
  /** `message` у `Notification`: текст запроса («Claude needs your permission to use Bash»); нет поля — `null`. */
  message: string | null;
  /** `tool_name` событий инструментов (`PermissionRequest`…); нет поля — `null`. */
  toolName: string | null;
  /**
   * Что делает инструмент, для показа человеку: команда `Bash` или путь файла, который правят (`Edit`, `Write`,
   * `MultiEdit`, `NotebookEdit`) — одна строка не длиннее `NEED_DETAIL_MAX` знаков. `tool_input` целиком журнал не
   * держит: события лежат в памяти всю сессию. У других инструментов и без `tool_input` — `null`.
   */
  toolDetail: string | null;
  /**
   * Qwen family only (spec §3.4): `UserPromptSubmit` with an empty prompt is the follow-up Qwen
   * emits after a turn. Absent for Claude and Codex records.
   */
  promptEmpty?: boolean;
  /** Qwen family only: `context_usage` of `Stop`, a fraction. */
  contextUsage?: number;
  /** Qwen family only: `context_limit` of `Stop`, tokens. */
  contextLimit?: number;
  /**
   * Qwen and OpenCode families only: `at` is the hook payload's own `timestamp`, not the journal mtime. A record read late (after a
   * relaunch) keeps the time it was written, so it cannot pass for a line of a newer process (spec 2026-11-11, 3.4).
   */
  atFromPayload?: true;
}

/** Состояние чтения одного журнала: докуда дочитали и что уже разобрали. */
interface Journal {
  offset: number;
  /** Хвост без перевода строки: строку дописывают не за одну операцию. */
  tail: Buffer;
  events: readonly EventRecord[];
}

export interface EventsLog {
  /**
   * Все события сессии в порядке файла. `null` — каталога `events/` нет: хуков
   * не будет совсем, состояние ведёт одна страховка (раздел 4.3).
   *
   * Новые строки — новый массив (внутренний не растёт на месте: подписчик, сравнивающий
   * по ссылке — `useMemo`, `React.memo`, раздел 8.2, — свой массив не увидит выросшим).
   * Чтение без новых строк отдаёт тот же массив без копии, а записи в нём — те же объекты
   * (`sameJournal` службы активности сравнивает длину и последнюю запись по ссылке).
   * Массив только для чтения: менять его нельзя.
   */
  read(sessionId: string): Promise<readonly EventRecord[] | null>;
}

const NEWLINE = 0x0a;

/**
 * Кадр спиннера терминала Codex: агент работает. Хост записывает его в свёртку вместо журнала (хуков у Codex
 * нет). Как `UserPromptSubmit`, оно начинает ход, но ожидания `wait_for` не снимает: время сигнала
 * обновляется на каждом кадре и всегда новее строки `ParleyWaitStart`, а новым ходом кадр не является.
 */
export const TERMINAL_WORKING_EVENT = 'TerminalWorking';

/**
 * Отметка хоста «на запрос разрешения ответили» (Allow/Deny в Parley или в терминале). Claude Code хука для
 * этого не шлёт, а запись пользователя (`tool_result`) ложится в транскрипт только после конца инструмента —
 * до тех пор сессия числилась бы `blocked`. Пишет хост, не Claude Code; в свёртке снимает `blocked`, не начиная хода.
 */
export const PERMISSION_ANSWERED_EVENT = 'ParleyPermissionAnswered';

/**
 * Отметка хоста «письма доставлены вместе с указателем» (ответ хуку `UserPromptSubmit` с `additionalContext`): одна строка
 * журнала на доставку, число писем — в поле `letters`. Пишет хост, не Claude Code; в свёртке хода не начинает и не кончает,
 * метрики использования считают по ней доставки.
 */
export const INLINE_MAIL_EVENT = 'ParleyInlineMail';

/**
 * Отметка хоста «пакет состояния комнаты отдан мосту после сжатия» (`{revision, bytes, reason}`): пишется только для запроса,
 * прошедшего проверку токена, в журнал сессии из регистрации. Доказывает отправку, не получение: получение подтверждает
 * транскрипт сессии. Хода не начинает и не кончает. Запись самого моста — `PACKET_BRIDGE_EVENT`.
 */
export const ROOM_PACKET_EVENT = 'ParleyRoomPacket';

/** Отметка моста пакета: одна строка на событие сжатия, исход и время работы моста; пишет сам мост, даже когда хост недоступен. */
export const PACKET_BRIDGE_EVENT = 'ParleyRoomPacketBridge';

/**
 * `notification_type` внутреннего уведомления хоста: процесс агента запущен, а за срок ни одного события — он на
 * экране старта (вход, доверие к папке). Хук Claude Code такого не шлёт: хост записывает его в свёртку сам, как кадр
 * спиннера Codex, а `activityOf` читает как ожидание человека — `blocked`, `need` вида `startup` (спека «Застрявшие
 * сессии», 3.2).
 */
export const PARLEY_STARTUP_NOTIFICATION = 'parley_startup';

/**
 * Событие без полей хука: все необязательные поля пусты. Так записывается событие, которого в
 * журнале нет, — хост выводит его из сигнала терминала Codex.
 */
export const bareEvent = (at: string, name: string): EventRecord => ({
  at,
  name,
  notificationType: null,
  agentId: null,
  agentType: null,
  transcriptPath: null,
  backgroundTasks: null,
  waitTarget: null,
  waitId: null,
  source: null,
  error: null,
  errorDetails: null,
  lastAssistantMessage: null,
  message: null,
  toolName: null,
  toolDetail: null,
});

export const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

/** Непустая строка или `null`: Claude Code шлёт пустую строку вместо отсутствующего значения. */
export const textOf = (value: unknown): string | null =>
  typeof value === 'string' && value !== '' ? value : null;

/**
 * Выжимка `tool_input` (`EventRecord.toolDetail`): команда `Bash`, путь файла у `Edit`, `Write`, `MultiEdit` и
 * `NotebookEdit`. Поле берётся по инструменту — чужое поле (путь у `Bash`) деталью не становится.
 */
function toolDetailOf(toolName: string | null, input: unknown): string | null {
  if (!isRecord(input)) return null;
  switch (toolName) {
    case 'Bash':
      return clampDetail(textOf(input.command));
    case 'Edit':
    case 'Write':
    case 'MultiEdit':
      return clampDetail(textOf(input.file_path));
    case 'NotebookEdit':
      return clampDetail(textOf(input.notebook_path));
    default:
      return null;
  }
}

/**
 * Разбирает `background_tasks`. Кривой элемент (не объект, нет `id`, `type` или `status`)
 * пропускается, остальные и сама строка живут. Не список — `null`: прочитать нечего.
 */
export function parseTasks(value: unknown): BackgroundTask[] | null {
  if (!Array.isArray(value)) return null;
  const tasks: BackgroundTask[] = [];
  for (const item of value) {
    if (!isRecord(item)) continue;
    const id = textOf(item.id);
    const type = textOf(item.type);
    const status = textOf(item.status);
    if (id === null || type === null || status === null) continue;
    tasks.push({
      id,
      type,
      status,
      agentType: textOf(item.agent_type),
      description: textOf(item.description),
    });
  }
  return tasks;
}

/** Разбирает строку журнала. `null` — битая строка или строка не про событие. */
function parseEvent(line: string, at: string, family?: ProviderFamily | null): EventRecord | null {
  let data: unknown;
  try {
    data = JSON.parse(line);
  } catch {
    return null;
  }
  // Qwen sends its own `timestamp`, and the OpenCode bridge writes the event's own time: the journal mtime is the time of
  // the last append and would make every older line of the batch look as fresh as the newest one.
  const stamped = family === 'qwen' || family === 'opencode' ? payloadTime(data) : null;
  const record = eventRecordOf(data, stamped ?? at, family);
  return record !== null && stamped !== null ? { ...record, atFromPayload: true } : record;
}

/** The hook payload's `timestamp` as an ISO time; absent or not a date — `null`. */
function payloadTime(data: unknown): string | null {
  if (!isRecord(data) || typeof data.timestamp !== 'string') return null;
  const ms = Date.parse(data.timestamp);
  return Number.isFinite(ms) ? new Date(ms).toISOString() : null;
}

/**
 * Общие поля события хука из его stdin-JSON — тот же разбор, что у журнала `events/`; им же
 * пользуется лента вида «Chat», получая события HTTP-хуком. `null` — не объект или нет имени события.
 */
export function eventRecordOf(data: unknown, at: string, family?: ProviderFamily | null): EventRecord | null {
  if (!isRecord(data)) return null;

  const name = data.hook_event_name;
  if (typeof name !== 'string' || name === '') return null;
  const toolName = textOf(data.tool_name);
  // Ответ и подробности ошибки нужны только `StopFailure`: у `Stop` и `SubagentStop` в том же поле весь ответ.
  const stopFailure = name === 'StopFailure';
  return {
    ...bareEvent(at, name),
    notificationType: typeof data.notification_type === 'string' ? data.notification_type : null,
    agentId: textOf(data.agent_id),
    agentType: textOf(data.agent_type),
    transcriptPath: textOf(data.transcript_path),
    backgroundTasks: parseTasks(data.background_tasks),
    waitTarget: textOf(data.parley_wait_target),
    waitId: textOf(data.parley_wait_id),
    source: textOf(data.source),
    error: textOf(data.error),
    errorDetails: stopFailure ? textOf(data.error_details) : null,
    lastAssistantMessage: stopFailure ? textOf(data.last_assistant_message) : null,
    message: textOf(data.message),
    toolName,
    toolDetail: toolDetailOf(toolName, data.tool_input),
    ...(family === 'qwen' ? qwenFacts(name, data) : {}),
  };
}

const finiteNumber = (value: unknown): number | undefined =>
  typeof value === 'number' && Number.isFinite(value) ? value : undefined;

/** Non-secret Qwen hook facts only: never the prompt text, the reply or tool input. */
function qwenFacts(name: string, data: Record<string, unknown>): Partial<EventRecord> {
  if (name === 'UserPromptSubmit') {
    const text = typeof data.prompt === 'string' ? data.prompt : data.submitted_prompt;
    return typeof text === 'string' ? { promptEmpty: text.trim() === '' } : {};
  }
  if (name === 'Stop') {
    const usage = finiteNumber(data.context_usage);
    const limit = finiteNumber(data.context_limit);
    return {
      ...(usage !== undefined ? { contextUsage: usage } : {}),
      ...(limit !== undefined ? { contextLimit: limit } : {}),
    };
  }
  return {};
}

const isDirectory = async (dir: string): Promise<boolean> => {
  try {
    return (await stat(dir)).isDirectory();
  } catch {
    return false;
  }
};

/** Family of the journal's writer: one for every session, or per session (one reader serves a whole work). */
export type EventsFamily = ProviderFamily | null | ((sessionId: string) => ProviderFamily | null);

/**
 * Читатель журналов одной работы. Состояние живёт в замыкании по сессиям,
 * поэтому один читатель обслуживает всю работу и не перечитывает старые байты.
 * `family` включает разбор фактов семейства (у Qwen — `promptEmpty`, `contextUsage`); у работы с разными провайдерами
 * это функция от id сессии.
 */
export function openEvents(eventsDir: string, family?: EventsFamily): EventsLog {
  const journals = new Map<string, Journal>();
  /**
   * Чтения одной сессии идут по очереди (fix-tests2): состояние журнала общее, и чтение,
   * снявшее размер до дописанной строки, но закончившее после соседнего, приняло бы его
   * смещение за «журнал переписали» и отдало пустой список последним — потребитель
   * откатил бы состояние сессии до следующего хука.
   */
  const queues = new Map<string, Promise<unknown>>();

  const readOnce = async (sessionId: string): Promise<readonly EventRecord[] | null> => {
    const file = path.join(eventsDir, `${sessionId}.jsonl`);
    const sessionFamily = typeof family === 'function' ? family(sessionId) : family;
    let handle;
    try {
      handle = await open(file, 'r');
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
      // Файла нет: либо хуки ещё не срабатывали, либо каталога нет вовсе.
      journals.delete(sessionId);
      return (await isDirectory(eventsDir)) ? [] : null;
    }

    try {
      const info = await handle.stat();
      let journal = journals.get(sessionId);
      // Файл короче прочитанного — журнал переписали, читаем его заново.
      if (journal === undefined || info.size < journal.offset) {
        journal = { offset: 0, tail: Buffer.alloc(0), events: [] };
        journals.set(sessionId, journal);
      }
      if (info.size === journal.offset) return journal.events;

      const chunk = Buffer.alloc(info.size - journal.offset);
      const { bytesRead } = await handle.read(chunk, 0, chunk.length, journal.offset);
      journal.offset += bytesRead;

      const data = Buffer.concat([journal.tail, chunk.subarray(0, bytesRead)]);
      const cut = data.lastIndexOf(NEWLINE);
      journal.tail = cut === -1 ? data : data.subarray(cut + 1);
      if (cut === -1) return journal.events;

      const at = info.mtime.toISOString();
      const fresh: EventRecord[] = [];
      for (const line of data.subarray(0, cut).toString('utf8').split('\n')) {
        if (line.trim() === '') continue;
        const event = parseEvent(line, at, sessionFamily);
        if (event !== null) fresh.push(event);
      }
      // Новый массив только при новых событиях: выданный раньше не меняется, а без новых строк уходит прежний.
      if (fresh.length > 0) journal.events = [...journal.events, ...fresh];
      return journal.events;
    } finally {
      await handle.close();
    }
  };

  return {
    read(sessionId) {
      const previous = queues.get(sessionId) ?? Promise.resolve();
      const next = previous.then(
        () => readOnce(sessionId),
        () => readOnce(sessionId),
      );
      queues.set(sessionId, next);
      const forget = (): void => {
        if (queues.get(sessionId) === next) queues.delete(sessionId);
      };
      next.then(forget, forget);
      return next;
    },
  };
}

export interface WatchEventsOptions {
  /** Хук дописывает строку не за одну файловую операцию — склеиваем всплеск. */
  debounceMs?: number;
  onError?: (error: unknown) => void;
}

export interface EventsWatcher {
  close(): void;
}

/**
 * Следит за каталогом журналов работы и на каждое изменение называет сессию,
 * чей журнал вырос. Каталог плоский: `<session-id>.jsonl` и ничего больше.
 *
 * Склейка короткая: событий мало, а точка состояния должна успевать за агентом.
 */
export function watchEvents(
  eventsDir: string,
  onSession: (sessionId: string) => void,
  { debounceMs = 100, onError }: WatchEventsOptions = {},
): EventsWatcher {
  const timers = new Map<string, NodeJS.Timeout>();
  let watcher: FSWatcher | null = null;
  let closed = false;

  const schedule = (sessionId: string): void => {
    const pending = timers.get(sessionId);
    if (pending) clearTimeout(pending);
    timers.set(
      sessionId,
      setTimeout(() => {
        timers.delete(sessionId);
        if (!closed) onSession(sessionId);
      }, debounceMs),
    );
  };

  try {
    watcher = watch(eventsDir, (_event, name) => {
      if (name === null) return;
      const file = name.toString();
      if (!file.endsWith('.jsonl')) return;
      schedule(path.basename(file, '.jsonl'));
    });
    watcher.on('error', (error) => onError?.(error));
  } catch (error) {
    // Каталога может не быть: старый Claude Code без `--settings` его не заводит.
    onError?.(error);
  }

  return {
    close(): void {
      closed = true;
      for (const timer of timers.values()) clearTimeout(timer);
      timers.clear();
      watcher?.close();
    },
  };
}
