/**
 * Журнал событий сессии общей песочницы `own` из её HTTP-хуков (Р8 спеки `2026-12-11-own-sandbox-design.md`, задача 12.4).
 *
 * У прежнего пути строку в `events/<id>.jsonl` пишет командный хук `cat >>` в процессе CLI (`HOOK_COMMAND`). Под общей
 * песочницей журнал вне копии и `state`, писать туда процессу нельзя; поэтому хост, приняв событие HTTP-хуком по токену
 * запуска, сам дописывает ту же строку. Свёртка активности (`activityOf`) читает журнал как прежде — вопрос (`need`),
 * разрешение, конец хода и `StopFailure` доходят до доски и останавливают запуск `own` тем же путём.
 */

import { appendFile, stat } from 'node:fs/promises';
import path from 'node:path';
import { JOURNAL_HOOK_EVENTS, workPaths } from '@parley/core';
import { refKey, type SessionRef } from '@parley/protocol';

const JOURNAL_EVENTS: ReadonlySet<string> = new Set(JOURNAL_HOOK_EVENTS);

/**
 * Пределы журнала (находка №8 проверки этапа 12): тело хука пишет агент, приёмник берёт до 16 МиБ на запрос, а журнал
 * лежит вне песочницы. Строка — до 64 КиБ: длинные строковые поля обрезаются; файл сессии — до 16 МиБ: дальше строки
 * не дописываются, хост один раз предупреждает в своём журнале.
 */
export const HOOK_JOURNAL_LINE_MAX = 64 * 1024;
export const HOOK_JOURNAL_FILE_MAX = 16 * 1024 * 1024;
/** До скольких символов обрезается длинная строка тела; после обрезки — отметка. */
const FIELD_MAX = 4096;
const TRUNCATED = '…[truncated by Parley]';
/** Поля `tool_input`, которые читает свёртка активности (`events.ts`): остаются и в урезанной строке. */
const TOOL_INPUT_KEEP = ['command', 'file_path', 'notebook_path'];
/** Поля события, которые читает свёртка: в урезанной строке занимают место первыми. */
const FIELDS_FIRST = ['hook_event_name', 'session_id', 'notification_type', 'tool_name', 'source', 'error', 'agent_id', 'agent_type', 'message'];

const cut = (value: string, max: number): string => (value.length > max ? `${value.slice(0, max)}${TRUNCATED}` : value);

function truncated(value: unknown, max: number): unknown {
  if (typeof value === 'string') return cut(value, max);
  if (Array.isArray(value)) return value.map(item => truncated(item, max));
  if (typeof value === 'object' && value !== null) return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, truncated(item, max)]));
  return value;
}

/**
 * Строка журнала не длиннее `HOOK_JOURNAL_LINE_MAX`: сначала обрезаются длинные строки; если и так много — остаются поля
 * верхнего уровня без вложенных (строки до 1 КиБ) и нужные свёртке поля `tool_input` — сколько войдёт в предел в байтах:
 * символ в JSON занимает до шести.
 */
export function journalLine(body: Record<string, unknown>): string {
  const line = `${JSON.stringify(body)}\n`;
  if (Buffer.byteLength(line, 'utf8') <= HOOK_JOURNAL_LINE_MAX) return line;
  const shorter = `${JSON.stringify(truncated(body, FIELD_MAX))}\n`;
  if (Buffer.byteLength(shorter, 'utf8') <= HOOK_JOURNAL_LINE_MAX) return shorter;
  const input = body['tool_input'];
  const tool = typeof input === 'object' && input !== null && !Array.isArray(input)
    ? Object.fromEntries(TOOL_INPUT_KEEP.flatMap(key => {
        const value = (input as Record<string, unknown>)[key];
        return typeof value === 'string' ? [[key, cut(value, 1024)]] : [];
      }))
    : undefined;
  const order = (key: string): number => (FIELDS_FIRST.includes(key) ? 0 : 1);
  const kept: Record<string, unknown> = {};
  let left = HOOK_JOURNAL_LINE_MAX - 3; // скобки и перевод строки
  const keep = (key: string, value: unknown): void => {
    const size = Buffer.byteLength(`${JSON.stringify({ [key]: value })},`, 'utf8') - 2;
    if (size <= left) { kept[key] = value; left -= size; }
  };
  const scalars = Object.entries(body).filter(([, value]) => typeof value !== 'object' || value === null).sort(([a], [b]) => order(a) - order(b));
  for (const [key, value] of scalars.slice(0, FIELDS_FIRST.length)) keep(cut(key, 128), typeof value === 'string' ? cut(value, 1024) : value);
  if (tool !== undefined) keep('tool_input', tool);
  for (const [key, value] of scalars.slice(FIELDS_FIRST.length, 64)) keep(cut(key, 128), typeof value === 'string' ? cut(value, 1024) : value);
  return `${JSON.stringify(kept)}\n`;
}

export interface HookJournal {
  /** Дописать событие хука в журнал сессии, если оно из журнальных; строки одной сессии — по порядку прихода. */
  append(ref: SessionRef, body: Record<string, unknown>): Promise<void>;
}

export interface HookJournalOptions {
  /** Файл сессии дошёл до предела: дальше строки не пишутся. Зовётся один раз на сессию. */
  onLimit?: (ref: SessionRef, size: number) => void;
  /** Подмена пределов для тестов. */
  fileMax?: number;
}

export function createHookJournal(onError: (ref: SessionRef, error: unknown) => void = () => {}, options: HookJournalOptions = {}): HookJournal {
  const fileMax = options.fileMax ?? HOOK_JOURNAL_FILE_MAX;
  const queues = new Map<string, Promise<void>>();
  /** Размер файла сессии, известный хосту (первый раз — `stat`), и сессии, о пределе которых уже предупредили. */
  const sizes = new Map<string, number>();
  const warned = new Set<string>();
  return {
    append(ref, body) {
      const event = body['hook_event_name'];
      if (typeof event !== 'string' || !JOURNAL_EVENTS.has(event)) return Promise.resolve();
      // Каталог не создаём (как `permissionAnswered`): его создаёт запись файла настроек, а отсутствие — признак сессии без хуков.
      const file = path.join(workPaths(ref.projectPath, ref.workId).events, `${ref.sessionId}.jsonl`);
      const line = journalLine(body);
      const bytes = Buffer.byteLength(line, 'utf8');
      const key = refKey(ref);
      const next = (queues.get(key) ?? Promise.resolve())
        .then(async () => {
          // Предел достигнут — журнал сессии закрыт до конца: короткие строки после длинной тоже не пишутся.
          if (warned.has(key)) return;
          const size = sizes.get(key) ?? await stat(file).then(info => info.size, () => 0);
          if (size + bytes > fileMax) {
            sizes.set(key, size);
            if (!warned.has(key)) { warned.add(key); options.onLimit?.(ref, size); }
            return;
          }
          await appendFile(file, line, 'utf8');
          sizes.set(key, size + bytes);
        })
        .catch((error: unknown) => onError(ref, error));
      queues.set(key, next);
      void next.finally(() => { if (queues.get(key) === next) queues.delete(key); });
      return next;
    },
  };
}
