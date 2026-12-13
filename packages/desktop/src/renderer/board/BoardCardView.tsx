/** Карточка доски: заголовок, чип проекта, цель для «в работе» и «на проверке». */
import { useCallback, useRef, useState } from 'react';
import { useDraggable } from '@dnd-kit/core';
import { MoreHorizontal } from 'lucide-react';
import { S } from '../../shared/strings.js';
import { AgentAvatar } from '../parley-agents/AgentAvatar.js';
import { AgentIcon } from '../components/AgentIcon.js';
import { Badge } from '../ui/badge.js';
import { Button } from '../ui/button.js';
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from '../ui/dropdown-menu.js';
import { Textarea } from '../ui/textarea.js';
import { useWorksStore } from '../store/works.js';
import { useActivityStore } from '../store/activity.js';
import { useConsentsStore } from '../store/consents.js';
import { applyFocusTarget, buildFocusTargetDeps } from '../attention/focus-target.js';
import { dndId, type DragSourceData } from '../layout/dnd.js';
import { relativeTimeAgo } from '../lib/relative-time.js';
import { moveCard, returnCard, startColumnRule } from './board-actions.js';
import { cardKey, cardReviewResult, missingReviewReport } from './board-model.js';
import type { BoardCard } from './board-model.js';
import { useBoardStore } from './board-store.js';
import type { BoardBridge } from './board-store.js';
import { dispatchAction, useDispatchStore } from './dispatch-store.js';
import { agentRun, runWait } from './dispatch-live.js';
import { useSecondTick } from './dispatch-tick.js';
import { ATTEMPTS_MAX, cardAgentOutcome, cardDispatch, countdownProgress, dispatchLine, isOwnLive, ownResult, providerName, waitLine } from './dispatch-text.js';
import { BranchLine } from './BranchLine.js';
import { useDispatchProgress } from './use-dispatch-progress.js';
import { DelegateDialog } from './DelegateDialog.js';
import { SendToMenu } from './SendToMenu.js';
import { targetInfo, type ActivityByRef, type TargetInfo } from './target-info.js';
import type { ConsentCard, DispatchView } from '@parley/protocol';

const NO_ACTIVITY: ActivityByRef = {};
const NO_CONSENTS: readonly ConsentCard[] = [];
/** Состояния записи `own`, в которых её сессию закрыл сам захват или остановка (Р10): «сессия закрыта» тогда — штатный итог. */
const OWN_SESSION_ENDED: ReadonlySet<DispatchView['state']> = new Set<DispatchView['state']>(['capturing', 'done', 'failed', 'cancelled']);

export interface BoardCardViewProps {
  bridge: BoardBridge;
  card: BoardCard;
  target: TargetInfo | null;
  onOpen(card: BoardCard): void;
  rule?: { agent: string; projectPath: string } | undefined;
}

const reviewFailureText = (row: DispatchView): string =>
  S.board.reviewRunFailed(row.detail || (row.reason === null ? S.board.failed : S.board.dispatch.reason[row.reason]));

export function BoardCardView({ bridge, card, target: otherTarget, onOpen, rule }: BoardCardViewProps): JSX.Element {
  const { item, project, state } = card;
  const showTarget = state === 'in-progress' || state === 'review';
  const entries = useWorksStore(s => s.entries);
  const sendingTo = useBoardStore(s => s.sending.get(cardKey(card)));
  const [returning, setReturning] = useState<string | null>(null);
  const [delegating, setDelegating] = useState(false);
  const [note, setNote] = useState('');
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
  const line = dispatch === null ? '' : dispatchLine(dispatch, now, map, wait, { needDetail: run?.needDetail ?? null, category });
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
  const assignAgent = dispatchRows?.some(row => row.cardId === item.id) !== true;
  const review = state === 'review' ? cardReviewResult(card, entries, dispatchSupported ? dispatchRows : []) : null;
  const returnProjectPath = review?.target?.entry.projectPath;
  const target = review === null ? otherTarget : targetInfo(review.target, activity, new Date());
  const gone = target === null || target.gone;
  const targetLost = showTarget && (target !== null || item.taken !== undefined) && gone;
  const returnKey = state === 'review' && target !== null && !target.gone && !ownCard && !capturing
    ? JSON.stringify([cardKey(card), item.review, item.taken, target.focus]) : null;
  // Черновик привязан к адресату и визиту карточки в Review.
  if (returning !== null && returning !== returnKey) { setReturning(null); setNote(''); }
  const showReturn = returning !== null && returning === returnKey;
  // Тянуть можно только карточки Backlog, не ждущие отправки; порог PointerSensor сохраняет обычный клик.
  const data: DragSourceData = { item: { kind: 'card', projectPath: project.projectPath, id: item.id ?? null, index: card.index, title: item.title } };
  const { setNodeRef, listeners } = useDraggable({ id: dndId.card(cardKey(card)), data, disabled: state !== 'backlog' || sendingTo !== undefined });
  const setCardNode = useCallback((el: HTMLLIElement | null) => {
    node.current = el;
    setNodeRef(el);
  }, [setNodeRef]);
  const toBacklog = (): void => { void moveCard(bridge, card, 'backlog'); };
  const startRule = (): void => { if (rule !== undefined) void startColumnRule(bridge, card, rule.projectPath); };
  return (
    <li ref={setCardNode} {...listeners} className="flex min-w-0 flex-col gap-1.5 rounded-lg bg-card p-2.5 text-sm" data-board-card={item.id ?? undefined}>
      <div className="flex min-w-0 items-start gap-1">
        <button type="button" className="line-clamp-2 min-w-0 flex-1 text-left font-medium [overflow-wrap:anywhere]" onClick={() => onOpen(card)}>
          {item.title}
        </button>
        <DropdownMenu>
          <DropdownMenuTrigger asChild>
            <button type="button" aria-label={S.board.cardMenu} title={S.board.cardMenu}
              className="inline-flex size-6 shrink-0 items-center justify-center rounded-full text-muted-foreground hover:bg-foreground/10">
              <MoreHorizontal className="size-3.5" aria-hidden="true" />
            </button>
          </DropdownMenuTrigger>
          <DropdownMenuContent align="end">
            {state === 'backlog' && rule !== undefined && alive === null && sendingTo === undefined && (
              <DropdownMenuItem data-card-action="start-rule" onSelect={startRule}>{S.board.ruleStart(rule.agent)}</DropdownMenuItem>
            )}
            {state === 'backlog' && <DropdownMenuItem data-card-action="done" onSelect={() => { void moveCard(bridge, card, 'done'); }}>{S.board.markDone}</DropdownMenuItem>}
            {state === 'in-progress' && <DropdownMenuItem data-card-action="review" onSelect={() => { void moveCard(bridge, card, 'review'); }}>{S.board.moveToReview}</DropdownMenuItem>}
            {state !== 'backlog' && <DropdownMenuItem data-card-action="backlog" onSelect={toBacklog}>{S.board.backToBacklog}</DropdownMenuItem>}
          </DropdownMenuContent>
        </DropdownMenu>
      </div>
      <div className="flex min-w-0 flex-wrap items-center gap-1">
        <Badge className="max-w-full truncate">{project.title}</Badge>
        {item.by !== undefined && <span className="text-[11px] text-muted-foreground">{S.board.agent}</span>}
        {item.section !== null && <span className="min-w-0 truncate text-[11px] text-muted-foreground">{item.section}</span>}
      </div>
      {/* Цель не нашлась (сессии или комнаты уже нет в работах) — та же пометка, что у закрытой. */}
      {showTarget && (target !== null || item.taken !== undefined) && !(gone && ownSessionEnded) && (
        <div className="flex min-w-0 items-center gap-1.5 text-xs text-muted-foreground">
          {target === null || target.gone ? (
            <span className="min-w-0 truncate">{S.board.targetGone}</span>
          ) : ownLive ? (
            <span className="min-w-0 truncate" data-board-target="own">{target.label}</span>
          ) : (
            <>
              <button type="button" className="min-w-0 truncate text-left underline-offset-2 hover:underline" onClick={() => applyFocusTarget(target.focus, buildFocusTargetDeps())}>
                {target.label}
              </button>
              {target.word !== '' && <span className="shrink-0">{target.word}</span>}
            </>
          )}
        </div>
      )}
      {showTarget && target !== null && !target.gone && target.plan !== undefined && (
        <div className="flex min-w-0 items-center gap-1.5 text-xs text-muted-foreground" data-board-plan="">
          <span className="min-w-0 truncate">{target.plan.progress}</span>
          {target.plan.working.length > 0 && (
            <span role="group" aria-label={S.roomBoard.working} className="flex shrink-0 items-center gap-1.5">
              {target.plan.working.map(agent => (
                <span key={agent.id} title={agent.label} className="inline-flex">
                  <AgentIcon provider={agent.provider} size={14} sessionId={agent.id} />
                </span>
              ))}
              {target.plan.more > 0 && <span>{S.roomBoard.moreItems(target.plan.more)}</span>}
            </span>
          )}
        </div>
      )}
      {dispatch !== null && agent != null && (
        <div className="flex min-w-0 items-center gap-1.5" data-board-agent="">
          <AgentAvatar agent={agent} size="xs" />
          <div className="min-w-0">
            <div className="truncate text-xs font-medium" title={agent.name}>{agent.name}</div>
            <div className="truncate text-[11px] text-muted-foreground">
              {providerName(dispatch.provider)} · {S.parleyAgents.modes[agent.mode]}
            </div>
          </div>
        </div>
      )}
      {dispatch !== null && dispatch !== reviewFailure && line !== '' && (agent != null || state === 'backlog' || state === 'in-progress') && (
        <div className="flex min-w-0 flex-col gap-0.5 text-xs text-muted-foreground" data-board-dispatch={dispatch.state}>
          <span className={dispatch.state === 'waiting' ? 'min-w-0 truncate' : 'line-clamp-3 min-w-0 [overflow-wrap:anywhere]'} title={line}>{line}</span>
          {agent != null && dispatch.state === 'waiting' && (
            <progress className="h-1 w-full overflow-hidden rounded-full accent-primary" aria-label={line}
              value={countdownProgress(dispatch, now)} max={100} />
          )}
          {state === 'backlog' && waitLine(dispatch) !== '' && <span className="line-clamp-3 min-w-0 [overflow-wrap:anywhere]" title={waitLine(dispatch)}>{waitLine(dispatch)}</span>}
        </div>
      )}
      {branch !== null && <BranchLine result={branch} />}
      {agentOutcome === null && returnFailed !== null && (
        <div className="line-clamp-3 min-w-0 [overflow-wrap:anywhere] text-xs text-muted-foreground" title={dispatchLine(returnFailed, now, null)} data-board-dispatch="return-failed">{dispatchLine(returnFailed, now, null)}</div>
      )}
      {agentOutcome === null && state === 'backlog' && alive === null && last !== null && (
        <div className="line-clamp-3 min-w-0 [overflow-wrap:anywhere] text-xs text-muted-foreground" title={dispatchLine(last, now, null)} data-board-dispatch={last.state}>{dispatchLine(last, now, null)}</div>
      )}
      {state === 'backlog' && alive?.state === 'waiting' && (
        <div className="flex flex-wrap gap-1.5">
          <Button type="button" size="sm" data-card-action="dispatch-start-now" onClick={() => { void dispatchAction(bridge, 'board.dispatch.startNow', alive, project.projectPath); }}>{S.board.dispatch.startNow}</Button>
          <Button type="button" size="sm" variant="outline" data-card-action="dispatch-cancel" onClick={() => { void dispatchAction(bridge, 'board.dispatch.cancel', alive, project.projectPath); }}>{S.board.dispatch.cancel}</Button>
        </div>
      )}
      {state === 'backlog' && alive === null && retryRow !== null && (
        <div className="flex flex-wrap gap-1.5">
          {retryRow.trigger === 'schedule'
            ? <span className="basis-full text-xs text-muted-foreground">{S.board.dispatch.scheduledCardRetry}</span>
            : <Button type="button" size="sm" data-card-action="dispatch-start-again" disabled={retryRow.attempts >= ATTEMPTS_MAX}
              {...(retryRow.attempts >= ATTEMPTS_MAX ? { title: S.board.dispatch.attemptsUsed(ATTEMPTS_MAX) } : null)}
              onClick={() => { void dispatchAction(bridge, 'board.dispatch.retry', retryRow, project.projectPath); }}>{S.board.dispatch.startAgain}</Button>}
          <Button type="button" size="sm" variant="outline" data-card-action="dispatch-clear" onClick={() => { void dispatchAction(bridge, 'board.dispatch.clear', retryRow, project.projectPath); }}>{S.board.dispatch.clear}</Button>
        </div>
      )}
      {state === 'backlog' && sendingTo !== undefined && <div className="min-w-0 truncate text-xs text-muted-foreground" data-board-sending="">{S.board.sending(sendingTo)}</div>}
      {state === 'backlog' && alive === null && (
        <div className="flex flex-wrap gap-1.5">
          <SendToMenu bridge={bridge} card={card} />
          {dispatchSupported && (
            <>
              <Button type="button" size="sm" variant="outline" className={assignAgent ? 'border-dashed' : undefined} data-card-action="delegate" disabled={project.inbox || sendingTo !== undefined}
                {...(project.inbox ? { title: S.board.dispatch.delegateInbox } : null)} onClick={() => setDelegating(true)}>{assignAgent ? S.board.dispatch.assignAgent : S.board.dispatch.delegate}</Button>
              {delegating && <DelegateDialog bridge={bridge} card={card} open onClose={() => setDelegating(false)} />}
            </>
          )}
        </div>
      )}
      {state === 'in-progress' && (targetLost || alive?.state === 'needs-you' || alive?.state === 'returning' || returnFailed !== null) && (
        <div className="flex flex-wrap gap-1.5">
          {alive?.state === 'needs-you' && (
            <Button type="button" size="sm" data-card-action="dispatch-keep-waiting" onClick={() => { void dispatchAction(bridge, 'board.dispatch.keepWaiting', alive, project.projectPath); }}>{S.board.dispatch.keepWaiting}</Button>
          )}
          <Button type="button" size="sm" variant="outline" data-card-action="back-visible" onClick={toBacklog}>{S.board.backToBacklog}</Button>
        </div>
      )}
      {review !== null && (
        <div className="flex min-w-0 flex-col items-start gap-1 rounded-md bg-muted/50 px-2 py-1.5 text-xs">
          {review.author !== null && <p className="max-w-full truncate text-muted-foreground">{review.author.label}</p>}
          <p className="line-clamp-3 whitespace-pre-line [overflow-wrap:anywhere]">
            {review.author === null ? missingReviewReport(review.target) : review.author.summary?.trim() || S.board.reviewResult.artifacts}
          </p>
          <button type="button" className="text-primary underline underline-offset-2" onClick={() => onOpen(card)}>
            {S.board.reviewResult.open}
          </button>
        </div>
      )}
      {state === 'review' && !showReturn && !capturing && (
        <div className="flex flex-wrap gap-1.5">
          {rule !== undefined && reviewRun === undefined && (
            <Button type="button" size="sm" variant="outline" data-card-action="start-rule" onClick={startRule}>{S.board.ruleStart(rule.agent)}</Button>
          )}
          <Button type="button" size="sm" data-card-action="accept" onClick={() => { void moveCard(bridge, card, 'done'); }}>{S.board.accept}</Button>
          {!ownCard && (
            <Button type="button" size="sm" variant="outline" data-card-action="return" disabled={returnKey === null}
              {...(returnKey === null ? { title: S.board.targetGone } : null)} onClick={() => setReturning(returnKey)}>{S.board.return}</Button>
          )}
        </div>
      )}
      {showReturn && returnProjectPath !== undefined && (
        <div className="flex min-w-0 flex-col gap-1.5">
          <Textarea value={note} rows={3} placeholder={S.board.returnNote} aria-label={S.board.returnNote} onChange={event => setNote(event.target.value)} />
          <div className="flex gap-1.5">
            <Button type="button" size="sm" data-card-action="return-send" disabled={note.trim() === ''}
              onClick={() => { void returnCard(bridge, card, returnProjectPath, note); }}>{S.board.returnSend}</Button>
            <Button type="button" size="sm" variant="outline" data-card-action="return-cancel" onClick={() => { setReturning(null); setNote(''); }}>{S.board.cancel}</Button>
          </div>
        </div>
      )}
      {state === 'review' && item.review !== undefined && <div className="text-xs text-muted-foreground">{S.board.reported(relativeTimeAgo(item.review, now))}</div>}
      {reviewFailure !== null && (
        <div className="line-clamp-3 min-w-0 text-xs text-destructive [overflow-wrap:anywhere]" title={reviewFailureText(reviewFailure)} data-board-review-failed="">
          {reviewFailureText(reviewFailure)}
        </div>
      )}
      {state === 'done' && item.done !== undefined && <div className="text-xs text-muted-foreground">{S.board.doneOn(item.done)}</div>}
    </li>
  );
}
