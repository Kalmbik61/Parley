/**
 * Что запуски значат для карточки: запись диспетчера, живое состояние агента, итог, повтор и отчёт Review. Одни и те же
 * правила у прежней доски и у карточки задачи во Flow.
 */
import { useRef } from 'react';
import type { ConsentCard, DispatchView } from '@parley/protocol';
import { useActivityStore } from '../store/activity.js';
import { useConsentsStore } from '../store/consents.js';
import { useWorksStore } from '../store/works.js';
import { cardReviewResult, type BoardCard } from './board-model.js';
import type { BoardBridge } from './board-store.js';
import { useDispatchStore } from './dispatch-store.js';
import { agentRun, runWait } from './dispatch-live.js';
import { useSecondTick } from './dispatch-tick.js';
import { cardAgentOutcome, cardDispatch, dispatchLine, isOwnLive, ownResult } from './dispatch-text.js';
import { useDispatchProgress } from './use-dispatch-progress.js';
import { targetInfo, type ActivityByRef, type TargetInfo } from './target-info.js';

const NO_ACTIVITY: ActivityByRef = {};
const NO_CONSENTS: readonly ConsentCard[] = [];
/** Состояния записи `own`, в которых её сессию закрыл сам захват или остановка (Р10): «сессия закрыта» тогда — штатный итог. */
const OWN_SESSION_ENDED: ReadonlySet<DispatchView['state']> = new Set<DispatchView['state']>(['capturing', 'done', 'failed', 'cancelled']);

export function useCardRun(bridge: BoardBridge, card: BoardCard, otherTarget: TargetInfo | null) {
  const { item, project, state } = card;
  const entries = useWorksStore(s => s.entries);
  // Диспетчер: без флага хоста записей нет и карточка такая же, как раньше.
  const dispatchSupported = useDispatchStore(s => s.supported);
  const dispatchRows = useDispatchStore(s => dispatchSupported ? s.rows.get(project.projectPath) : undefined);
  const { alive, last } = dispatchRows === undefined ? { alive: null, last: null } : cardDispatch(dispatchRows, item.id ?? null);
  // Запись исполнения и запуски из прошлых визитов в Review не заменяют запуск правила текущего визита.
  const reviewRun = state !== 'review' || item.id == null ? undefined : dispatchRows?.filter(row =>
    row.trigger === 'rule:review' && row.cardId === item.id && (item.review === undefined || row.createdAt >= item.review),
  ).reduce<DispatchView | undefined>((latest, row) =>
    latest === undefined || row.createdAt >= latest.createdAt ? row : latest, undefined);
  const reviewFailure = reviewRun?.state === 'failed' || reviewRun?.state === 'expired' ? reviewRun : null;
  const agentOutcome = alive === null && dispatchRows !== undefined ? cardAgentOutcome(dispatchRows, item.id ?? null) : null;
  const dispatch = alive ?? agentOutcome;
  const agent = dispatch?.agent;
  const map = dispatch === null ? null
    : entries.find(entry => entry.map.work.id === dispatch.workId && entry.projectPath === dispatch.workProjectPath)?.map ?? null;
  // Живое состояние нужно работающим записям и агентам, которые уже ждут человека.
  const needsLive = alive?.state === 'running' || (agent != null && alive?.state === 'needs-you');
  const activity = useActivityStore(s => needsLive || state === 'review' ? s.byRef : NO_ACTIVITY);
  const consents = useConsentsStore(s => alive?.state === 'running' ? s.cards : NO_CONSENTS);
  const wait = runWait(alive, entries, activity, consents);
  const run = agentRun(alive, map, activity);
  const stamp = wait === null ? run?.stamp ?? null : null;
  const node = useRef<HTMLLIElement | null>(null);
  const category = useDispatchProgress(bridge, node, run?.ref ?? null, stamp);
  const now = useSecondTick(alive?.state === 'waiting' || (agent != null && alive?.state === 'running' && wait === null));
  const line = dispatch === null ? '' : dispatchLine(dispatch, now, map, wait, { needDetail: run?.needDetail ?? null, category, stored: card.stored === true });
  const branch = ownResult(agentOutcome);
  // Живая запись `own` сессию не открывает: цель карточки видна, но не ведёт в сессию (Р10).
  const ownLive = isOwnLive(alive);
  // Review у записи `own`: пока хост собирает изменения, кнопок нет; после — только Accept: сессия закрыта, копия удалена (Р10).
  const capturing = alive?.state === 'capturing';
  const ownCard = dispatch?.agent?.mode === 'own';
  // Запись `own` закрывает сессию сама: строку «The session or room is closed.» она не показывает.
  const ownSessionEnded = ownCard && dispatch !== null && OWN_SESSION_ENDED.has(dispatch.state);
  const ended = agentOutcome ?? last;
  const retryRow = ended !== null && ended.state !== 'done' && (ended.state !== 'cancelled' || ended.reason !== null) ? ended : null;
  const returnFailed = retryRow !== null && retryRow.reason === 'return-failed' && state === 'in-progress' ? retryRow : null;
  const review = state === 'review' ? cardReviewResult(card, entries, dispatchSupported ? dispatchRows : []) : null;
  const returnProjectPath = review?.target?.entry.projectPath;
  const target = review === null ? otherTarget : targetInfo(review.target, activity, new Date());
  return {
    dispatchSupported, dispatchRows, alive, last, reviewRun, reviewFailure, agentOutcome, dispatch, agent,
    map, node, now, line, run, activity, branch, ownLive, capturing, ownCard, ownSessionEnded, retryRow, returnFailed, review, returnProjectPath, target,
  };
}
