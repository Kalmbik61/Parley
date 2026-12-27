/** Строки диспетчера на карточке: чистые функции от записи и времени; тексты — каталог `S.board.dispatch`. */
import type { DispatchReason, WindowWorkMap } from '@parley/core';
import type { DispatchView, ProgressLine } from '@parley/protocol';
import { S } from '../../shared/strings.js';
import { relativeTimeAgo } from '../lib/relative-time.js';

/** Копии `ATTEMPTS_MAX` и `BOARD_RETRIES_MAX` ядра: окно не тянет корень `@parley/core`; тест сверяет значения. */
export const ATTEMPTS_MAX = 3;
export const RETRIES_MAX = 5;
/**
 * Копия `OWN_NOTHING_CHANGED` ядра: с неё начинается `detail` записи `own`, захват которой не нашёл изменений (дальше может
 * идти число пропущенных вложенных репозиториев, `ownCaptureDetail`).
 */
export const OWN_NOTHING_CHANGED = 'Nothing changed';
const LIVE = new Set<DispatchView['state']>(['waiting', 'starting', 'running', 'needs-you', 'returning', 'capturing']);
const ENDED = new Set<DispatchView['state']>(['failed', 'expired', 'cancelled']);

/**
 * Живая запись агента `own` (Р10, «Любой вопрос — это остановка»): человек её не открывает — только «Stop». Иначе он ответил бы
 * на вопрос, который хост ещё не успел превратить в остановку.
 */
export const isOwnLive = (row: DispatchView | null | undefined): boolean => row != null && row.agent?.mode === 'own' && LIVE.has(row.state);

/** Итог `own` (задача 11.4): ветка в проекте, ссылка `refs/parley/…`, когда ветка уже была, или «ничего не изменилось». */
export type OwnResult =
  | { kind: 'branch' | 'kept'; name: string; files: number }
  | { kind: 'nothing' };

export function ownResult(row: DispatchView | null | undefined): OwnResult | null {
  if (row == null || row.state !== 'done' || row.agent?.mode !== 'own') return null;
  if (row.branch != null && row.branch !== '') {
    return { kind: row.reason === 'branch-exists' ? 'kept' : 'branch', name: row.branch, files: row.filesChanged ?? 0 };
  }
  return row.detail.startsWith(OWN_NOTHING_CHANGED) ? { kind: 'nothing' } : null;
}

/** Число вложенных репозиториев, которые захват `own` не взял в ветку: его пишет в `detail` `ownCaptureDetail` ядра. */
export function ownSkippedRepositories(row: DispatchView): number {
  const match = row.agent?.mode === 'own' ? /Skipped (\d+) nested git repositor/.exec(row.detail) : null;
  return match === null ? 0 : Number(match[1]);
}

/** Итог, только если последняя завершённая запись карточки принадлежит агенту. */
export function cardAgentOutcome(rows: readonly DispatchView[], cardId: string | null): DispatchView | null {
  const latest = rows.reduce<DispatchView | null>((best, row) =>
    row.cardId === cardId && (ENDED.has(row.state) || row.state === 'done') &&
      (best === null || row.updatedAt > best.updatedAt) ? row : best, null);
  return latest?.agent != null ? latest : null;
}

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

export const providerName = (id: string): string => (id === '' ? id : id.charAt(0).toUpperCase() + id.slice(1));

export function countdown(startAt: string, now: Date): string {
  const seconds = Math.max(0, Math.ceil((Date.parse(startAt) - now.getTime()) / 1000));
  return `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, '0')}`;
}

export function countdownProgress(row: DispatchView, now: Date): number {
  const end = Date.parse(row.startAt);
  const start = Date.parse(row.reason === null ? row.createdAt : row.updatedAt);
  if (!Number.isFinite(end) || !Number.isFinite(start)) return 0;
  if (now.getTime() >= end) return 100;
  return end <= start ? 0 : Math.min(100, Math.max(0, Math.round(100 * (now.getTime() - start) / (end - start))));
}

function reasonText(row: DispatchView): string {
  const reason: DispatchReason | null = row.reason;
  if (reason === null) return row.detail;
  if (reason === 'limit-alive' || reason === 'previous-run-open') return row.detail === '' ? S.board.dispatch.reason[reason] : `${S.board.dispatch.reason[reason]}: ${row.detail}`;
  if (reason === 'reported-failed' || reason === 'capture-failed') return row.detail === '' ? S.board.dispatch.reason[reason] : `${S.board.dispatch.reason[reason]}: ${row.detail}`;
  // Причину словами знает хост (12.10): она точнее общей фразы по коду и уже на языке окна.
  if ((reason === 'start-failed' || reason === 'limit') && row.detail !== '') return row.detail;
  return S.board.dispatch.reason[reason];
}
/** Фраза перед следующим предложением: точка, если её ещё нет. */
const sentence = (text: string): string => (/[.!?…]$/.test(text) ? text : `${text}.`);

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

export function dispatchSession(row: DispatchView, map: WindowWorkMap | null) {
  if (row.runRef === null || map === null) return undefined;
  const [workId, sessionId, extra] = row.runRef.split('/');
  return workId === map.work.id && extra === undefined ? map.sessions.find(session => session.id === sessionId) : undefined;
}

interface AgentLive {
  needDetail?: string | null;
  category?: ProgressLine['category'] | null;
  /** Карточка из базы задач. */
  stored?: boolean;
}

const withDetail = (line: string, detail: string | null | undefined): string =>
  detail == null || detail.trim() === '' ? line : `${line} · ${detail.trim()}`;

/** Строка карточки под её колонкой; пустая — нечего сказать. */
export function dispatchLine(row: DispatchView, now: Date, map: WindowWorkMap | null, wait: RunWait = null, live: AgentLive = {}): string {
  const agent = row.agent != null;
  const strings = S.board.dispatch;
  const session = dispatchSession(row, map);
  switch (row.state) {
    case 'waiting': {
      // Запись ждёт с причиной, а срок впереди: хост уже не стартует, а пробует снова — «Next try in», не «Starts in».
      const retry = row.reason !== null && Date.parse(row.startAt) > now.getTime();
      if (agent) return (retry ? strings.agentNextTry : strings.agentStartsIn)(countdown(row.startAt, now));
      return (retry ? S.board.dispatch.nextTry : S.board.dispatch.startsIn)(countdown(row.startAt, now), roleName(row), providerName(row.provider));
    }
    case 'starting': return S.board.dispatch.starting;
    case 'running': {
      if (agent) {
        if (wait !== null) return withDetail(strings.agentWaiting, live.needDetail);
        if (session?.lifecycle === 'pending') return strings.queued;
        const start = Date.parse(session?.startedAt ?? row.startAt);
        const working = withDetail(strings.agentWorking,
          Number.isFinite(start) ? strings.agentElapsed(Math.max(0, Math.floor((now.getTime() - start) / 1000))) : null);
        return withDetail(working, live.category == null ? null : strings.agentStep[live.category]);
      }
      if (wait === 'asks') return S.board.dispatch.waitsFor(S.board.dispatch.asksYou);
      if (wait === 'consent') return S.board.dispatch.waitsFor(S.board.dispatch.needsConsent);
      if (wait === 'plan') return S.board.dispatch.waitsFor(S.board.dispatch.roomPlan);
      if (wait === 'decision') return S.board.dispatch.waitsFor(S.board.dispatch.roomDecision);
      return session?.lifecycle === 'pending' ? S.board.dispatch.queued : S.board.dispatch.fromBoard(row.attempts, ATTEMPTS_MAX);
    }
    case 'needs-you':
      if (agent) return withDetail(strings.agentWaiting, live.needDetail);
      if (row.reason === 'silent' && row.detail === 'workspace-unreadable') return S.board.dispatch.waitsFor(S.board.dispatch.workUnreadable);
      return row.reason === 'silent' ? S.board.dispatch.noActivity : S.board.dispatch.waitsFor(reasonText(row));
    case 'returning':
      // Остановка не выходит дольше минуты: хост называет причину и сессию своими словами.
      if (row.held !== undefined) return row.held;
      // Карточку в базе хост держит, пока процесс не закроется, и освобождает сам.
      if (live.stored === true) return row.reason === null ? S.board.dispatch.stopping : `${sentence(reasonText(row))} ${S.board.dispatch.stopping}`;
      return S.board.dispatch.failed(`${sentence(reasonText(row))} ${S.board.dispatch.returnFailed}`);
    // Агент `own` сдал работу: хост собирает копию в ветку (задача 11.4); строку ветки показывает `BranchLine`.
    case 'capturing': return strings.capturing;
    case 'failed':
      if (row.reason === 'return-failed') return S.board.dispatch.failed(`${row.detail === '' ? '' : `${returnCause(row.detail)}. `}${S.board.dispatch.returnFailed}`);
      if (row.reason === 'retries-used') return `${S.board.dispatch.failedAfterTries(RETRIES_MAX, retriesCause(row))}${attempt(row)}`;
      if (row.reason === 'attempts-used') return S.board.dispatch.attemptsUsed(ATTEMPTS_MAX);
      // Комната в архиве — строка спеки этапа 2 слово в слово, без номера попытки.
      if (row.reason === 'room-archived') return S.board.dispatch.failed(reasonText(row));
      return `${S.board.dispatch.failed(reasonText(row))}${attempt(row)}`;
    case 'expired': return S.board.dispatch.notStarted(reasonText(row));
    case 'cancelled': return agent && row.reason === null ? strings.agentCancelled : strings.cancelled(reasonText(row));
    case 'done': {
      if (!agent) return '';
      const done = withDetail(strings.agentDone, session?.summary);
      const skipped = ownSkippedRepositories(row);
      return skipped > 0 ? `${done} · ${strings.skippedRepositories(skipped)}` : done;
    }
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
