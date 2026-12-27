/**
 * Панель задачи справа от доски: поля, исполнитель, результат с приёмкой, история, удаление и перенос в другой проект.
 * Записи идут командами `tasks.*` с версией задачи; приёмку и возврат даёт вызывающий, как у карточки.
 */
import type { ParleyBridge } from '../../shared/bridge.js';
import { TaskDocuments } from './TaskDocuments.js';
import { TaskItems } from './TaskItems.js';
import { TaskLabels } from './TaskLabels.js';
import { TaskLinks } from './TaskLinks.js';
import type { Edit } from './task-edit.js';
import { LabelsContext, useDetails } from './task-extras.js';
import { useEffect, useRef, useState, useContext, type ReactNode } from 'react';
import { MoreHorizontal, X, Maximize2, Minimize2 } from 'lucide-react';
import type { TaskMethodParams } from '@parley/protocol';
import { decodeIpcError } from '../../shared/ipc-error.js';
import { S } from '../../shared/strings.js';
import { applyFocusTarget, buildFocusTargetDeps } from '../attention/focus-target.js';
import { AgentAvatar } from '../parley-agents/AgentAvatar.js';
import { useHostSupports } from '../lib/capabilities.js';
import { resolveTaken } from '../board/board-model.js';
import type { BoardBridge } from '../board/board-store.js';
import { CardReviewResult } from '../board/CardReviewResult.js';
import { dispatchAction } from '../board/dispatch-store.js';
import { dispatchSession, providerName, roleName } from '../board/dispatch-text.js';
import { targetInfo } from '../board/target-info.js';
import { useCardRun } from '../board/use-card-run.js';
import { useActivityStore } from '../store/activity.js';
import { useWorksStore } from '../store/works.js';
import { Button } from '../ui/button.js';
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from '../ui/dropdown-menu.js';
import { columnTitle } from './move-text.js';
import { taskCard } from './task-activity.js';
import type { FlowTask } from './task-model.js';
import { movedByHand, taskState } from './task-state.js';
import { VendorError, vendorRefusal } from './VendorError.js';
import type { FlowBridge } from './task-store.js';
import type { TaskCardActions } from './TaskCard.js';
import { TaskHistory } from './TaskHistory.js';
import { TaskProps } from './TaskProps.js';

export type TaskPatch = TaskMethodParams<'tasks.update'>['patch'];

export interface TaskPanelProps {
  bridge: FlowBridge;
  board: BoardBridge;
  projectId: string;
  projectPath: string;
  task: FlowTask;
  actions?: TaskCardActions | undefined;
  /** Куда задачу можно перенести; без списка пункта нет. */
  transferTargets?: readonly { projectId: string; title: string }[] | undefined;
  /** Задачи проекта: из них выбирают связь. */
  tasks?: readonly FlowTask[] | undefined;
  /** Выбор файлов окна для документов. */
  files?: Pick<ParleyBridge['app'], 'chooseFiles'> | undefined;
  /** Работа проекта, во вкладках которой открывается документ. */
  workKey?: string | undefined;
  /** Откуда раскрыли: подпись ссылки назад в полном виде. */
  backLabel?: string | undefined;
  /** Команда агентов: предложение и ход работы. `wide` — панель раскрыта на всю область. */
  team?: ReactNode | ((wide: boolean) => ReactNode);
  onClose(): void;
}

export function TaskPanel({ bridge, board, projectId, projectPath, task, actions = {}, transferTargets = [], tasks = [], files, workKey, team, backLabel, onClose }: TaskPanelProps): JSX.Element {
  const labels = useContext(LabelsContext);
  const details = useDetails(bridge, projectId, task.id, task.version);
  const [leaving, setLeaving] = useState<string | null>(null);
  const card = taskCard(task, projectPath);
  const entries = useWorksStore(s => s.entries);
  const activity = useActivityStore(s => s.byRef);
  const run = useCardRun(board, card, task.column === 'review' ? null : targetInfo(resolveTaken(task.taken, card.project, entries), activity, new Date()));
  const { alive, dispatch, agent, map, ownLive, target, dispatchRows } = run;
  const state = taskState(task, run);
  const byHand = movedByHand(task);
  // Работу команды принимают и возвращают в её разделе: второго блока приёмки нет.
  const byTeam = task.execution.flow !== undefined && task.execution.flow.state !== 'released';
  const refused = task.column === 'done' ? undefined : vendorRefusal(run);
  const [error, setError] = useState<string | null>(null);
  const [confirm, setConfirm] = useState<'delete' | 'stop' | null>(null);
  const [note, setNote] = useState<string | null>(null);
  const panel = useRef<HTMLElement | null>(null);
  const canCloseSession = useHostSupports('sessions.close');
  const [wide, setWide] = useState(false);
  // Раскрывать есть что только у задачи, отданной команде.
  const teamWork = task.execution.flow !== undefined || task.execution.stopped !== undefined;
  const full = wide && teamWork;
  const column = 'flex min-w-0 flex-col gap-3';

  // Открыли или сменили задачу: фокус в панели, прежние вопросы и ошибки не переезжают.
  useEffect(() => {
    panel.current?.focus();
    setError(null); setConfirm(null); setNote(null); setLeaving(null); setWide(false);
  }, [task.id]);

  /** Карточка той же доски: в другой вкладке лежит скрытая копия с тем же номером, фокус на неё не встаёт. */
  const ownCard = (): HTMLElement | null => {
    for (let node = panel.current?.parentElement; node != null; node = node.parentElement) {
      const found = node.querySelector<HTMLElement>(`[data-task="${task.number}"]`);
      if (found !== null) return found;
    }
    return null;
  };
  const close = (): void => {
    const target = ownCard();
    onClose();
    // Фокус возвращается на карточку, если она в разметке.
    queueMicrotask(() => target?.focus());
  };
  /** «← Board»: фокус уходит на карточку задачи; когда её нет в разметке — в панель. */
  const back = (): void => {
    setWide(false);
    queueMicrotask(() => (ownCard() ?? panel.current)?.focus());
  };
  // Карточка стоит вне панели: Esc с неё тоже закрывает.
  useEffect(() => {
    const key = (event: KeyboardEvent): void => {
      if (event.key === 'Escape' && !event.defaultPrevented && (event.target as Element).closest?.(`[data-task="${task.number}"]`)) close();
    };
    document.addEventListener('keydown', key);
    return () => document.removeEventListener('keydown', key);
  });
  const command = async (write: (commandId: string) => Promise<unknown>): Promise<boolean> => {
    setError(null);
    try {
      await write(crypto.randomUUID());
      return true;
    } catch (failure) {
      setError(decodeIpcError(failure).data?.['code'] === 'task-conflict' ? S.flow.panel.conflict : S.flow.panel.failed);
      return false;
    }
  };
  const change = (commandId: string) => ({ projectId, commandId, taskId: task.id, version: task.version });
  const save = (patch: TaskPatch): Promise<boolean> => command(id => bridge.call('tasks.update', { ...change(id), patch }));
  const edit: Edit = call => command(id => call(change(id)));
  const transfer = (toProjectId: string): void => {
    setLeaving(null);
    void command(id => bridge.call('tasks.transfer', { ...change(id), toProjectId })).then(done => { if (done) close(); });
  };
  // Что останется в этом проекте: человек видит это до переноса.
  const dropped = [
    ...(details?.links ?? []).map(link => `${S.flow.extras.linkKind[link.kind]} ${link.number}`),
    ...(details?.documents ?? []).filter(document => document.kind === 'project').map(document => document.path),
  ];

  const session = dispatch === null ? undefined : dispatchSession(dispatch, map);
  const sessionRef = dispatch !== null && session !== undefined
    ? { projectPath: dispatch.workProjectPath, workId: dispatch.workId, sessionId: session.id } : null;
  // Живая запись `own` сессию не открывает (Р10); ждущую запись отменяют, идущую — закрытием её сессии после вопроса.
  const focus = !ownLive && target !== null && !target.gone ? target.focus : null;
  const cancelRun = state.running && (alive?.state === 'waiting' || alive?.state === 'starting') ? alive : null;
  const closeRef = state.running && canCloseSession && session?.lifecycle !== 'closed' && (alive?.state === 'running' || alive?.state === 'needs-you') ? sessionRef : null;
  const busy = alive !== null;
  const targets = transferTargets.filter(row => row.projectId !== projectId);
  const canTransfer = task.column !== 'done' && !busy && targets.length > 0;
  const returnProjectPath = run.returnProjectPath;
  const canReturn = actions.onReturn !== undefined && returnProjectPath !== undefined && !run.ownCard && !run.capturing && target !== null && !target.gone;

  const fields = <TaskProps key={`fields:${task.id}`} part="fields" projectPath={projectPath} task={task} status={columnTitle(task.column)} save={save} />;

  return (
    <aside ref={panel} tabIndex={-1} aria-label={`${task.number} ${task.title}`} data-task-panel=""
      data-task-panel-wide={full ? '' : undefined}
      className={`flex h-full flex-col gap-3 overflow-y-auto bg-background p-(--space-4) [&>*]:shrink-0 [&_[data-panel-column]>*]:shrink-0 ${full
        ? '@container absolute inset-0 z-30 w-full [&>*]:w-full [&>*]:max-w-[1200px] [&>*]:self-center'
        : 'w-[400px] max-w-full shrink-0 border-l border-border @max-[900px]:absolute @max-[900px]:inset-y-0 @max-[900px]:right-0 @max-[900px]:z-20 @max-[900px]:shadow-lg'}`}
      onKeyDown={event => {
        if (event.key !== 'Escape' || event.defaultPrevented) return;
        const element = event.target as HTMLElement;
        // Сначала из поля, потом из панели.
        if (element.matches('input, textarea, select')) { panel.current?.focus(); return; }
        // Из полного вида — сначала в узкую панель.
        if (full) { setWide(false); panel.current?.focus(); return; }
        close();
      }}>
      <header className="flex items-center gap-2">
        {full && backLabel !== undefined && (
          <button type="button" data-panel-back="" onClick={back} className="rounded-full px-2 py-1 text-[12.5px] hover:bg-foreground/10">← {backLabel}</button>
        )}
        <span className="text-[12.5px] text-muted-foreground">{task.number}</span>
        <span className="flex-1" />
        {teamWork && (
          <button type="button" data-panel-wide="" aria-label={full ? S.flow.team.full.back : S.flow.team.full.open} title={full ? S.flow.team.full.back : S.flow.team.full.open}
            aria-pressed={full} onClick={() => setWide(!full)} className="inline-flex size-8 items-center justify-center rounded-full hover:bg-foreground/10">
            {full ? <Minimize2 className="size-4" aria-hidden="true" /> : <Maximize2 className="size-4" aria-hidden="true" />}
          </button>
        )}
        {(!busy || canTransfer) && (
          <DropdownMenu>
            <DropdownMenuTrigger asChild>
              <button type="button" aria-label={S.flow.cardMenu(task.number)} className="inline-flex size-8 items-center justify-center rounded-full hover:bg-foreground/10">
                <MoreHorizontal className="size-4" aria-hidden="true" />
              </button>
            </DropdownMenuTrigger>
            <DropdownMenuContent align="end">
              {canTransfer && targets.map(row => (
                <DropdownMenuItem key={row.projectId} data-panel-action="transfer"
                  onSelect={() => { if (dropped.length === 0) transfer(row.projectId); else setLeaving(row.projectId); }}>
                  {S.flow.panel.transferTo(row.title)}
                </DropdownMenuItem>
              ))}
              {!busy && <DropdownMenuItem data-panel-action="delete" onSelect={() => setConfirm('delete')}>{S.board.delete}</DropdownMenuItem>}
            </DropdownMenuContent>
          </DropdownMenu>
        )}
        <button type="button" aria-label={S.common.close} onClick={close} className="inline-flex size-8 items-center justify-center rounded-full hover:bg-foreground/10">
          <X className="size-4" aria-hidden="true" />
        </button>
      </header>
      {error !== null && <p role="status" className="text-sm text-destructive">{error}</p>}
      {confirm === 'delete' && (
        <div className="flex flex-wrap items-center gap-2 text-sm">
          <span>{S.board.deleteConfirm}</span>
          <Button type="button" size="sm" variant="secondary" onClick={() => setConfirm(null)}>{S.board.cancel}</Button>
          <Button type="button" size="sm" variant="destructive" data-panel-action="delete-confirm"
            onClick={() => { setConfirm(null); void command(id => bridge.call('tasks.remove', change(id))).then(done => { if (done) close(); }); }}>{S.board.delete}</Button>
        </div>
      )}
      {leaving !== null && (
        <div className="flex flex-col gap-1.5 text-sm" data-transfer-confirm>
          <span>{S.flow.extras.dropped}</span>
          {dropped.map(line => <span key={line} className="text-xs text-muted-foreground [overflow-wrap:anywhere]">{line}</span>)}
          <div className="flex gap-1.5">
            <Button type="button" size="sm" variant="secondary" onClick={() => setLeaving(null)}>{S.board.cancel}</Button>
            <Button type="button" size="sm" data-panel-action="transfer-confirm" onClick={() => transfer(leaving)}>{S.flow.extras.move}</Button>
          </div>
        </div>
      )}
      {/* В полном виде две колонки: слева ход работы, справа свойства; узко — одна. В узкой панели обёрток не видно. */}
      <div className={full ? 'grid grid-cols-1 items-start gap-x-7 gap-y-3 @min-[760px]:grid-cols-[minmax(0,1fr)_290px]' : 'contents'}>
      <div className={full ? column : 'contents'} data-panel-column="work">
      <TaskProps key={`title:${task.id}`} part="title" projectPath={projectPath} task={task} status={columnTitle(task.column)} save={save} />
      {!full && fields}
      {byHand && <p className="text-sm text-muted-foreground">{state.text}</p>}
      {!byHand && (dispatch !== null || focus !== null) && (
        <section className="flex flex-col gap-2 rounded-lg border border-border p-3" aria-label={S.flow.panel.executor}>
          <h3 className="text-xs font-medium uppercase text-muted-foreground">{S.flow.panel.executor}</h3>
          {dispatch !== null && (agent != null
            ? (
              <div className="flex items-center gap-2 text-xs">
                <AgentAvatar agent={agent} size="xs" />
                <span><strong>{agent.name}</strong> · {providerName(dispatch.provider)} · {S.parleyAgents.modes[agent.mode]}</span>
              </div>
            )
            : <p className="text-xs font-medium">{roleName(dispatch)} · {providerName(dispatch.provider)}</p>)}
          {dispatch === null && target !== null && <p className="text-sm">{target.label}</p>}
          {refused !== undefined
            ? <VendorError bridge={board} projectPath={projectPath} row={refused} />
            : state.text !== '' && <p className="text-xs [overflow-wrap:anywhere]" data-panel-state>{state.text}</p>}
          <div className="flex flex-wrap gap-1.5">
            {focus !== null && <Button type="button" size="sm" onClick={() => applyFocusTarget(focus, buildFocusTargetDeps())}>{S.board.openSession}</Button>}
            {cancelRun !== null && (
              <Button type="button" size="sm" variant="secondary" onClick={() => { void dispatchAction(board, 'board.dispatch.cancel', cancelRun, projectPath); }}>{S.board.stopRun}</Button>
            )}
            {closeRef !== null && confirm !== 'stop' && <Button type="button" size="sm" variant="secondary" onClick={() => setConfirm('stop')}>{S.board.stopRun}</Button>}
          </div>
          {closeRef !== null && confirm === 'stop' && (
            <div className="flex flex-wrap items-center gap-2 text-sm">
              <span className="w-full">{S.board.stopRunConfirm}</span>
              <Button type="button" size="sm" variant="secondary" onClick={() => setConfirm(null)}>{S.board.cancel}</Button>
              <Button type="button" size="sm" variant="destructive" data-panel-action="stop-confirm"
                onClick={() => { setConfirm(null); void command(() => board.call('sessions.close', { ref: closeRef })); }}>{S.board.stopRun}</Button>
            </div>
          )}
        </section>
      )}
      {task.column === 'review' && !byTeam && (
        <>
          {!byHand && task.submittedAt && <CardReviewResult bridge={board} card={card} entries={entries} rows={dispatchRows ?? []} onClose={close} />}
          {note === null ? (
            <div className="flex flex-wrap gap-1.5">
              {actions.onAccept !== undefined && !run.capturing && <Button type="button" size="sm" onClick={() => actions.onAccept?.(task)}>{S.board.accept}</Button>}
              {byHand && actions.onMove !== undefined && <Button type="button" size="sm" variant="secondary" onClick={() => actions.onMove?.(task, 'backlog')}>{S.board.return}</Button>}
              {!byHand && canReturn && <Button type="button" size="sm" variant="secondary" onClick={() => setNote('')}>{S.board.return}</Button>}
            </div>
          ) : (
            <div className="flex flex-col gap-1.5">
              <textarea className="rounded-md border border-input bg-background p-2 text-sm" rows={3} autoFocus value={note}
                aria-label={S.board.returnNote} placeholder={S.board.returnNote} onChange={event => setNote(event.target.value)} />
              <div className="flex gap-1.5">
                <Button type="button" size="sm" disabled={note.trim() === ''} onClick={() => {
                  void Promise.resolve(actions.onReturn?.(task, note.trim())).then(done => { if (done !== false) setNote(null); }, () => {});
                }}>{S.board.returnSend}</Button>
                <Button type="button" size="sm" variant="secondary" onClick={() => setNote(null)}>{S.board.cancel}</Button>
              </div>
            </div>
          )}
        </>
      )}
      {typeof team === 'function' ? team(full) : team}
      </div>
      <div className={full ? column : 'contents'} data-panel-column="props">
      {full && fields}
      <TaskLabels key={`labels:${task.id}`} bridge={bridge} task={task} labels={labels} edit={edit} write={command} />
      {details !== null && (
        <>
          <TaskItems key={`items:${task.id}`} bridge={bridge} items={details.items} edit={edit} />
          <TaskLinks key={`links:${task.id}`} bridge={bridge} task={task} tasks={tasks} links={details.links} edit={edit} />
          <TaskDocuments key={`documents:${task.id}`} bridge={bridge} documents={details.documents} files={files} workKey={workKey} edit={edit} />
        </>
      )}
      {/* В полном виде ход записан на вкладке «Журнал»: второй раз его не повторяем. */}
      {!full && <TaskHistory bridge={bridge} projectId={projectId} projectPath={projectPath} taskId={task.id} version={task.version} />}
      </div>
      </div>
    </aside>
  );
}
