import path from 'node:path';
import { BOARD_ATTEMPTS_MAX, sharedProjectPaths } from '@parley/core';
import type { DispatchRow } from '@parley/core';
import { dispatchView } from '@parley/protocol';
import type { BoardDispatchMethodName, DispatchView } from '@parley/protocol';
import type { BoardDispatcher } from '../board/dispatcher.js';
import type { AnyHandler, Handler } from '../context.js';
import { knownMap } from '../backlog/take-card.js';
import { HostError } from '../errors.js';
import { hostText } from '../host-text.js';

type LookupAgent = (stem: string) => NonNullable<DispatchView['agent']> | null;

export interface BoardDispatchMethodDeps {
  lookupAgent?: LookupAgent;
  dispatcher: Pick<BoardDispatcher, 'delegate' | 'startRule' | 'cancel' | 'startNow' | 'retry' | 'keepWaiting' | 'clear' | 'list'>;
  /** Запись по номеру: нужна только `retry`, чтобы отличить «попытки кончились» от «записи нет». */
  get(rowId: string): DispatchRow | null;
  log?(line: string): void;
}

/** Явный список полей: внутренние счётчики наружу не уходят, а ответ проверяется той же схемой, что видит окно. */
function viewInput(row: DispatchRow, lookupAgent?: LookupAgent): unknown {
  const role = row.target.kind === 'role' ? row.target.role : '';
  const prefix = 'parley:';
  return {
    id: row.id, cardProjectPath: row.cardProjectPath, workProjectPath: row.workProjectPath, cardId: row.cardId, workId: row.workId,
    trigger: row.trigger, target: row.target, provider: row.provider, model: row.model, worktree: row.worktree, prompt: row.prompt,
    state: row.state, reason: row.reason, detail: row.detail, startAt: row.startAt, attempts: row.attempts, label: row.label,
    ...(role.startsWith(prefix) ? { agent: lookupAgent?.(role.slice(prefix.length)) ?? null } : {}),
    runRef: row.runRef, lastSeenAt: row.lastSeenAt, doneAt: row.doneAt, createdAt: row.createdAt, updatedAt: row.updatedAt,
    // Итог агента `own` (задача 11.4): ветка и число файлов; путь копии, `base` и начало захвата — внутренние.
    branch: row.branch, filesChanged: row.filesChanged,
  };
}

export const dispatchViewOf = (row: DispatchRow, lookupAgent?: LookupAgent): DispatchView =>
  dispatchView.parse(viewInput(row, lookupAgent));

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

export function createBoardDispatchHandlers(deps: BoardDispatchMethodDeps): Record<BoardDispatchMethodName, AnyHandler> {
  const { dispatcher } = deps;
  const answer = (row: DispatchRow | null): DispatchView => {
    if (row === null) throw new HostError('not_found', hostText('boardRecordGone'));
    return dispatchViewOf(row, deps.lookupAgent);
  };

  const list: Handler<'board.dispatch.list'> = async ({ projectPath }) =>
    // Одна запись, не прошедшая схему, не прячет остальные: её пропускают и называют в журнале.
    dispatcher.list(await canonical(projectPath)).flatMap((row) => {
      const parsed = dispatchView.safeParse(viewInput(row, deps.lookupAgent));
      if (parsed.success) return [parsed.data];
      deps.log?.(`board dispatch: record ${row.id} does not fit the window schema and is left out of the list`);
      return [];
    });

  const delegate: Handler<'board.dispatch.delegate'> = async (params) => {
    const cardProjectPath = await canonical(params.projectPath);
    absolute(params.workProjectPath);
    // Работа — известная и живая работа того же проекта, как у `takeCard`.
    const workProject = await canonical(params.workProjectPath);
    if (workProject !== cardProjectPath) throw new HostError('bad_request', hostText('targetOtherProject'));
    const map = (await knownMap(params.workProjectPath, params.workId).catch(() => null))?.map;
    if (!map || map.work.status !== 'active') throw new HostError('not_found', hostText('activeTargetWorkspace'));
    return dispatchViewOf(await dispatcher.delegate({
      cardProjectPath, workProjectPath: params.workProjectPath, cardId: params.cardId, workId: params.workId,
      target: params.target, provider: params.provider, model: params.model, worktree: params.worktree,
    }), deps.lookupAgent);
  };

  const startRule: Handler<'board.dispatch.startRule'> = async ({ cardId, projectPath }) => {
    if (projectPath !== undefined) absolute(projectPath);
    const row = await dispatcher.startRule(cardId, projectPath);
    if (!row) throw new HostError('conflict', hostText('boardNoColumnRule'));
    return dispatchViewOf(row, deps.lookupAgent);
  };

  const retry: Handler<'board.dispatch.retry'> = async ({ rowId }) => {
    const row = await dispatcher.retry(rowId);
    if (row === null) {
      const before = deps.get(rowId);
      if (before !== null && before.attempts >= BOARD_ATTEMPTS_MAX && ['failed', 'expired', 'cancelled'].includes(before.state)) {
        throw new HostError('conflict', hostText('boardAttemptsUsedRetry', { max: BOARD_ATTEMPTS_MAX }));
      }
    }
    return answer(row);
  };

  return {
    'board.dispatch.list': list as AnyHandler,
    'board.dispatch.delegate': delegate as AnyHandler,
    'board.dispatch.cancel': (async ({ rowId }) => answer(dispatcher.cancel(rowId))) as Handler<'board.dispatch.cancel'> as AnyHandler,
    'board.dispatch.startNow': (async ({ rowId }) => answer(dispatcher.startNow(rowId))) as Handler<'board.dispatch.startNow'> as AnyHandler,
    'board.dispatch.startRule': startRule as AnyHandler,
    'board.dispatch.retry': retry as AnyHandler,
    'board.dispatch.keepWaiting': (async ({ rowId }) => answer(dispatcher.keepWaiting(rowId))) as Handler<'board.dispatch.keepWaiting'> as AnyHandler,
    'board.dispatch.clear': (async ({ rowId }) => answer(dispatcher.clear(rowId))) as Handler<'board.dispatch.clear'> as AnyHandler,
  };
}
