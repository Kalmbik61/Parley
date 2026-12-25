/**
 * Карточка задачи во Flow: номер, название, приоритет, срок и живая строка агента. Постоянные кнопки — только приёмка,
 * возврат и повтор; остальное в меню. Действие, которого вызывающий не дал, не рисуется.
 */
import { memo, useCallback, useEffect, useRef, useState } from 'react';
import { MoreHorizontal, SignalHigh, SignalLow, SignalMedium, TriangleAlert } from 'lucide-react';
import type { DispatchView } from '@parley/protocol';
import { displayCalendarDay } from '../../shared/app-locale.js';
import { S } from '../../shared/strings.js';
import { applyFocusTarget, buildFocusTargetDeps } from '../attention/focus-target.js';
import { AgentIcon } from '../components/AgentIcon.js';
import { relativeTimeAgo } from '../lib/relative-time.js';
import { AgentAvatar } from '../parley-agents/AgentAvatar.js';
import { BranchLine } from '../board/BranchLine.js';
import { missingReviewReport, resolveTaken } from '../board/board-model.js';
import type { BoardBridge } from '../board/board-store.js';
import { dispatchAction } from '../board/dispatch-store.js';
import { ATTEMPTS_MAX, countdownProgress, dispatchLine, providerName, waitLine } from '../board/dispatch-text.js';
import { targetInfo } from '../board/target-info.js';
import { useCardRun } from '../board/use-card-run.js';
import { activityFor, useActivityStore } from '../store/activity.js';
import { useWorksStore } from '../store/works.js';
import { Button } from '../ui/button.js';
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from '../ui/dropdown-menu.js';
import { Textarea } from '../ui/textarea.js';
import { DEFAULT_DISPLAY, type CardFields } from './filters.js';
import { taskCard } from './task-activity.js';
import { isOverdue, type FlowTask } from './task-model.js';

/** Записи задач, которые ведёт вызывающий: пока метода нет, нет и действия. */
export interface TaskCardActions {
  onOpen?(task: FlowTask): void;
  onAccept?(task: FlowTask): void;
  /** `false` — возврат не записан: замечание остаётся. */
  onReturn?(task: FlowTask, note: string): boolean | void | Promise<boolean | void>;
  onBackToBacklog?(task: FlowTask): void;
  onToReview?(task: FlowTask): void;
  onMarkDone?(task: FlowTask): void;
  onStartRule?(task: FlowTask): void;
}

export interface TaskCardProps {
  bridge: BoardBridge;
  projectPath: string;
  task: FlowTask;
  /** `YYYY-MM-DD`: от него считается просрочка. */
  today: string;
  actions?: TaskCardActions | undefined;
  /** Агент правила колонки, которое можно запустить по этой задаче. */
  rule?: string | undefined;
  /** Что показывать сверх номера и названия (меню Display). Кнопки приёмки и предупреждения не скрываются. */
  fields?: CardFields | undefined;
}

const PRIORITY_ICONS = { urgent: TriangleAlert, high: SignalHigh, medium: SignalMedium, low: SignalLow } as const;

/** Уровень значком и словом; экранному диктору — «Priority: High». */
function Priority({ value }: { value: keyof typeof PRIORITY_ICONS }): JSX.Element {
  const Icon = PRIORITY_ICONS[value];
  return (
    <span data-task-priority={value} className={`inline-flex shrink-0 items-center gap-1 ${value === 'urgent' ? 'text-destructive' : ''}`}
      title={S.flow.priorityLabel(S.flow.priority[value])}>
      <Icon className="size-3.5" aria-hidden="true" />
      <span aria-hidden="true">{S.flow.priority[value]}</span>
      <span className="sr-only">{S.flow.priorityLabel(S.flow.priority[value])}</span>
    </span>
  );
}

/** Черновики замечаний переживают карточку: она уходит из разметки, когда её прокрутили. */
const returnDrafts = new Map<string, { key: string; note: string }>();

const NO_ACTIVITY = {};
const NO_ACTIONS: TaskCardActions = {};
const muted = 'min-w-0 text-xs text-muted-foreground [overflow-wrap:anywhere]';

export const TaskCard = memo(function TaskCard({ bridge, projectPath, task, today, actions = NO_ACTIONS, rule, fields = DEFAULT_DISPLAY.fields }: TaskCardProps): JSX.Element {
  const card = taskCard(task, projectPath);
  const { state } = card;
  const entries = useWorksStore(s => s.entries);
  const byRef = useActivityStore(s => state === 'in-progress' && task.taken !== undefined ? s.byRef : NO_ACTIVITY);
  const inWork = state === 'in-progress' || state === 'review';
  const {
    alive, last, reviewRun, reviewFailure, agentOutcome, dispatch, agent, node, now, line, run, activity, branch, ownLive, capturing, ownCard,
    ownSessionEnded, retryRow, returnFailed, review, target,
  } = useCardRun(bridge, card, state === 'in-progress' ? targetInfo(resolveTaken(task.taken, card.project, entries), byRef, new Date()) : null);
  const gone = target === null || target.gone;
  const targetLost = state === 'in-progress' && (target !== null || task.taken !== undefined) && gone;
  const act = (method: Parameters<typeof dispatchAction>[1], row: DispatchView): void => { void dispatchAction(bridge, method, row, projectPath); };

  const returnKey = state === 'review' && !gone && !ownCard && !capturing && actions.onReturn !== undefined
    ? JSON.stringify([task.id, card.item.review, task.taken, target.focus]) : null;
  const [returning, setReturning] = useState(() => returnDrafts.get(task.id) ?? null);
  // Черновик привязан к адресату и визиту задачи в Review.
  const draft = returning !== null && returning.key === returnKey ? returning : null;
  const [sending, setSending] = useState(false);
  const returnButton = useRef<HTMLButtonElement | null>(null);
  const cancelled = useRef(false);
  const setDraft = useCallback((next: { key: string; note: string } | null): void => {
    if (next === null) returnDrafts.delete(task.id); else returnDrafts.set(task.id, next);
    setReturning(next);
  }, [task.id]);
  const cancel = (): void => { cancelled.current = true; setDraft(null); };
  // После отмены фокус возвращается на Return, а не на начало страницы.
  useEffect(() => {
    if (draft !== null || !cancelled.current) return;
    cancelled.current = false;
    returnButton.current?.focus();
  }, [draft]);
  const send = async (note: string): Promise<void> => {
    setSending(true);
    try {
      if (await actions.onReturn?.(task, note) !== false) setDraft(null);
    } catch {
      // Причину показывает тот, кто пишет; замечание остаётся для повтора.
    } finally {
      setSending(false);
    }
  };

  const retry = state === 'backlog' && alive === null ? retryRow : null;
  const attemptsUsed = retry !== null && retry.attempts >= ATTEMPTS_MAX;
  const items: { id: string; label: string; run(): void }[] = [];
  if (state === 'backlog' && alive?.state === 'waiting') {
    items.push({ id: 'dispatch-start-now', label: S.board.dispatch.startNow, run: () => act('board.dispatch.startNow', alive) });
    items.push({ id: 'dispatch-cancel', label: S.board.dispatch.cancel, run: () => act('board.dispatch.cancel', alive) });
  }
  if (retry !== null) items.push({ id: 'dispatch-clear', label: S.board.dispatch.clear, run: () => act('board.dispatch.clear', retry) });
  if (alive?.state === 'needs-you') items.push({ id: 'dispatch-keep-waiting', label: S.board.dispatch.keepWaiting, run: () => act('board.dispatch.keepWaiting', alive) });
  const move = (id: string, label: string, run: ((task: FlowTask) => void) | undefined): void => {
    if (run !== undefined) items.push({ id, label, run: () => run(task) });
  };
  if (rule !== undefined && alive === null && (state === 'backlog' || (state === 'review' && reviewRun === undefined))) {
    move('start-rule', S.board.ruleStart(rule), actions.onStartRule);
  }
  if (state === 'backlog') move('done', S.board.markDone, actions.onMarkDone);
  if (state === 'in-progress') move('review', S.board.moveToReview, actions.onToReview);
  if (state !== 'backlog') move('backlog', S.board.backToBacklog, actions.onBackToBacklog);

  const overdue = isOverdue(task, today);
  // Агент и есть исполнитель задачи: о том, кто работает, — одна строка, без отдельной цели.
  const agentIsOwner = agent != null && dispatch !== null && (dispatch.runRef === task.taken || task.taken === undefined);
  const openTarget = agentIsOwner && !gone && !ownLive ? target : null;
  // Запуск идёт, а сессия простаивает: это одна фраза, а не два спорящих состояния.
  // Только по пришедшей активности: без неё о простое ничего не известно.
  const idleRun = agentIsOwner && dispatch?.state === 'running' && run !== null && activityFor(activity, run.ref)?.activity.activity === 'idle';
  const status = idleRun ? S.flow.idleRun : line;
  const showTarget = inWork && !agentIsOwner && (target !== null || task.taken !== undefined) && !(gone && ownSessionEnded);
  return (
    <article ref={node as unknown as React.RefObject<HTMLElement>} tabIndex={-1} data-task={task.number} aria-label={`${task.number} ${task.title}`}
      className="flex min-w-0 flex-col gap-1.5 rounded-lg border border-border bg-card p-2.5 text-sm data-[attention]:border-primary/30 data-[attention]:bg-primary/10"
      data-attention={alive?.state === 'needs-you' || targetLost || returnFailed !== null || (state === 'review' && !capturing) ? '' : undefined}>
      <div className="flex min-h-6 min-w-0 items-center gap-1.5 text-xs text-muted-foreground">
        <span className="min-w-0 flex-1 truncate">{task.number}</span>
        {fields.priority && task.priority !== 'none' && <Priority value={task.priority} />}
        {items.length > 0 && (
          <DropdownMenu>
            <DropdownMenuTrigger asChild>
              <button type="button" aria-label={S.flow.cardMenu(task.number)} title={S.board.cardMenu}
                className="inline-flex size-6 shrink-0 items-center justify-center rounded-full hover:bg-foreground/10">
                <MoreHorizontal className="size-3.5" aria-hidden="true" />
              </button>
            </DropdownMenuTrigger>
            <DropdownMenuContent align="end">
              {items.map(item => <DropdownMenuItem key={item.id} data-card-action={item.id} onSelect={item.run}>{item.label}</DropdownMenuItem>)}
            </DropdownMenuContent>
          </DropdownMenu>
        )}
      </div>
      {actions.onOpen === undefined
        ? <p className="line-clamp-3 min-w-0 font-medium [overflow-wrap:anywhere]">{task.title}</p>
        : <button type="button" className="line-clamp-3 min-w-0 text-left font-medium [overflow-wrap:anywhere]" onClick={() => actions.onOpen?.(task)}>{task.title}</button>}
      {((fields.due && task.dueDate !== null) || task.section !== null) && (
        <div className="flex min-w-0 flex-wrap items-center gap-x-2 text-xs text-muted-foreground">
          {fields.due && task.dueDate !== null && (
            <span className={overdue ? 'text-destructive' : undefined} data-task-due={overdue ? 'overdue' : ''}>
              {(overdue ? S.flow.overdue : S.flow.due)(displayCalendarDay(task.dueDate))}
            </span>
          )}
          {task.section !== null && <span className="min-w-0 truncate">{task.section}</span>}
        </div>
      )}
      {fields.agent && showTarget && (
        <div className={`flex items-center gap-1.5 ${muted}`}>
          {gone ? <span className="min-w-0 truncate">{S.board.targetGone}</span>
            : ownLive ? <span className="min-w-0 truncate">{target.label}</span>
            : (
              <>
                <button type="button" className="min-w-0 truncate text-left underline-offset-2 hover:underline"
                  onClick={() => applyFocusTarget(target.focus, buildFocusTargetDeps())}>{target.label}</button>
                {target.word !== '' && <span className="shrink-0">{target.word}</span>}
              </>
            )}
        </div>
      )}
      {fields.agent && showTarget && !gone && target.plan !== undefined && (
        <div className={`flex items-center gap-1.5 ${muted}`}>
          <span className="min-w-0 truncate">{target.plan.progress}</span>
          {target.plan.working.length > 0 && (
            <span role="group" aria-label={S.roomBoard.working} className="flex shrink-0 items-center gap-1.5">
              {target.plan.working.map(worker => (
                <span key={worker.id} title={worker.label} className="inline-flex">
                  <AgentIcon provider={worker.provider} size={14} sessionId={worker.id} />
                </span>
              ))}
              {target.plan.more > 0 && <span>{S.roomBoard.moreItems(target.plan.more)}</span>}
            </span>
          )}
        </div>
      )}
      {fields.agent && dispatch !== null && agent != null && (
        <div className="flex min-w-0 items-center gap-1.5">
          <AgentAvatar agent={agent} size="xs" />
          <div className="min-w-0 truncate text-xs">
            {openTarget === null
              ? <span className="font-medium" title={agent.name}>{agent.name}</span>
              : <button type="button" className="font-medium underline-offset-2 hover:underline" title={openTarget.label}
                onClick={() => applyFocusTarget(openTarget.focus, buildFocusTargetDeps())}>{agent.name}</button>}
            <span className="text-muted-foreground"> · {providerName(dispatch.provider)}</span>
          </div>
        </div>
      )}
      {dispatch !== null && dispatch !== reviewFailure && line !== '' && (agent != null || state === 'backlog' || state === 'in-progress') && (
        <div className={`flex flex-col gap-0.5 ${muted}`} data-task-run={dispatch.state}>
          <span className="line-clamp-3" title={status}>{status}</span>
          {agent != null && dispatch.state === 'waiting' && (
            <progress className="h-1 w-full overflow-hidden rounded-full accent-primary" aria-label={line} value={countdownProgress(dispatch, now)} max={100} />
          )}
          {state === 'backlog' && waitLine(dispatch) !== '' && <span className="line-clamp-3" title={waitLine(dispatch)}>{waitLine(dispatch)}</span>}
        </div>
      )}
      {fields.result && branch !== null && <BranchLine result={branch} />}
      {agentOutcome === null && returnFailed !== null && (
        <div className={`line-clamp-3 ${muted}`} data-task-run="return-failed">{dispatchLine(returnFailed, now, null)}</div>
      )}
      {agentOutcome === null && state === 'backlog' && alive === null && last !== null && (
        <div className={`line-clamp-3 ${muted}`} data-task-run={last.state}>{dispatchLine(last, now, null)}</div>
      )}
      {retry !== null && (retry.trigger === 'schedule'
        ? <span className={muted}>{S.board.dispatch.scheduledCardRetry}</span>
        : attemptsUsed
          ? retry.reason !== 'attempts-used' && <span className={muted}>{S.board.dispatch.attemptsUsed(ATTEMPTS_MAX)}</span>
          : <div><Button type="button" size="sm" data-card-action="dispatch-start-again" onClick={() => act('board.dispatch.retry', retry)}>{S.board.dispatch.startAgain}</Button></div>
      )}
      {fields.result && review !== null && card.item.review !== undefined && (
        <p className={`line-clamp-3 whitespace-pre-line ${muted}`}>
          {review.author === null ? missingReviewReport(review.target)
            : `${review.author.label}: ${review.author.summary?.trim() || S.board.reviewResult.artifacts}`}
        </p>
      )}
      {state === 'review' && !capturing && draft === null && (actions.onAccept !== undefined || returnKey !== null) && (
        <div className="flex flex-wrap gap-1.5">
          {actions.onAccept !== undefined && (
            <Button type="button" size="sm" data-card-action="accept" onClick={() => actions.onAccept?.(task)}>{S.board.accept}</Button>
          )}
          {returnKey !== null && (
            <Button ref={returnButton} type="button" size="sm" variant="outline" data-card-action="return" onClick={() => setDraft({ key: returnKey, note: '' })}>{S.board.return}</Button>
          )}
        </div>
      )}
      {draft !== null && (
        <div className="flex min-w-0 flex-col gap-1.5">
          <Textarea value={draft.note} rows={3} autoFocus placeholder={S.board.returnNote} aria-label={S.board.returnNote}
            onChange={event => setDraft({ key: draft.key, note: event.target.value })}
            onKeyDown={event => { if (event.key === 'Escape') { event.stopPropagation(); cancel(); } }} />
          <div className="flex gap-1.5">
            <Button type="button" size="sm" data-card-action="return-send" disabled={sending || draft.note.trim() === ''}
              onClick={() => { void send(draft.note.trim()); }}>{S.board.returnSend}</Button>
            <Button type="button" size="sm" variant="outline" data-card-action="return-cancel" onClick={cancel}>{S.board.cancel}</Button>
          </div>
        </div>
      )}
      {card.item.review !== undefined && <div className={muted}>{S.board.reported(relativeTimeAgo(card.item.review, now))}</div>}
      {reviewFailure !== null && (
        <div className="line-clamp-3 min-w-0 text-xs text-destructive [overflow-wrap:anywhere]" data-task-review-failed="">
          {S.board.reviewRunFailed(reviewFailure.detail || (reviewFailure.reason === null ? S.board.failed : S.board.dispatch.reason[reviewFailure.reason]))}
        </div>
      )}
      {state === 'done' && task.closed !== null && <div className={muted}>{S.board.doneOn(displayCalendarDay(task.closed.at))}</div>}
    </article>
  );
});
