/** Карточка доски: заголовок, чип проекта, цель для «в работе» и «на проверке». */
import { useState } from 'react';
import { useDraggable } from '@dnd-kit/core';
import { MoreHorizontal } from 'lucide-react';
import { S } from '../../shared/strings.js';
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
import { moveCard, returnCard } from './board-actions.js';
import { cardKey, resolveTaken } from './board-model.js';
import type { BoardCard } from './board-model.js';
import { useBoardStore } from './board-store.js';
import type { BoardBridge } from './board-store.js';
import { dispatchAction, useDispatchStore } from './dispatch-store.js';
import { runWait } from './dispatch-live.js';
import { useSecondTick } from './dispatch-tick.js';
import { ATTEMPTS_MAX, cardDispatch, dispatchLine, waitLine } from './dispatch-text.js';
import { DelegateDialog } from './DelegateDialog.js';
import { SendToMenu } from './SendToMenu.js';
import type { ActivityByRef, TargetInfo } from './target-info.js';
import type { ConsentCard } from '@parley/protocol';

const NO_ACTIVITY: ActivityByRef = {};
const NO_CONSENTS: readonly ConsentCard[] = [];

export interface BoardCardViewProps { bridge: BoardBridge; card: BoardCard; target: TargetInfo | null; onOpen(card: BoardCard): void }

export function BoardCardView({ bridge, card, target, onOpen }: BoardCardViewProps): JSX.Element {
  const { item, project, state } = card;
  const showTarget = state === 'in-progress' || state === 'review';
  const entries = useWorksStore(s => s.entries);
  const sendingTo = useBoardStore(s => s.sending.get(cardKey(card)));
  const [returning, setReturning] = useState(false);
  const [delegating, setDelegating] = useState(false);
  const [note, setNote] = useState('');
  // Диспетчер: без флага хоста записей нет и карточка такая же, как раньше.
  const dispatchSupported = useDispatchStore(s => s.supported);
  const dispatchRows = useDispatchStore(s => s.rows.get(project.projectPath));
  const { alive, last } = dispatchSupported && dispatchRows !== undefined ? cardDispatch(dispatchRows, item.id ?? null) : { alive: null, last: null };
  // Отсчёт идёт раз в секунду только у карточки с ждущей записью.
  const now = useSecondTick(alive?.state === 'waiting');
  const dispatchMap = alive === null ? null : (entries.find(entry => entry.map.work.id === alive.workId && entry.projectPath === alive.workProjectPath)?.map ?? null);
  // Живое состояние нужно только карточке с `running`-записью; остальным селектор отдаёт стабильную пустоту и перерисовки нет.
  const needsLive = alive?.state === 'running';
  const activity = useActivityStore(s => (needsLive ? s.byRef : NO_ACTIVITY));
  const consents = useConsentsStore(s => (needsLive ? s.cards : NO_CONSENTS));
  const aliveLine = alive === null ? '' : dispatchLine(alive, now, dispatchMap, runWait(alive, entries, activity, consents));
  const returnFailed = last !== null && last.reason === 'return-failed' && state === 'in-progress' ? last : null;
  const taken = resolveTaken(item.taken, project, entries);
  // Цель пропала посреди Return…: поле уходит вместе с ней, Accept и Return… возвращаются на карточку.
  if (returning && taken === null) { setReturning(false); setNote(''); }
  const gone = target === null || target.gone;
  const targetLost = showTarget && (target !== null || item.taken !== undefined) && gone;
  const returnDisabled = taken === null || gone;
  // Тянуть можно только карточки Backlog, не ждущие отправки; порог PointerSensor сохраняет обычный клик.
  const data: DragSourceData = { item: { kind: 'card', projectPath: project.projectPath, id: item.id ?? null, index: card.index, title: item.title } };
  const { setNodeRef, listeners } = useDraggable({ id: dndId.card(cardKey(card)), data, disabled: state !== 'backlog' || sendingTo !== undefined });
  const toBacklog = (): void => { void moveCard(bridge, card, 'backlog'); };
  return (
    <li ref={setNodeRef} {...listeners} className="flex min-w-0 flex-col gap-1.5 rounded-lg bg-card p-2.5 text-sm" data-board-card={item.id ?? undefined}>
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
      {showTarget && (target !== null || item.taken !== undefined) && (
        <div className="flex min-w-0 items-center gap-1.5 text-xs text-muted-foreground">
          {target === null || target.gone ? (
            <span className="min-w-0 truncate">{S.board.targetGone}</span>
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
      {alive !== null && aliveLine !== '' && (state === 'backlog' || state === 'in-progress') && (
        <div className="flex min-w-0 flex-col gap-0.5 text-xs text-muted-foreground" data-board-dispatch={alive.state}>
          <span className={alive.state === 'waiting' ? 'min-w-0 truncate' : 'line-clamp-3 min-w-0 [overflow-wrap:anywhere]'} title={aliveLine}>{aliveLine}</span>
          {state === 'backlog' && waitLine(alive) !== '' && <span className="line-clamp-3 min-w-0 [overflow-wrap:anywhere]" title={waitLine(alive)}>{waitLine(alive)}</span>}
        </div>
      )}
      {returnFailed !== null && (
        <div className="line-clamp-3 min-w-0 [overflow-wrap:anywhere] text-xs text-muted-foreground" title={dispatchLine(returnFailed, now, null)} data-board-dispatch="return-failed">{dispatchLine(returnFailed, now, null)}</div>
      )}
      {state === 'backlog' && alive === null && last !== null && (
        <div className="line-clamp-3 min-w-0 [overflow-wrap:anywhere] text-xs text-muted-foreground" title={dispatchLine(last, now, null)} data-board-dispatch={last.state}>{dispatchLine(last, now, null)}</div>
      )}
      {state === 'backlog' && alive?.state === 'waiting' && (
        <div className="flex flex-wrap gap-1.5">
          <Button type="button" size="sm" data-card-action="dispatch-start-now" onClick={() => { void dispatchAction(bridge, 'board.dispatch.startNow', alive, project.projectPath); }}>{S.board.dispatch.startNow}</Button>
          <Button type="button" size="sm" variant="outline" data-card-action="dispatch-cancel" onClick={() => { void dispatchAction(bridge, 'board.dispatch.cancel', alive, project.projectPath); }}>{S.board.dispatch.cancel}</Button>
        </div>
      )}
      {state === 'backlog' && alive === null && last !== null && (
        <div className="flex flex-wrap gap-1.5">
          <Button type="button" size="sm" data-card-action="dispatch-start-again" disabled={last.attempts >= ATTEMPTS_MAX}
            {...(last.attempts >= ATTEMPTS_MAX ? { title: S.board.dispatch.attemptsUsed(ATTEMPTS_MAX) } : null)}
            onClick={() => { void dispatchAction(bridge, 'board.dispatch.retry', last, project.projectPath); }}>{S.board.dispatch.startAgain}</Button>
          <Button type="button" size="sm" variant="outline" data-card-action="dispatch-clear" onClick={() => { void dispatchAction(bridge, 'board.dispatch.clear', last, project.projectPath); }}>{S.board.dispatch.clear}</Button>
        </div>
      )}
      {state === 'backlog' && sendingTo !== undefined && <div className="min-w-0 truncate text-xs text-muted-foreground" data-board-sending="">{S.board.sending(sendingTo)}</div>}
      {state === 'backlog' && alive === null && (
        <div className="flex flex-wrap gap-1.5">
          <SendToMenu bridge={bridge} card={card} />
          {dispatchSupported && (
            <>
              <Button type="button" size="sm" variant="outline" data-card-action="delegate" disabled={project.inbox || sendingTo !== undefined}
                {...(project.inbox ? { title: S.board.dispatch.delegateInbox } : null)} onClick={() => setDelegating(true)}>{S.board.dispatch.delegate}</Button>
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
      {state === 'review' && !returning && (
        <div className="flex flex-wrap gap-1.5">
          <Button type="button" size="sm" data-card-action="accept" onClick={() => { void moveCard(bridge, card, 'done'); }}>{S.board.accept}</Button>
          <Button type="button" size="sm" variant="outline" data-card-action="return" disabled={returnDisabled}
            {...(returnDisabled ? { title: S.board.targetGone } : null)} onClick={() => setReturning(true)}>{S.board.return}</Button>
        </div>
      )}
      {state === 'review' && returning && taken !== null && (
        <div className="flex min-w-0 flex-col gap-1.5">
          <Textarea value={note} rows={3} placeholder={S.board.returnNote} aria-label={S.board.returnNote} onChange={event => setNote(event.target.value)} />
          <div className="flex gap-1.5">
            <Button type="button" size="sm" data-card-action="return-send" disabled={note.trim() === ''}
              onClick={() => { void returnCard(bridge, card, taken, note); }}>{S.board.returnSend}</Button>
            <Button type="button" size="sm" variant="outline" data-card-action="return-cancel" onClick={() => { setReturning(false); setNote(''); }}>{S.board.cancel}</Button>
          </div>
        </div>
      )}
      {state === 'review' && item.review !== undefined && <div className="text-xs text-muted-foreground">{S.board.reported(relativeTimeAgo(item.review, now))}</div>}
      {state === 'done' && item.done !== undefined && <div className="text-xs text-muted-foreground">{S.board.doneOn(item.done)}</div>}
    </li>
  );
}
