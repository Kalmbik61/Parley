import path from 'node:path';
import { BOARD_ATTEMPTS_MAX, SharedStateError, dbTaskProject, sharedProjectPaths, workDb } from '@parley/core';
import type { DispatchReason, DispatchRow } from '@parley/core';
import type { AppLocale } from '@parley/core/i18n';
import { dispatchView } from '@parley/protocol';
import type { BoardDispatchMethodName, DispatchView } from '@parley/protocol';
import type { BoardDispatcher } from '../board/dispatcher.js';
import { requestLocale, type AnyHandler, type Handler, type RequestInfo } from '../context.js';
import { CARD_READS, storedCardNumber, storedProject, writesTasks } from '../backlog/task-access.js';
import { knownMap } from '../backlog/take-card.js';
import { safeError } from './backlog.js';
import { HostError } from '../errors.js';
import { hostText, storedHostText } from '../host-text.js';
import { readBoardResultDiff } from './board-result-diff.js';

type LookupAgent = (stem: string) => NonNullable<DispatchView['agent']> | null;

export interface BoardDispatchMethodDeps {
  lookupAgent?: LookupAgent;
  dispatcher: Pick<BoardDispatcher, 'delegate' | 'startRule' | 'cancel' | 'startNow' | 'retry' | 'keepWaiting' | 'clear' | 'list'>;
  /** Запись по номеру для повтора и чтения сохранённого результата. */
  get(rowId: string): DispatchRow | null;
  log?(line: string): void;
}

/** Причины, чей `detail` карточка показывает словами (12.10): в них бывает собственная фраза Parley. */
const WORDED: ReadonlySet<DispatchReason | null> = new Set<DispatchReason>(['start-failed', 'limit', 'capture-failed']);

/**
 * Причина на языке окна: по ключу записи. Записи до 12.10 ключа не имеют, и фразу Parley в них от чужой не отличить —
 * английскую строку русское окно не получает, у него остаётся общая фраза по коду.
 */
export function detailFor(row: Pick<DispatchRow, 'detail' | 'detailText' | 'reason'>, locale: AppLocale | undefined): string {
  const text = storedHostText(row.detailText);
  if (text !== null) return text.in(locale).split('\n')[0]!.trim();
  return locale === 'ru' && WORDED.has(row.reason) ? '' : row.detail;
}

/** Явный список полей: внутренние счётчики наружу не уходят, а ответ проверяется той же схемой, что видит окно. */
function viewInput(row: DispatchRow, locale: AppLocale | undefined, lookupAgent?: LookupAgent): unknown {
  const role = row.target.kind === 'role' ? row.target.role : '';
  const prefix = 'parley:';
  const held = row.state === 'returning' ? storedHostText(row.returnTo?.stuck) : null;
  return {
    id: row.id, cardProjectPath: row.cardProjectPath, workProjectPath: row.workProjectPath, cardId: row.cardId, workId: row.workId,
    trigger: row.trigger, target: row.target, provider: row.provider, model: row.model, worktree: row.worktree,
    prompt: row.trigger === 'schedule' ? '' : row.prompt,
    state: row.state, reason: row.reason, detail: detailFor(row, locale), startAt: row.startAt, attempts: row.attempts, label: row.label,
    ...(role.startsWith(prefix) ? { agent: lookupAgent?.(role.slice(prefix.length)) ?? null } : {}),
    runRef: row.runRef, lastSeenAt: row.lastSeenAt, doneAt: row.doneAt, createdAt: row.createdAt, updatedAt: row.updatedAt,
    ...(held === null ? {} : { held: held.in(locale) }),
    // Итог агента `own` (задача 11.4): ветка и число файлов; путь копии, `base` и начало захвата — внутренние.
    branch: row.branch, filesChanged: row.filesChanged,
  };
}

export const dispatchViewOf = (row: DispatchRow, locale: AppLocale | undefined, lookupAgent?: LookupAgent): DispatchView =>
  dispatchView.parse(viewInput(row, locale, lookupAgent));

function absolute(projectPath: string): void {
  if (!path.isAbsolute(projectPath) || projectPath.includes('\0')) throw new HostError('bad_request', hostText('absoluteProjectPath'));
}

/** Канонический путь проекта карточки — тот же, что у методов бэклога (`sharedProjectPaths`). */
async function canonical(projectPath: string): Promise<string> {
  absolute(projectPath);
  try {
    return (await sharedProjectPaths(projectPath)).context.projectPath;
  } catch {
    throw new HostError('not_found', hostText('activeTargetWorkspace'));
  }
}

/** Работа запуска — известная и живая работа того же проекта, как у `takeCard`. */
export async function requireWork(cardProjectPath: string, { workProjectPath, workId }: { workProjectPath: string; workId: string }): Promise<void> {
  if (await canonical(workProjectPath) !== cardProjectPath) throw new HostError('bad_request', hostText('targetOtherProject'));
  const map = (await knownMap(workProjectPath, workId).catch(() => null))?.map;
  if (!map || map.work.status !== 'active') throw new HostError('not_found', hostText('activeTargetWorkspace'));
}

/** Отказ прежнему окну до обработчика, то есть до резерва: проект — из запроса или из записи, на которую он ссылается. */
async function requireAccess(params: { projectPath?: string; rowId?: string; cardId?: string }, request: RequestInfo, deps: BoardDispatchMethodDeps): Promise<void> {
  if (writesTasks(request)) return;
  if (params.projectPath !== undefined) {
    absolute(params.projectPath);
    try { await storedProject(params.projectPath, request); } catch (error) { throw safeError(error); }
    return;
  }
  // У записи путь уже общий: папка могла исчезнуть, а отменить запуск проекта в файлах прежнее окно вправе и тогда.
  const row = params.rowId === undefined ? null : deps.get(params.rowId);
  if (row ? dbTaskProject(workDb(), row.cardProjectPath) !== null : params.cardId !== undefined && storedCardNumber(params.cardId)) throw safeError(new SharedStateError('backlog-moved'));
}

export function createBoardDispatchHandlers(deps: BoardDispatchMethodDeps): Record<BoardDispatchMethodName, AnyHandler> {
  const { dispatcher } = deps;
  const answer = (row: DispatchRow | null, request: RequestInfo): DispatchView => {
    if (row === null) throw new HostError('not_found', hostText('boardRecordGone'));
    return dispatchViewOf(row, requestLocale(request), deps.lookupAgent);
  };

  const list: Handler<'board.dispatch.list'> = async ({ projectPath }, request) =>
    // Одна запись, не прошедшая схему, не прячет остальные: её пропускают и называют в журнале.
    dispatcher.list(await canonical(projectPath)).flatMap((row) => {
      const parsed = dispatchView.safeParse(viewInput(row, requestLocale(request), deps.lookupAgent));
      if (parsed.success) return [parsed.data];
      deps.log?.(`board dispatch: record ${row.id} does not fit the window schema and is left out of the list`);
      return [];
    });

  const delegate: Handler<'board.dispatch.delegate'> = async (params, request) => {
    const cardProjectPath = await canonical(params.projectPath);
    await requireWork(cardProjectPath, params);
    return dispatchViewOf(await dispatcher.delegate({
      cardProjectPath, workProjectPath: params.workProjectPath, cardId: params.cardId, workId: params.workId,
      target: params.target, provider: params.provider, model: params.model, worktree: params.worktree,
    }), requestLocale(request), deps.lookupAgent);
  };

  const startRule: Handler<'board.dispatch.startRule'> = async ({ cardId, projectPath }, request) => {
    if (projectPath !== undefined) absolute(projectPath);
    const row = await dispatcher.startRule(cardId, projectPath);
    if (!row) throw new HostError('conflict', hostText('boardNoColumnRule'));
    return dispatchViewOf(row, requestLocale(request), deps.lookupAgent);
  };

  const retry: Handler<'board.dispatch.retry'> = async ({ rowId }, request) => {
    const row = await dispatcher.retry(rowId);
    if (row === null) {
      const before = deps.get(rowId);
      if (before !== null && before.attempts >= BOARD_ATTEMPTS_MAX && ['failed', 'expired', 'cancelled'].includes(before.state)) {
        throw new HostError('conflict', hostText('boardAttemptsUsedRetry', { max: BOARD_ATTEMPTS_MAX }));
      }
    }
    return answer(row, request);
  };

  const handlers: Record<BoardDispatchMethodName, AnyHandler> = {
    'board.dispatch.list': list as AnyHandler,
    'board.dispatch.delegate': delegate as AnyHandler,
    'board.dispatch.cancel': (async ({ rowId }, request) => answer(dispatcher.cancel(rowId), request)) as Handler<'board.dispatch.cancel'> as AnyHandler,
    'board.dispatch.startNow': (async ({ rowId }, request) => answer(dispatcher.startNow(rowId), request)) as Handler<'board.dispatch.startNow'> as AnyHandler,
    'board.dispatch.startRule': startRule as AnyHandler,
    'board.dispatch.retry': retry as AnyHandler,
    'board.dispatch.keepWaiting': (async ({ rowId }, request) => answer(dispatcher.keepWaiting(rowId), request)) as Handler<'board.dispatch.keepWaiting'> as AnyHandler,
    'board.dispatch.clear': (async ({ rowId }, request) => answer(dispatcher.clear(rowId), request)) as Handler<'board.dispatch.clear'> as AnyHandler,
    'board.dispatch.resultDiff': (async ({ rowId }) => readBoardResultDiff(deps.get(rowId))) as Handler<'board.dispatch.resultDiff'> as AnyHandler,
  };
  return Object.fromEntries(Object.entries(handlers).map(([method, handler]): [string, AnyHandler] => [method, CARD_READS.has(method) ? handler
    : async (params: never, request) => {
      await requireAccess(params, request, deps);
      return handler(params, request);
    }])) as Record<BoardDispatchMethodName, AnyHandler>;
}
