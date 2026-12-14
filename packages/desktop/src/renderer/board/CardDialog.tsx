/** Открытая карточка поверх доски: детали, назначение, действия и история. */
import { sessionNeed } from '@parley/core/attention';
import { backlogState } from '@parley/core/board-card';
import { refKey } from '@parley/protocol';
import * as DialogPrimitive from '@radix-ui/react-dialog';
import { X } from 'lucide-react';
import { useRef, useState } from 'react';
import { toast } from 'sonner';
import { S } from '../../shared/strings.js';
import { Badge } from '../ui/badge.js';
import { AgentAvatar } from '../parley-agents/AgentAvatar.js';
import { applyFocusTarget, buildFocusTargetDeps } from '../attention/focus-target.js';
import { useWorksStore } from '../store/works.js';
import { activityFor, useActivityStore } from '../store/activity.js';
import { useConsentsStore } from '../store/consents.js';
import { Button } from '../ui/button.js';
import { Dialog, DialogClose, DialogDescription, DialogFooter, DialogTitle } from '../ui/dialog.js';
import { Input } from '../ui/input.js';
import { Textarea } from '../ui/textarea.js';
import { useHostSupports } from '../lib/capabilities.js';
import { relativeTimeAgo } from '../lib/relative-time.js';
import { deleteCard, editCard, moveCard, moveCardToProject } from './board-actions.js';
import { cardKey, cardReviewResult } from './board-model.js';
import type { BoardCard } from './board-model.js';
import { useBoardProjects, useBoardStore } from './board-store.js';
import { dispatchAction, useDispatchStore } from './dispatch-store.js';
import { agentRun, runWait } from './dispatch-live.js';
import { cardAgentOutcome, cardDispatch, countdownProgress, dispatchHistory, dispatchLine, dispatchSession, isOwnLive, ownResult, providerName, roleName } from './dispatch-text.js';
import { BranchLine } from './BranchLine.js';
import { useSecondTick } from './dispatch-tick.js';
import { useDispatchProgressResult } from './use-dispatch-progress.js';
import { CardActivity } from './CardActivity.js';
import { CardReviewResult } from './CardReviewResult.js';
import { DelegateDialog } from './DelegateDialog.js';
import type { FocusTarget } from '../../shared/bridge.js';
import type { BoardBridge } from './board-store.js';
import { targetInfo, type TargetInfo } from './target-info.js';

export interface CardDialogProps { bridge: BoardBridge; card: BoardCard | null; target: TargetInfo | null; onClose(): void }

export function CardDialog({ bridge, card, target: otherTarget, onClose }: CardDialogProps): JSX.Element {
  const projects = useBoardProjects();
  const inboxPath = useBoardStore(state => state.inboxPath);
  const dispatchSupported = useDispatchStore(state => state.supported);
  const rows = useDispatchStore(state => card === null || !state.supported ? undefined : state.rows.get(card.project.projectPath));
  const entries = useWorksStore(state => state.entries);
  const activity = useActivityStore(state => state.byRef);
  const consents = useConsentsStore(state => state.cards);
  const panel = useRef<HTMLDivElement>(null);
  const [editing, setEditing] = useState<{ title: string; details: string } | null>(null);
  const [confirmDelete, setConfirmDelete] = useState(false);
  // `stopKey` — запуск, остановку которого человек подтвердил перед заменой агента; `null` — останавливать было нечего.
  const [changingAgent, setChangingAgent] = useState<{ stopKey: string | null } | null>(null);
  const [confirmChange, setConfirmChange] = useState<string | null>(null);
  const [confirmStop, setConfirmStop] = useState<string | null>(null);
  const reset = (): void => { setEditing(null); setConfirmDelete(false); setChangingAgent(null); setConfirmChange(null); setConfirmStop(null); };
  // Правка и подтверждение удаления принадлежат своей карточке: другая (или никакая) их не наследует.
  const key = card === null ? null : cardKey(card);
  const [shownKey, setShownKey] = useState(key);
  if (shownKey !== key) { setShownKey(key); reset(); }
  // Все пути закрытия идут через `close`, иначе форма прежней карточки переживёт закрытие.
  const close = (): void => { reset(); onClose(); };
  const item = card?.item;
  const id = item?.id ?? null;
  const { alive, last } = cardDispatch(rows ?? [], id);
  const dispatch = alive ?? cardAgentOutcome(rows ?? [], id) ?? last;
  const agent = dispatch?.agent;
  const map = dispatch === null ? null
    : entries.find(entry => entry.projectPath === dispatch.workProjectPath && entry.map.work.id === dispatch.workId)?.map ?? null;
  const session = dispatch === null ? undefined : dispatchSession(dispatch, map);
  const wait = runWait(alive, entries, activity, consents);
  const run = agentRun(alive, map, activity);
  const dispatchRef = dispatch !== null && session !== undefined
    ? { projectPath: dispatch.workProjectPath, workId: dispatch.workId, sessionId: session.id } : null;
  const live = dispatchRef === null ? null : activityFor(activity, dispatchRef)?.activity ?? null;
  const needDetail = session === undefined ? null : sessionNeed(session, live)?.detail ?? null;
  // Совпадает с ключом активности карточки, но панель читает историю и вне состояния working.
  const stamp = session === undefined ? null : JSON.stringify([session.startedAtProcess, live?.lastEventAt, live?.turnBoundaryAt]);
  const progress = useDispatchProgressResult(bridge, panel, dispatchRef, stamp, 'panel');
  const category = wait === null && run?.stamp != null ? progress?.current?.category ?? null : null;
  const ticking = alive?.state === 'waiting' || (agent != null && alive?.state === 'running' && wait === null);
  const tick = useSecondTick(ticking);
  const now = ticking ? tick : new Date();
  const line = dispatch === null ? '' : dispatchLine(dispatch, now, map, wait, { category });
  const branch = ownResult(dispatch);
  const target = card?.state === 'review'
    ? targetInfo(cardReviewResult(card, entries, dispatchSupported ? rows : []).target, activity, now) : otherTarget;
  const targetFocus = target !== null && !target.gone && target.focus.kind === 'session' ? target.focus : null;
  // Живая запись `own`: только «Stop», без «Open session» — любой вопрос агента хост превращает в остановку (Р10).
  const sessionFocus: FocusTarget | null = isOwnLive(alive) ? null
    : card?.state === 'review' ? targetFocus
    : dispatchRef !== null && session?.lifecycle !== 'closed' && map?.work.status === 'active' ? { kind: 'session', ref: dispatchRef }
    : dispatch === null ? targetFocus : null;
  const canCloseSession = useHostSupports('sessions.close');
  const running = alive?.state === 'running' || alive?.state === 'needs-you';
  const closeRef = canCloseSession && session?.lifecycle !== 'closed' && running ? dispatchRef : null;
  const stopKey = closeRef === null ? null : JSON.stringify([alive?.id, refKey(closeRef)]);
  // Агент работает, а его сессию закрыть нечем (её нет в карте или хост не умеет): замена оставила бы двоих.
  const unstoppable = running && closeRef === null && session?.lifecycle !== 'closed';
  const askingChange = stopKey !== null && confirmChange === stopKey;
  const cancelRun = alive?.state === 'waiting' || alive?.state === 'starting' ? alive : null;
  const canAssign = dispatchSupported && card !== null && !card.project.inbox && (
    agent != null || (card.state === 'backlog' && dispatch === null)
  );
  // Цели нет среди работ — в истории остаётся номер, куда ушла карточка (`taken`).
  const sentLabel = target?.label ?? item?.taken;
  const history: string[] = [];
  if (item !== undefined) {
    if (item.created !== undefined) history.push(S.board.created(relativeTimeAgo(item.created, now)));
    if (item.sent !== undefined && sentLabel !== undefined) history.push(S.board.sentTo(sentLabel, relativeTimeAgo(item.sent, now)));
    if (item.review !== undefined) history.push(S.board.reviewAt(relativeTimeAgo(item.review, now)));
    if (item.done !== undefined) history.push(S.board.doneOn(item.done));
    if (id !== null && rows !== undefined) {
      history.push(...dispatchHistory(rows.filter(row => row.cardId === id), now));
    }
  }
  return (
    <Dialog open={card !== null} onOpenChange={open => { if (!open) close(); }}>
      {card !== null && item !== undefined && (
        <>
          <DialogPrimitive.Overlay data-card-panel-overlay="" className="fixed inset-0 z-40 bg-transparent" />
          <DialogPrimitive.Content ref={panel}
            className="absolute inset-y-0 right-0 z-40 flex w-[372px] max-w-full flex-col gap-3 border-l bg-background p-(--space-4) shadow-lg">
            <DialogClose type="button" aria-label={S.common.close}
              className="absolute right-(--space-4) top-(--space-4) inline-flex size-8 items-center justify-center rounded-full border hover:bg-accent">
              <X className="size-4" aria-hidden="true" />
            </DialogClose>
            <div className="scrollbar-sleek flex min-h-0 flex-1 flex-col gap-3 overflow-y-auto p-1 -m-1 [&>*]:shrink-0">
              <header className="flex shrink-0 flex-col gap-2 pr-10">
                <div className="flex flex-wrap items-center gap-2">
                  {id !== null && <Badge>{id}</Badge>}
                  <Badge>{S.board.columns[card.state === 'in-progress' ? 'inProgress' : card.state]}</Badge>
                </div>
                <DialogTitle>{item.title}</DialogTitle>
                <DialogDescription>{card.project.title} · {item.by !== undefined ? S.board.byAgent(item.by) : S.board.byHuman}</DialogDescription>
              </header>
              {card.state === 'review' && <CardReviewResult key={cardKey(card)} bridge={bridge} card={card} entries={entries} rows={rows ?? []} onClose={close} />}
              {editing !== null ? (
                <div className="flex flex-col gap-2">
                  <label className="flex flex-col gap-1 text-xs font-medium text-muted-foreground">{S.board.taskField}
                    <Input value={editing.title} data-card-field="title" onChange={event => setEditing({ ...editing, title: event.target.value })} />
                  </label>
                  <label className="flex flex-col gap-1 text-xs font-medium text-muted-foreground">{S.board.detailsField}
                    <Textarea value={editing.details} rows={4} data-card-field="details" onChange={event => setEditing({ ...editing, details: event.target.value })} />
                  </label>
                  <div className="flex justify-end gap-2">
                    <Button type="button" variant="outline" size="sm" data-card-action="edit-cancel" onClick={() => setEditing(null)}>{S.board.cancel}</Button>
                    <Button type="button" size="sm" data-card-action="edit-save" disabled={editing.title.trim() === ''}
                      onClick={() => {
                        const patch: { title?: string; details?: string } = {};
                        if (editing.title.trim() !== item.title) patch.title = editing.title.trim();
                        if (editing.details !== item.details) patch.details = editing.details;
                        setEditing(null);
                        if (Object.keys(patch).length > 0) void editCard(bridge, card, patch);
                      }}>{S.board.save}</Button>
                  </div>
                </div>
              ) : item.details !== '' && <p className="whitespace-pre-wrap text-sm [overflow-wrap:anywhere]">{item.details}</p>}
              {(dispatch !== null || sessionFocus !== null) && (
                <div className="flex shrink-0 flex-col gap-2 rounded-lg border p-3">
                  {dispatch !== null && agent != null && (
                    <div className="flex items-center gap-2 text-xs" data-board-agent="">
                      <AgentAvatar agent={agent} size="xs" />
                      <div className="min-w-0 [overflow-wrap:anywhere]">
                        <strong>{agent.name}</strong>{' · '}
                        <span className="text-muted-foreground">{providerName(dispatch.provider)} · {S.parleyAgents.modes[agent.mode]}</span>
                      </div>
                    </div>
                  )}
                  {dispatch !== null && agent == null && <p className="text-xs font-medium">{roleName(dispatch)} · {providerName(dispatch.provider)}</p>}
                  {dispatch !== null && line !== '' && (
                    <div className="flex flex-col gap-1 rounded-md bg-muted p-2 text-xs [overflow-wrap:anywhere]" data-board-dispatch={dispatch.state}>
                      <span>{line}</span>
                      {agent != null && dispatch.state === 'waiting' && (
                        <progress className="h-1 w-full overflow-hidden rounded-full accent-primary" aria-label={line}
                          value={countdownProgress(dispatch, now)} max={100} />
                      )}
                    </div>
                  )}
                  {branch !== null && <BranchLine result={branch} />}
                  {(sessionFocus !== null || cancelRun !== null || closeRef !== null) && (
                    <div className="flex flex-wrap gap-2">
                      {sessionFocus !== null && (
                        <Button type="button" size="sm" onClick={() => {
                          if (applyFocusTarget(sessionFocus, buildFocusTargetDeps())) close();
                        }}>{S.board.openSession}</Button>
                      )}
                      {cancelRun !== null && (
                        <Button type="button" variant="outline" size="sm"
                          onClick={() => { void dispatchAction(bridge, 'board.dispatch.cancel', cancelRun, card.project.projectPath); }}>
                          {S.board.stopRun}
                        </Button>
                      )}
                      {stopKey !== null && confirmStop !== stopKey && (
                        <Button type="button" variant="outline" size="sm" onClick={() => setConfirmStop(stopKey)}>
                          {S.board.stopRun}
                        </Button>
                      )}
                    </div>
                  )}
                  {closeRef !== null && confirmStop === stopKey && (
                    <>
                      <p className="text-sm">{S.board.stopRunConfirm}</p>
                      <div className="flex flex-wrap gap-2">
                        <Button type="button" variant="outline" size="sm" onClick={() => setConfirmStop(null)}>{S.board.cancel}</Button>
                        <Button type="button" variant="destructive" size="sm" onClick={() => {
                          setConfirmStop(null);
                          void bridge.call('sessions.close', { ref: closeRef }).catch(() => toast(S.board.changed));
                        }}>{S.board.stopRun}</Button>
                      </div>
                    </>
                  )}
                </div>
              )}
              <CardActivity history={history} progress={progress} hasSession={dispatchRef !== null} needDetail={needDetail} />
              {card.state === 'backlog' && (
                <label className="flex flex-col gap-1 text-xs font-medium text-muted-foreground">{S.board.moveProject}
                  <select value="" data-card-field="project" className="h-8 rounded-md border bg-background px-2 text-sm text-foreground"
                    onChange={event => {
                      const path = event.target.value;
                      if (path === '') return;
                      close();
                      void moveCardToProject(bridge, card, path);
                    }}>
                    <option value="">{S.board.projectField}</option>
                    {projects.filter(project => project.key !== card.project.key && !project.inbox).map(project => (
                      <option key={project.key} value={project.projectPath}>{project.title}</option>
                    ))}
                    {!card.project.inbox && inboxPath !== null && <option value={inboxPath}>{S.board.noProject}</option>}
                  </select>
                </label>
              )}
            </div>
            <DialogFooter className="flex-row flex-wrap justify-start sm:justify-start">
              {askingChange ? (
                <>
                  <span className="w-full text-sm">{S.board.stopRunConfirm}</span>
                  <Button type="button" variant="outline" size="sm" onClick={() => setConfirmChange(null)}>{S.board.cancel}</Button>
                  <Button type="button" variant="destructive" size="sm"
                    onClick={() => { setConfirmChange(null); setChangingAgent({ stopKey }); }}>{S.board.changeAgent}</Button>
                </>
              ) : <>
              {!confirmDelete && card.state !== 'backlog' && (
                <Button type="button" variant="outline" size="sm"
                  onClick={() => { void moveCard(bridge, card, 'backlog'); }}>{S.board.backToBacklog}</Button>
              )}
              {!confirmDelete && canAssign && (
                <Button type="button" variant="outline" size="sm" disabled={alive?.state === 'returning' || unstoppable}
                  onClick={() => {
                    if (stopKey === null) { setChangingAgent({ stopKey }); return; }
                    setConfirmStop(null); setConfirmDelete(false); setConfirmChange(stopKey);
                  }}>
                  {agent == null ? S.board.dispatch.assignAgent : S.board.changeAgent}
                </Button>
              )}
              {confirmDelete ? (
                <>
                  <span className="self-center text-sm">{S.board.deleteConfirm}</span>
                  <Button type="button" variant="outline" size="sm" data-card-action="delete-cancel" onClick={() => setConfirmDelete(false)}>{S.board.cancel}</Button>
                  <Button type="button" variant="destructive" size="sm" data-card-action="delete-confirm"
                    onClick={() => { close(); void deleteCard(bridge, card); }}>{S.board.delete}</Button>
                </>
              ) : (
                <>
                  <Button type="button" variant="outline" size="sm" data-card-action="edit" disabled={editing !== null}
                    onClick={() => setEditing({ title: item.title, details: item.details })}>{S.board.edit}</Button>
                  <Button type="button" variant="outline" size="sm" data-card-action="delete" onClick={() => setConfirmDelete(true)}>{S.board.delete}</Button>
                </>
              )}
              </>}
            </DialogFooter>
          </DialogPrimitive.Content>
          {changingAgent !== null && <DelegateDialog bridge={bridge} card={card} open onClose={() => setChangingAgent(null)}
            agentsOnly
            beforeDelegate={async (cardId, version) => {
              // Пока выбирали замену, запуск начался: без подтверждения его сессию не останавливаем.
              if (unstoppable || (stopKey !== null && stopKey !== changingAgent.stopKey)) {
                setChangingAgent(null);
                setConfirmChange(stopKey);
                throw { code: 'conflict', message: 'dispatch-started' };
              }
              const { projectPath } = card.project;
              // Не снимаем прежнее назначение, пока человек только выбирает замену.
              if (alive?.state === 'waiting' || alive?.state === 'starting') {
                await bridge.call('board.dispatch.cancel', { rowId: alive.id });
              }
              let current = { state: card.state, version };
              if (closeRef !== null) {
                await bridge.call('sessions.close', { ref: closeRef });
                // Хост мог уже сам вернуть карточку закрытой сессии: версия и колонка читаются заново.
                const fresh = await bridge.call('backlog.get', { projectPath });
                useBoardStore.getState().apply(fresh);
                const row = fresh.items.find(entry => entry.id === cardId);
                if (row !== undefined) current = { state: row.state ?? backlogState(row, { review: row.review }), version: fresh.version };
              }
              if (current.state !== 'backlog') {
                const snapshot = await bridge.call('backlog.move', { projectPath, id: cardId, version: current.version, to: 'backlog' });
                useBoardStore.getState().apply(snapshot);
              }
            }} />}
        </>
      )}
    </Dialog>
  );
}
