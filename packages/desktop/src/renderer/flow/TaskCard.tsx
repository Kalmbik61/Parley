/**
 * Карточка задачи во Flow: номер, название, приоритет, срок и живая строка агента. Постоянные кнопки — только приёмка,
 * возврат и повтор; остальное в меню. Действие, которого вызывающий не дал, не рисуется.
 */
import { dayText } from './day-text.js';
import { memo, useCallback, useContext, useEffect, useRef, useState } from 'react';
import { SignalHigh, SignalLow, SignalMedium, TriangleAlert } from 'lucide-react';
import type { DispatchView } from '@parley/protocol';
import { S } from '../../shared/strings.js';
import { applyFocusTarget, buildFocusTargetDeps } from '../attention/focus-target.js';
import { AgentIcon } from '../components/AgentIcon.js';
import { relativeTimeAgo } from '../lib/relative-time.js';
import { AgentAvatar } from '../parley-agents/AgentAvatar.js';
import { BranchLine } from '../board/BranchLine.js';
import { missingReviewReport, resolveTaken } from '../board/board-model.js';
import type { BoardBridge } from '../board/board-store.js';
import { dispatchAction } from '../board/dispatch-store.js';
import type { SendTarget } from '../board/board-send.js';
import { ATTEMPTS_MAX, countdownProgress, dispatchLine, providerName, waitLine } from '../board/dispatch-text.js';
import { targetInfo } from '../board/target-info.js';
import { useCardRun } from '../board/use-card-run.js';
import { useActivityStore } from '../store/activity.js';
import { useWorksStore } from '../store/works.js';
import { Button } from '../ui/button.js';
import { Textarea } from '../ui/textarea.js';
import { DEFAULT_DISPLAY, type CardFields } from './filters.js';
import { taskCard } from './task-activity.js';
import { LabelsContext } from './task-extras.js';
import { usePlanningData } from './planning.js';
import { agentIsOwner, movedByHand, taskState } from './task-state.js';
import { VendorError, vendorRefusal } from './VendorError.js';
import { flowLine } from './flow-line.js';
import { LabelChip } from './TaskLabels.js';
import { isOverdue, type FlowTask } from './task-model.js';
import { TaskMenu } from './TaskMenu.js';

/** Записи задач, которые ведёт вызывающий: пока метода нет, нет и действия. */
export interface TaskCardActions {
  onOpen?(task: FlowTask): void;
  onAccept?(task: FlowTask): void;
  /** `false` — возврат не записан: замечание остаётся. */
  onReturn?(task: FlowTask, note: string): boolean | void | Promise<boolean | void>;
  onMove?(task: FlowTask, to: FlowTask['column']): void;
  onDue?(task: FlowTask, date: string | null): void;
  onSend?(task: FlowTask, target: SendTarget): void;
  onAssign?(task: FlowTask): void;
  onDelete?(task: FlowTask): void;
  /** Отметить задачу для общих действий; `range` — щелчок с Shift. Даёт доска. */
  onSelect?(task: FlowTask, range: boolean): void;
  onStartRule?(task: FlowTask): void;
  onPriority?(task: FlowTask, priority: FlowTask['priority']): void;
  /** Цель или цикл задачи. */
  onPlan?(task: FlowTask, to: { goalId?: string | null; cycleId?: string | null }): void;
}

/**
 * Щелчок с Shift или Cmd/Ctrl выбирает задачу и не открывает её. Меню задачи рисуется порталом вне разметки карточки,
 * поэтому его щелчки сюда не попадают; поле замечания оставляет себе Shift для выделения текста.
 */
export function selectionProps(task: FlowTask, onSelect: TaskCardActions['onSelect']): Pick<React.HTMLAttributes<HTMLElement>, 'onClickCapture' | 'onMouseDownCapture'> {
  if (onSelect === undefined) return {};
  const taken = (event: React.MouseEvent): boolean => (event.shiftKey || event.metaKey || event.ctrlKey)
    && event.currentTarget.contains(event.target as Node) && (event.target as HTMLElement).closest('input, textarea') === null;
  return {
    // Иначе Shift растягивает выделение текста по доске.
    onMouseDownCapture: event => { if (event.shiftKey && taken(event)) event.preventDefault(); },
    onClickCapture: event => {
      if (!taken(event)) return;
      event.preventDefault();
      event.stopPropagation();
      onSelect(task, event.shiftKey);
    },
  };
}

/** Щелчок мимо своих кнопок и полей открывает задачу. Меню рисуется порталом вне карточки, а выделенный мышью текст читают. */
function cardClick(event: React.MouseEvent<HTMLElement>): boolean {
  const target = event.target as Element;
  const selection = window.getSelection();
  return !event.defaultPrevented && event.currentTarget.contains(target) && target.closest('button, a, input, textarea, select, summary') === null
    && (selection === null || selection.isCollapsed || !event.currentTarget.contains(selection.anchorNode));
}

export interface TaskCardProps {
  selected?: boolean | undefined;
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

export const TaskCard = memo(function TaskCard({ bridge, projectPath, task, today, actions = NO_ACTIONS, rule, fields = DEFAULT_DISPLAY.fields, selected }: TaskCardProps): JSX.Element {
  const card = taskCard(task, projectPath);
  const { state } = card;
  const entries = useWorksStore(s => s.entries);
  const labels = useContext(LabelsContext).filter(label => task.labelIds.includes(label.id));
  const planning = usePlanningData();
  const plan = [
    fields.goal ? planning.goals?.find(goal => goal.id === task.goalId)?.name : undefined,
    fields.cycle ? planning.cycles?.find(cycle => cycle.id === task.cycleId)?.name : undefined,
  ].filter((name): name is string => name !== undefined);
  const blocked = state !== 'done' && task.blockedBy.length > 0;
  const byRef = useActivityStore(s => state === 'in-progress' && task.taken !== undefined ? s.byRef : NO_ACTIVITY);
  const inWork = state === 'in-progress' || state === 'review';
  const cardRun = useCardRun(bridge, card, state === 'in-progress' ? targetInfo(resolveTaken(task.taken, card.project, entries), byRef, new Date()) : null);
  const {
    alive, last, reviewFailure, agentOutcome, dispatch, agent, node, now, line, branch, ownLive, capturing, ownCard,
    ownSessionEnded, retryRow, returnFailed, review, target,
  } = cardRun;
  const gone = target === null || target.gone;
  const targetLost = state === 'in-progress' && (target !== null || task.taken !== undefined) && gone;
  const act = (method: Parameters<typeof dispatchAction>[1], row: DispatchView): void => { void dispatchAction(bridge, method, row, projectPath); };

  // У команды нет сессии-получателя: замечание становится критерием запуска.
  const teamRun = task.execution.flow?.runId;
  const analysis = task.execution.analysis && task.execution.flow !== undefined;
  const returnKey = state !== 'review' || analysis || actions.onReturn === undefined ? null
    : teamRun !== undefined ? JSON.stringify([task.id, teamRun, card.item.review])
      : !gone && !ownCard && !capturing ? JSON.stringify([task.id, card.item.review, task.taken, target.focus]) : null;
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

  const overdue = isOverdue(task, today);
  // Агент и есть исполнитель задачи: о том, кто работает, — одна строка, без отдельной цели.
  const ownedByAgent = agentIsOwner(task, cardRun);
  const byHand = movedByHand(task);
  const openTarget = ownedByAgent && !gone && !ownLive ? target : null;
  const { text: status } = taskState(task, cardRun);
  const refused = state === 'done' ? undefined : vendorRefusal(cardRun);
  const team = flowLine(task);
  const flow = task.execution.flow;
  const showTarget = inWork && !byHand && !ownedByAgent && (target !== null || task.taken !== undefined) && !(gone && ownSessionEnded);
  return (
    <article ref={node as unknown as React.RefObject<HTMLElement>} tabIndex={-1} data-task={task.number} aria-label={`${task.number} ${task.title}`}
      className={`group flex min-w-0 flex-col gap-1.5 rounded-lg border border-border bg-card p-2.5 text-sm ${actions.onOpen === undefined ? '' : 'cursor-pointer'} data-[attention]:border-primary/30 data-[attention]:bg-primary/10 data-[selected]:ring-2 data-[selected]:ring-ring`}
      {...selectionProps(task, actions.onSelect)} onClick={actions.onOpen === undefined ? undefined : event => { if (cardClick(event)) actions.onOpen?.(task); }} data-selected={selected === true ? '' : undefined}
      data-blocked={blocked ? '' : undefined}
      data-attention={task.execution.flow?.waitReason != null || alive?.state === 'needs-you' || targetLost || returnFailed !== null || (state === 'review' && !capturing) ? '' : undefined}>
      <div className="flex min-h-6 min-w-0 items-center gap-1.5 text-xs text-muted-foreground">
        <span className="min-w-0 flex-1 truncate">{task.number}</span>
        <TaskMenu bridge={bridge} projectPath={projectPath} task={task} card={card} run={cardRun} actions={actions} rule={rule} selected={selected} />
        {fields.priority && task.priority !== 'none' && <Priority value={task.priority} />}
      </div>
      {actions.onOpen === undefined
        ? <p className="line-clamp-3 min-w-0 font-medium [overflow-wrap:anywhere]">{task.title}</p>
        : <button type="button" className="line-clamp-3 min-w-0 text-left font-medium [overflow-wrap:anywhere]" onClick={() => actions.onOpen?.(task)}>{task.title}</button>}
      {fields.due && task.dueDate !== null && (
        <div className="flex min-w-0 flex-wrap items-center gap-x-2 text-xs text-muted-foreground">
          <span className={overdue ? 'text-destructive' : undefined} data-task-due={overdue ? 'overdue' : ''}>
            {(overdue ? S.flow.overdue : S.flow.due)(dayText(task.dueDate))}
          </span>
        </div>
      )}
      {(labels.length > 0 || task.items.total > 0) && (
        <div className="flex min-w-0 flex-wrap items-center gap-1 text-xs text-muted-foreground">
          {labels.map(label => <LabelChip key={label.id} label={label} />)}
          {task.items.total > 0 && <span data-task-progress title={S.flow.extras.subtasks}>{S.flow.extras.progress(task.items.done, task.items.total)}</span>}
        </div>
      )}
      {plan.length > 0 && <div className={muted} data-task-plan="">{plan.join(' · ')}</div>}
      {blocked && <div className="min-w-0 text-xs font-medium text-destructive [overflow-wrap:anywhere]" data-task-blocked>{S.flow.extras.blockedBy(task.blockedBy.join(', '))}</div>}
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
      {byHand && <div className={muted} data-task-by-hand>{status}</div>}
      {team !== '' && <div className={`line-clamp-2 ${muted}`} title={team} data-task-flow={flow?.state ?? 'proposal'}>{team}</div>}
      {refused !== undefined && <VendorError bridge={bridge} projectPath={projectPath} row={refused} />}
      {refused === undefined && !byHand && dispatch !== null && dispatch !== reviewFailure && status !== '' && (agent != null || state === 'backlog' || state === 'in-progress') && (
        <div className={`flex flex-col gap-0.5 ${muted}`} data-task-run={dispatch.state}>
          <span className="line-clamp-3" title={status}>{status}</span>
          {agent != null && dispatch.state === 'waiting' && (
            <progress className="h-1 w-full overflow-hidden rounded-full accent-primary" aria-label={line} value={countdownProgress(dispatch, now)} max={100} />
          )}
          {state === 'backlog' && waitLine(dispatch) !== '' && <span className="line-clamp-3" title={waitLine(dispatch)}>{waitLine(dispatch)}</span>}
        </div>
      )}
      {fields.result && branch !== null && <BranchLine result={branch} />}
      {refused === undefined && agentOutcome === null && returnFailed !== null && (
        <div className={`line-clamp-3 ${muted}`} data-task-run="return-failed">{dispatchLine(returnFailed, now, null)}</div>
      )}
      {refused === undefined && agentOutcome === null && state === 'backlog' && alive === null && last !== null && (
        <div className={`line-clamp-3 ${muted}`} data-task-run={last.state}>{dispatchLine(last, now, null)}</div>
      )}
      {refused === undefined && retry !== null && (retry.trigger === 'schedule'
        ? <span className={muted}>{S.board.dispatch.scheduledCardRetry}</span>
        : attemptsUsed
          ? retry.reason !== 'attempts-used' && <span className={muted}>{S.board.dispatch.attemptsUsed(ATTEMPTS_MAX)}</span>
          : <div><Button type="button" size="sm" data-card-action="dispatch-start-again" onClick={() => act('board.dispatch.retry', retry)}>{S.board.dispatch.startAgain}</Button></div>
      )}
      {fields.result && !byHand && (flow === undefined || flow.state === 'released') && review !== null && card.item.review !== undefined && (
        <p className={`line-clamp-3 whitespace-pre-line ${muted}`}>
          {review.author === null ? missingReviewReport(review.target)
            : `${review.author.label}: ${review.author.summary?.trim() || S.board.reviewResult.artifacts}`}
        </p>
      )}
      {state === 'review' && analysis && (
        <div className="flex flex-wrap gap-1.5">
          {actions.onOpen !== undefined && <Button type="button" size="sm" data-card-action="read" onClick={() => actions.onOpen?.(task)}>{S.flow.needs.read}</Button>}
          {actions.onAccept !== undefined && <Button type="button" size="sm" variant="outline" data-card-action="close" onClick={() => actions.onAccept?.(task)}>{S.flow.needs.close}</Button>}
        </div>
      )}
      {state === 'review' && !analysis && !capturing && draft === null && (actions.onAccept !== undefined || returnKey !== null || byHand) && (
        <div className="flex flex-wrap gap-1.5">
          {actions.onAccept !== undefined && (
            <Button type="button" size="sm" data-card-action="accept" onClick={() => actions.onAccept?.(task)}>{S.board.accept}</Button>
          )}
          {byHand && actions.onMove !== undefined && (
            // Возвращать некому и нечего: задача просто уходит обратно в Backlog.
            <Button type="button" size="sm" variant="outline" data-card-action="return" onClick={() => actions.onMove?.(task, 'backlog')}>{S.board.return}</Button>
          )}
          {!byHand && returnKey !== null && (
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
      {card.item.review !== undefined && !byHand && <div className={muted}>{S.board.reported(relativeTimeAgo(card.item.review, now))}</div>}
      {reviewFailure !== null && (
        <div className="line-clamp-3 min-w-0 text-xs text-destructive [overflow-wrap:anywhere]" data-task-review-failed="">
          {S.board.reviewRunFailed(reviewFailure.detail || (reviewFailure.reason === null ? S.board.failed : S.board.dispatch.reason[reviewFailure.reason]))}
        </div>
      )}
      {state === 'done' && task.closed !== null && <div className={muted}>{S.board.doneOn(dayText(task.closed.at))}</div>}
    </article>
  );
});
