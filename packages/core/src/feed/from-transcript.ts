/**
 * Лента из журнала сессии Claude Code (план 2026-10-01, Task 1, пункт 3): история для сессии, чьих
 * событий хост не видел (хост перезапущен, сессия возобновлена). Текст по мере вывода журнал не
 * хранит, зато в нём есть вызовы, результаты и диффы. Тот же разбор читает журнал субагента
 * (`<сессия>/subagents/agent-<id>.jsonl`, записи с `isSidechain: true`) для раскрытой карточки.
 *
 * Формат журнала недокументирован: общие поля берёт `adapterV1`, здесь — только содержимое реплик.
 */

import { adapterV1 } from '../adapter-v1.js';
import type { RawRecord } from '../jsonl.js';
import { isRecord, textOf } from '../work/events.js';
import { hasImageRef, hasStashedImage } from './images.js';
import {
  FeedDraft,
  agentByToolUse,
  applyAgentResponse,
  applyTaskNotification,
  closeAgents,
  closeByNotification,
  blocksText,
  emptyFeedState,
  finishAgent,
  finishTool,
  mainTool,
  newAgent,
  newText,
  newTool,
  parseTaskNotification,
  putMail,
} from './reduce.js';
import { mailFromInline } from './mail.js';
import { insertJournalMail, mailJournalIndex, type MailJournalEntry } from './mail-seed.js';
import type { FeedError, FeedMail, FeedState, FeedTool, FeedToolStatus } from './types.js';

const AGENT_TOOLS = new Set(['Agent', 'Task']);
/** Запись прерывания: «[Request interrupted by user]», «… for tool use]». */
const INTERRUPTED = '[Request interrupted by user';
/** `toolUseResult` вызова, отклонённого в диалоге разрешения. */
const REJECTED = 'User rejected tool use';
/** Служебные вставки слеш-команд: вывод и пояснение — не реплика человека. */
const LOCAL_COMMAND = /^\s*<local-command-(stdout|stderr|caveat)>/;
const COMMAND_NAME = /<command-name>([\s\S]*?)<\/command-name>/;
const COMMAND_ARGS = /<command-args>([\s\S]*?)<\/command-args>/;

/** Claude Code logs retries without emitting a MessageDisplay or StopFailure hook. */
export function retryFromTranscript(raw: RawRecord): FeedError | null {
  if (raw['type'] !== 'system' || raw['subtype'] !== 'api_error' || raw['isSidechain'] === true) return null;
  const at = textOf(raw['timestamp']);
  const delayMs = raw['retryInMs'];
  const attempt = raw['retryAttempt'];
  const maxAttempts = raw['maxRetries'];
  if (
    at === null || !Number.isFinite(Date.parse(at)) ||
    typeof delayMs !== 'number' || !Number.isFinite(delayMs) || delayMs < 0 ||
    typeof attempt !== 'number' || !Number.isSafeInteger(attempt) || attempt < 1 ||
    typeof maxAttempts !== 'number' || !Number.isSafeInteger(maxAttempts) || maxAttempts < attempt
  ) return null;
  const error = isRecord(raw['error']) ? raw['error'] : null;
  const message = textOf(error?.['formatted']) ?? textOf(error?.['message']) ?? textOf(raw['error']);
  const status = error?.['status'];
  return {
    id: `retry:${textOf(raw['uuid']) ?? `${at}:${attempt}`}`,
    at,
    kind: 'error',
    error: typeof status === 'number' && Number.isInteger(status) ? String(status) : 'api_error',
    message,
    retry: { delayMs, attempt, maxAttempts },
  };
}

/**
 * Время записи прерывания человеком («[Request interrupted by user…]» — реплика пользователя в журнале);
 * `null` — запись не о прерывании. Живая лента узнаёт Esc только так: `Stop` при прерывании не
 * приходит (решение 5), и хост читает хвост журнала по его изменению.
 */
export function interruptedAt(raw: RawRecord): string | null {
  if (raw['type'] !== 'user' || typeof raw['timestamp'] !== 'string') return null;
  const message = isRecord(raw['message']) ? raw['message'] : null;
  const content = message?.['content'];
  const texts: string[] = [];
  if (typeof content === 'string') texts.push(content);
  else if (Array.isArray(content)) {
    for (const block of content) {
      if (isRecord(block) && block['type'] === 'text' && typeof block['text'] === 'string') texts.push(block['text']);
    }
  }
  return texts.some((text) => text.startsWith(INTERRUPTED)) ? raw['timestamp'] : null;
}

/** Реплика человека: промпт, слеш-команда, пробуждение субагентом или прерывание. */
function onUserText(draft: FeedDraft, text: string, images: number, at: string): void {
  if (text.startsWith(INTERRUPTED)) {
    for (const tool of draft.filter(
      (item): item is FeedTool => item.kind === 'tool' && item.agentId === undefined,
    )) {
      if (tool.status === 'running') draft.put({ ...tool, status: 'rejected', endedAt: at });
    }
    closeAgents(draft, at, 'failed', (agent) => !agent.background);
    // Прерванный ход кончается чертой `interrupted`: записи конца хода у него нет, и без черты
    // окно считало бы ход идущим (Stop, Queue). Длительность журнал не даёт.
    draft.put({ id: draft.nextId('turn'), at, kind: 'turn', durationMs: null, interrupted: true });
    return;
  }
  const note = parseTaskNotification(text);
  if (note !== null) {
    applyTaskNotification(draft, note, at);
    return;
  }
  if (LOCAL_COMMAND.test(text)) return;
  const command = COMMAND_NAME.exec(text);
  if (command !== null) {
    const args = COMMAND_ARGS.exec(text)?.[1]?.trim() ?? '';
    const name = command[1]?.trim() ?? '';
    draft.put({
      id: draft.nextId('prompt'),
      at,
      kind: 'prompt',
      text: args === '' ? name : `${name} ${args}`,
      images,
    });
    return;
  }
  draft.put({ id: draft.nextId('prompt'), at, kind: 'prompt', text, images });
}

/**
 * Что идёт в сводку вызова: блоки с картинкой после `stashFeedImages` — массив или объект из
 * `toolUseResult`, а нет там — `content`; без картинок — `toolUseResult` записи, а не объект — текст
 * блоков `content` для модели. Картинка стоит в записи дважды, и берётся та половина, где есть настоящая
 * ссылка: у Read в некоторых версиях Claude Code `toolUseResult.file.base64` пуст, байты лежат только в
 * `content`, и пустая половина после хоста — пометка «выброшена». Нет ссылки нигде — пометки: сначала
 * `toolUseResult`, потом `content`.
 */
function responseOf(toolUseResult: unknown, content: unknown): unknown {
  if (hasImageRef(toolUseResult)) return toolUseResult;
  if (hasImageRef(content)) return content;
  if (hasStashedImage(toolUseResult)) return toolUseResult;
  if (hasStashedImage(content)) return content;
  return isRecord(toolUseResult) ? toolUseResult : (blocksText(content) ?? toolUseResult);
}

/** `tool_result` закрывает вызов: результат — `toolUseResult` записи, а нет его — текст для модели. */
function onToolResult(
  draft: FeedDraft,
  block: Record<string, unknown>,
  toolUseResult: unknown,
  at: string,
  mail: boolean,
): void {
  const toolUseId = textOf(block['tool_use_id']);
  if (toolUseId === null) return;
  const isError = block['is_error'] === true;

  const agent = agentByToolUse(draft, toolUseId);
  if (agent !== undefined) {
    draft.put(
      isError ? finishAgent(agent, 'failed', at) : applyAgentResponse(agent, toolUseResult, at),
    );
    return;
  }
  const tool = mainTool(draft, toolUseId);
  if (tool === undefined) return;
  const rejected = typeof toolUseResult === 'string' && toolUseResult.startsWith(REJECTED);
  const status: FeedToolStatus = rejected ? 'rejected' : isError ? 'failed' : 'done';
  const finished = finishTool(tool, status, responseOf(toolUseResult, block['content']), at);
  draft.put(finished);
  if (mail) putMail(draft, finished);
}

/**
 * Конец агента, пришедший посреди хода: `queued_command` с уведомлением или напоминание о законченных агентах
 * (уведомление после преамбулы). Карточка закрывается без `notice` — живая лента его тоже не показывает.
 */
function onAgentAttachment(draft: FeedDraft, attachment: unknown, at: string): void {
  if (!isRecord(attachment)) return;
  let text: unknown;
  if (attachment['type'] === 'queued_command' && attachment['commandMode'] === 'task-notification') {
    text = attachment['prompt'];
  } else if (attachment['type'] === 'critical_system_reminder' && attachment['finishedAgents'] === true) {
    text = attachment['content'];
  }
  if (typeof text !== 'string') return;
  for (const [block] of text.matchAll(/<task-notification>[\s\S]*?<\/task-notification>/g)) {
    const note = parseTaskNotification(block);
    if (note !== null) closeByNotification(draft, note, at);
  }
}

/** Контекст хука `UserPromptSubmit` с письмами хоста; прочие вложения (SessionStart и др.) в ленту не идут. */
function onAttachment(draft: FeedDraft, attachment: unknown, at: string, journal: ReadonlyMap<string, FeedMail>): void {
  if (!isRecord(attachment) || attachment['type'] !== 'hook_additional_context' || attachment['hookEvent'] !== 'UserPromptSubmit') return;
  const content = attachment['content'];
  for (const text of Array.isArray(content) ? content : []) {
    const parsed = typeof text === 'string' ? mailFromInline(text, at) : null;
    if (parsed !== null) draft.put(journal.get(parsed.id) ?? parsed);
  }
}

function onUser(draft: FeedDraft, raw: RawRecord, content: unknown, at: string, mail: boolean): void {
  if (typeof content === 'string') {
    onUserText(draft, content, 0, at);
    return;
  }
  if (!Array.isArray(content)) return;
  const texts: string[] = [];
  let images = 0;
  for (const block of content) {
    if (!isRecord(block)) continue;
    if (block['type'] === 'tool_result') onToolResult(draft, block, raw['toolUseResult'], at, mail);
    else if (block['type'] === 'image') images += 1;
    else if (block['type'] === 'text' && typeof block['text'] === 'string')
      texts.push(block['text']);
  }
  if (texts.length > 0 || images > 0) onUserText(draft, texts.join('\n'), images, at);
}

function onAssistant(
  draft: FeedDraft,
  raw: RawRecord,
  uuid: string,
  messageId: string | null,
  content: unknown,
  at: string,
): void {
  if (raw['isApiErrorMessage'] === true) {
    draft.put({
      id: draft.nextId('error'),
      at,
      kind: 'error',
      error: textOf(raw['error']) ?? 'api_error',
      message: blocksText(content),
    });
    return;
  }
  if (typeof content === 'string') {
    if (content !== '') draft.put(newText(`text:${uuid}`, at, messageId, content, false));
    return;
  }
  if (!Array.isArray(content)) return;
  content.forEach((block, index) => {
    if (!isRecord(block)) return;
    if (block['type'] === 'text' && typeof block['text'] === 'string' && block['text'] !== '') {
      draft.put(newText(`text:${uuid}:${index}`, at, messageId, block['text'], false));
    } else if (block['type'] === 'tool_use') {
      const toolUseId = textOf(block['id']);
      const name = textOf(block['name']);
      if (toolUseId === null || name === null) return;
      const input = isRecord(block['input']) ? block['input'] : {};
      draft.put(
        AGENT_TOOLS.has(name)
          ? newAgent(toolUseId, input, at)
          : newTool(toolUseId, name, input, at, null),
      );
    }
    // `thinking` в v1 не показываем: по мере вывода его нет (решение 3).
  });
}

/** Время записи без `timestamp`, если до неё не было ни одной записи со временем. */
const EPOCH = new Date(0).toISOString();

export interface FeedFromTranscriptOptions {
  /** Сколько последних элементов вернуть; нет — все. */
  limit?: number;
  /**
   * Чей это журнал: сессии (`root`, по умолчанию) или субагента (`child`). Письма в ленту субагента не идут:
   * их вызовы почты — не доставка этой сессии.
   */
  context?: 'root' | 'child';
  /**
   * Журнал почты Parley сессии (`mail/<сессия>.jsonl`): доставки вместе с указателем. Записи `attachment` журнала
   * Claude лишь указывают место, содержимое и время берутся отсюда; доставки без такой записи встают после указателя.
   * Только для `root`.
   */
  mailJournal?: readonly MailJournalEntry[];
}

/**
 * Лента из записей журнала (`readJsonlRecords`) в порядке файла. Результат — состояние редьюсера:
 * живые события хуков продолжают его через `applyHookEvent`. Запись без времени получает время
 * предыдущей.
 */
export function feedFromTranscript(
  records: Iterable<RawRecord>,
  { limit, context = 'root', mailJournal }: FeedFromTranscriptOptions = {},
): FeedState {
  const mail = context === 'root';
  const journal = mail ? mailJournalIndex(mailJournal) : new Map<string, FeedMail>();
  const draft = new FeedDraft(emptyFeedState());
  let seq = 0;
  let at = EPOCH;
  for (const raw of records) {
    const record = adapterV1.toSessionRecord(raw);
    at = record.timestamp ?? at;
    seq += 1;
    const uuid = record.uuid ?? `#${seq}`;
    const message = isRecord(raw['message']) ? raw['message'] : null;

    if (record.type === 'user') {
      // Сводка сжатия — запись CLI, а не реплика: живая лента её не получает (`UserPromptSubmit` для неё нет).
      if (!record.isMeta && raw['isCompactSummary'] !== true) onUser(draft, raw, message?.['content'], at, mail);
    } else if (record.type === 'assistant') {
      onAssistant(draft, raw, uuid, record.messageId, message?.['content'], at);
    } else if (record.type === 'system' && raw['subtype'] === 'api_error') {
      const retry = retryFromTranscript(raw);
      if (retry !== null) draft.put(retry);
    } else if (record.type === 'system' && raw['subtype'] === 'turn_duration') {
      const duration = raw['durationMs'];
      const durationMs = typeof duration === 'number' ? duration : null;
      const last = draft.items.at(-1);
      // Длительность после прерывания (Esc, отказ в диалоге): черта `interrupted` уже стоит — дописать
      // ей длительность, а не ставить вторую.
      if (last !== undefined && last.kind === 'turn' && last.interrupted === true && last.durationMs === null) {
        draft.put({ ...last, durationMs });
      } else {
        draft.put({ id: `turn:${uuid}`, at, kind: 'turn', durationMs });
      }
    } else if (record.type === 'attachment') {
      onAgentAttachment(draft, raw['attachment'], at);
      if (mail) onAttachment(draft, raw['attachment'], at, journal);
    } else if (record.type === 'permission-mode') {
      const mode = raw['permissionMode'];
      if (typeof mode === 'string' && mode !== '') draft.permissionMode = mode;
    }
    // `queue-operation`, `mode`, заголовки и прочее служебное в ленту не идут.
  }
  let state = draft.done().state;
  if (journal.size > 0) state = { ...state, items: insertJournalMail(state.items, journal) };
  return limit === undefined || state.items.length <= limit
    ? state
    : { ...state, items: state.items.slice(state.items.length - limit) };
}
