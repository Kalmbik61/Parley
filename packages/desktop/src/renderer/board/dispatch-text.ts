/** Строки диспетчера на карточке: чистые функции от записи и времени; тексты — каталог `S.board.dispatch`. */
import type { DispatchReason, WindowWorkMap } from '@parley/core';
import type { DispatchView } from '@parley/protocol';
import { S } from '../../shared/strings.js';
import { relativeTimeAgo } from '../lib/relative-time.js';

/** Копии `ATTEMPTS_MAX` и `BOARD_RETRIES_MAX` ядра: окно не тянет корень `@parley/core`; тест сверяет значения. */
export const ATTEMPTS_MAX = 3;
export const RETRIES_MAX = 5;
const LIVE = new Set<DispatchView['state']>(['waiting', 'starting', 'running', 'needs-you', 'returning']);
const ENDED = new Set<DispatchView['state']>(['failed', 'expired', 'cancelled']);

/** Живая запись карточки и последняя законченная с причиной (для строки «Failed…»). */
export function cardDispatch(rows: readonly DispatchView[], cardId: string | null): { alive: DispatchView | null; last: DispatchView | null } {
  if (cardId === null) return { alive: null, last: null };
  const mine = rows.filter(row => row.cardId === cardId);
  const alive = mine.find(row => LIVE.has(row.state)) ?? null;
  const ended = mine.filter(row => ENDED.has(row.state) && (row.state !== 'cancelled' || row.reason !== null));
  const last = ended.reduce<DispatchView | null>((best, row) => (best === null || row.updatedAt > best.updatedAt ? row : best), null);
  return { alive, last };
}

/** Имя роли для глаз: `builtin:executor` → `Executor`, `parley:my-role` → `My-role`. */
export function roleName(row: DispatchView): string {
  const raw = row.target.kind === 'role' ? row.target.role : row.target.recipeId;
  const name = raw.slice(raw.indexOf(':') + 1);
  return name === '' ? raw : name.charAt(0).toUpperCase() + name.slice(1);
}

const providerName = (id: string): string => (id === '' ? id : id.charAt(0).toUpperCase() + id.slice(1));

export function countdown(startAt: string, now: Date): string {
  const seconds = Math.max(0, Math.ceil((Date.parse(startAt) - now.getTime()) / 1000));
  return `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, '0')}`;
}

function reasonText(row: DispatchView): string {
  const reason: DispatchReason | null = row.reason;
  if (reason === null) return row.detail;
  if (reason === 'limit-alive' || reason === 'previous-run-open') return row.detail === '' ? S.board.dispatch.reason[reason] : `${S.board.dispatch.reason[reason]}: ${row.detail}`;
  if (reason === 'reported-failed') return row.detail === '' ? S.board.dispatch.reason[reason] : `${S.board.dispatch.reason[reason]}: ${row.detail}`;
  return S.board.dispatch.reason[reason];
}

const isReason = (code: string): boolean => Object.prototype.hasOwnProperty.call(S.board.dispatch.reason, code);

/** Причина повторов: код из `detail` → фраза; `limit-work` читается как «бюджет так и остался заполненным», неизвестное и пустое — как есть или общая фраза. */
function retriesCause(row: DispatchView): string {
  const code = row.detail;
  if (code === 'limit-work') return S.board.dispatch.stayedFull;
  if (isReason(code)) return S.board.dispatch.reason[code as DispatchReason];
  return code === '' ? S.board.dispatch.reason['retries-used'] : code;
}

/** Причина возврата у `return-failed`: код причины в `detail`; неизвестное печатается как есть. */
function returnCause(code: string): string {
  return isReason(code) ? S.board.dispatch.reason[code as DispatchReason] : code;
}

/** Чего ждёт живая сессия записи `running`: спрашивает человека или запуск ждёт согласия (решает окно по живому состоянию). */
export type RunWait = 'asks' | 'consent' | 'plan' | 'decision' | null;

/** Номер попытки для строки: у записи без начатых попыток («Not started») суффикса нет. */
const attempt = (row: DispatchView): string => (row.attempts > 0 ? ` · ${S.board.dispatch.attemptOf(row.attempts, ATTEMPTS_MAX)}` : '');

/** Строка карточки под её колонкой; пустая — нечего сказать. `map` нужна, чтобы узнать, что сессия ещё ждёт слота машины. */
export function dispatchLine(row: DispatchView, now: Date, map: WindowWorkMap | null, wait: RunWait = null): string {
  switch (row.state) {
    case 'waiting': {
      // Запись ждёт с причиной, а срок впереди: хост уже не стартует, а пробует снова — «Next try in», не «Starts in».
      const retry = row.reason !== null && Date.parse(row.startAt) > now.getTime();
      return (retry ? S.board.dispatch.nextTry : S.board.dispatch.startsIn)(countdown(row.startAt, now), roleName(row), providerName(row.provider));
    }
    case 'starting': return S.board.dispatch.starting;
    case 'running': {
      const session = row.runRef === null || map === null ? undefined : map.sessions.find(item => item.id === row.runRef!.slice(row.runRef!.lastIndexOf('/') + 1));
      if (wait === 'asks') return S.board.dispatch.waitsFor(S.board.dispatch.asksYou);
      if (wait === 'consent') return S.board.dispatch.waitsFor(S.board.dispatch.needsConsent);
      if (wait === 'plan') return S.board.dispatch.waitsFor(S.board.dispatch.roomPlan);
      if (wait === 'decision') return S.board.dispatch.waitsFor(S.board.dispatch.roomDecision);
      return session?.lifecycle === 'pending' ? S.board.dispatch.queued : S.board.dispatch.fromBoard(row.attempts, ATTEMPTS_MAX);
    }
    case 'needs-you':
      if (row.reason === 'silent' && row.detail === 'workspace-unreadable') return S.board.dispatch.waitsFor(S.board.dispatch.workUnreadable);
      return row.reason === 'silent' ? S.board.dispatch.noActivity : S.board.dispatch.waitsFor(reasonText(row));
    case 'returning': return S.board.dispatch.failed(`${reasonText(row)}. ${S.board.dispatch.returnFailed}`);
    case 'failed':
      if (row.reason === 'return-failed') return S.board.dispatch.failed(`${row.detail === '' ? '' : `${returnCause(row.detail)}. `}${S.board.dispatch.returnFailed}`);
      if (row.reason === 'retries-used') return `${S.board.dispatch.failedAfterTries(RETRIES_MAX, retriesCause(row))}${attempt(row)}`;
      if (row.reason === 'attempts-used') return S.board.dispatch.attemptsUsed(ATTEMPTS_MAX);
      // Комната в архиве — строка спеки этапа 2 слово в слово, без номера попытки.
      if (row.reason === 'room-archived') return S.board.dispatch.failed(reasonText(row));
      return `${S.board.dispatch.failed(reasonText(row))}${attempt(row)}`;
    case 'expired': return S.board.dispatch.notStarted(reasonText(row));
    case 'cancelled': return S.board.dispatch.cancelled(reasonText(row));
    case 'done': return '';
  }
}

/** Строка «Waits: …» у ждущей записи: что мешает старту (пусто — ничего). */
export function waitLine(row: DispatchView): string {
  return row.state === 'waiting' && row.reason !== null ? S.board.dispatch.waits(reasonText(row)) : '';
}

/** История записей карточки для открытой карточки, старые сверху. */
export function dispatchHistory(rows: readonly DispatchView[], now: Date): string[] {
  const lines: string[] = [];
  for (const row of [...rows].sort((a, b) => a.createdAt.localeCompare(b.createdAt))) {
    if (row.trigger === 'delegate') lines.push(S.board.dispatch.history.delegated(roleName(row), relativeTimeAgo(row.createdAt, now)));
    if (row.label !== null && row.attempts > 0) lines.push(S.board.dispatch.history.started(row.attempts, row.label, relativeTimeAgo(row.startAt, now)));
    if (row.reason === 'done-without-card') lines.push(S.board.dispatch.history.reportedWithoutCard);
    else if (row.state === 'failed' || row.state === 'expired') {
      lines.push(S.board.dispatch.history.ended(Math.max(row.attempts, 1), reasonText(row), relativeTimeAgo(row.doneAt ?? row.updatedAt, now)));
    }
  }
  return lines;
}
