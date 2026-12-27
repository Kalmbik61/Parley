import { useEffect, useRef, useState } from 'react';
import { Ellipsis, Play } from 'lucide-react';
import { toast } from 'sonner';
import type { ParleyAgentsMethodResults, ScheduleView } from '@parley/protocol';
import type { ParleyBridge } from '../../shared/bridge.js';
import { S } from '../../shared/strings.js';
import { displayLocale } from '../../shared/app-locale.js';
import { hostMethods } from '../lib/capabilities.js';
import { isoMs } from '../lib/iso-time.js';
import { useHostStore } from '../store/host.js';
import { useWorksStore, listedWorks } from '../store/works.js';
import { useNow } from '../lib/use-now.js';
import { projectName } from '../lib/project-name.js';
import { relativeTime } from '../lib/relative-time.js';
import { Button } from '../ui/button.js';
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from '../ui/dropdown-menu.js';
import { Switch } from '../ui/switch.js';
import { AgentAvatar } from './AgentAvatar.js';
import { AgentProvider, useScheduleModel } from './AgentProvider.js';
import { openBoard } from './open-board.js';
import { ScheduleHistory } from './ScheduleHistory.js';
import { useParleyAgentsStore } from './agents-store.js';
import { BLOCK, BLOCK_HEADING } from './block-style.js';
import { hostSentence } from './run-text.js';
import {
  isWaiting, localScheduleDate, nextRuns, scheduleExpired, scheduleExpiry, scheduleResultEntries, scheduleRunBlocked,
  scheduleStateText, scheduleWhenText, localScheduleTime,
} from './schedule-text.js';

/** Какие методы есть у хоста: кнопка без метода не показывается. */
export interface ScheduleCapabilities { save: boolean; set: boolean; remove: boolean; run: boolean; cancel: boolean; history: boolean }

export interface ScheduleListProps {
  bridge: ParleyBridge;
  schedules: readonly ScheduleView[];
  budget: ParleyAgentsMethodResults['agents.schedules']['budget'] | null;
  /** Последнее чтение расписаний не удалось. */
  readFailed: boolean;
  can: ScheduleCapabilities;
  /** Без места — новое расписание; с местом — «Add» в группе работы. */
  onNew: (place?: SchedulePlace) => void;
  onEdit: (id: string) => void;
}

export interface SchedulePlace { projectPath: string; workId: string; title: string }

type Action = 'runNow' | 'pause' | 'resume' | 'delete' | 'cancelRun';

const BUTTON = 'shrink-0 rounded-md px-2 py-1 text-xs hover:bg-accent disabled:pointer-events-none disabled:opacity-50';

// Both views can act on the same timer, even if the user switches sections during the request.
const startingByBridge = new WeakMap<ParleyBridge, Set<string>>();

export async function runSavedSchedule(bridge: ParleyBridge, schedule: ScheduleView): Promise<'run' | 'card' | undefined> {
  const methods = hostMethods(useHostStore.getState().status);
  if (!methods.has('agents.runScheduleNow') || !methods.has('agents.schedules')) {
    throw new Error(S.parleyAgents.schedules.runUnavailable);
  }
  if (schedule.kind !== 'timer' || scheduleRunBlocked(schedule, Date.now()) !== null) return;
  const starting = startingByBridge.get(bridge) ?? new Set<string>();
  if (starting.has(schedule.id)) return;
  starting.add(schedule.id);
  startingByBridge.set(bridge, starting);
  try {
    const result = await bridge.call('agents.runScheduleNow', { id: schedule.id });
    if (result.kind === 'card' && schedule.workId !== null) {
      const { projectPath, workId } = schedule;
      const F = S.parleyAgents.runs.form;
      toast(F.cardCreated(result.cardId), {
        action: { label: F.openBoard, onClick: () => openBoard({ projectPath, id: workId }, result.cardId) },
      });
    }
    const store = useParleyAgentsStore.getState();
    if (result.kind === 'run' && hostMethods(useHostStore.getState().status).has('agents.runs')) void store.loadRuns(bridge);
    return result.kind;
  } finally {
    try {
      if (hostMethods(useHostStore.getState().status).has('agents.schedules')) {
        await useParleyAgentsStore.getState().loadSchedules(bridge);
      }
    } finally {
      starting.delete(schedule.id);
    }
  }
}

function ScheduleRow({ bridge, schedule, now, can, onEdit }: {
  bridge: ParleyBridge; schedule: ScheduleView; now: Date; can: ScheduleCapabilities; onEdit: (id: string) => void;
}): JSX.Element {
  const L = S.parleyAgents.schedules;
  /** Pause, Resume, Delete и Cancel run: один запрос за раз. */
  const [busy, setBusy] = useState(false);
  /** «Run now» в пути: он ждёт готовности провайдера до 30 секунд и не должен держать остальные кнопки. */
  const [runBusy, setRunBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [started, setStarted] = useState(false);
  const [confirmDelete, setConfirmDelete] = useState(false);
  /** Запрос в пути: второй клик в том же такте видит это раньше, чем перерисовка выключит кнопки. */
  const inflight = useRef(false);
  const inflightRun = useRef(false);
  const alive = useRef(true);
  useEffect(() => { alive.current = true; return () => { alive.current = false; }; }, []);

  const agent = useParleyAgentsStore(s => s.agents.find(row => row.stem === schedule.agent));
  const agentName = schedule.agentName ?? schedule.agent;
  const name = schedule.name || agentName;
  const when = scheduleWhenText(schedule);
  const [showHistory, setShowHistory] = useState(false);
  const timer = schedule.kind === 'timer';
  const expired = scheduleExpired(schedule, now.getTime());
  const expiry = timer ? isoMs(schedule.expiresAt) : null;
  const paused = schedule.state === 'paused' || expired;
  const needsResave = schedule.pauseReason === 'resave-required';
  const whenForResume = timer ? schedule.when ?? { every: schedule.everyMinutes } : null;
  const cannotResume = paused && !needsResave && whenForResume !== null
    && (nextRuns(whenForResume, now.getTime())[0]?.getTime() ?? Infinity) >= scheduleExpiry(now.getTime(), schedule.expiresDays);
  const model = useScheduleModel(schedule);
  const state = scheduleStateText(schedule, now.getTime());
  const runBlocked = timer ? scheduleRunBlocked(schedule, now.getTime()) : null;
  const waiting = isWaiting(schedule);
  const [last] = scheduleResultEntries({
    runs: schedule.lastRun == null ? [] : [schedule.lastRun],
    dispatches: schedule.lastDispatch === undefined ? [] : [schedule.lastDispatch],
  });
  const lastText = last === undefined ? L.noRuns : L.lastRun(last.state, relativeTime(last.at, now));
  /** Живой запуск расписания, который можно отменить с этой строки: его называет хост, последняя запись может быть пропуском. */
  const cancellableRunId = schedule.aliveRunId;

  /**
   * Один запрос на строку за раз, «Run now» — со своим флагом; ответ после ухода строки ничего не трогает; отказ показан
   * словами хоста.
   */
  const act = async (action: Action, call: () => Promise<unknown>): Promise<void> => {
    const flag = action === 'runNow' ? inflightRun : inflight;
    const setFlag = action === 'runNow' ? setRunBusy : setBusy;
    if (flag.current) return;
    flag.current = true;
    setFlag(true); setError(null); setStarted(false);
    try {
      await call();
      if (!alive.current) return;
      if (action !== 'runNow') void useParleyAgentsStore.getState().loadSchedules(bridge);
      if (action === 'delete') setConfirmDelete(false);
    } catch (err: unknown) {
      console.warn(`[parley] schedule ${action}`, err);
      if (alive.current) {
        setError(hostSentence(err, L.failed[action])); setConfirmDelete(false);
        // Отказ при отмене: запуск мог кончиться сам, строка устарела — список читается заново.
        if (action === 'cancelRun') void useParleyAgentsStore.getState().loadSchedules(bridge);
      }
    } finally {
      flag.current = false;
      if (alive.current) setFlag(false);
    }
  };

  const runNow = (): Promise<void> => act('runNow', async () => {
    const result = await runSavedSchedule(bridge, schedule);
    if (alive.current && result === 'run') setStarted(true);
  });
  const setState = (next: 'active' | 'paused'): Promise<void> =>
    act(next === 'paused' ? 'pause' : 'resume', () => bridge.call('agents.setSchedule', { id: schedule.id, state: next }));
  const cancelRun = (runId: string): Promise<void> => act('cancelRun', async () => {
    const { ok } = await bridge.call('agents.cancelRun', { runId });
    if (!ok) throw new Error('agents.cancelRun: the run was not cancelled');
  });
  const remove = (): Promise<void> => act('delete', () => bridge.call('agents.deleteSchedule', { id: schedule.id }));

  return (
    <li className="flex min-w-0 flex-wrap items-center gap-x-3 gap-y-1 border-t border-border px-3 py-2 text-sm" data-schedule={schedule.id}
      data-schedule-state={schedule.state} data-schedule-pause={schedule.pauseReason ?? ''} data-schedule-running={schedule.running ? 'true' : 'false'}>
      <AgentAvatar agent={{ name: agentName, color: agent?.color ?? 'slate' }} size="sm" />
      <div className="flex min-w-0 flex-1 basis-48 flex-col">
        <span className="flex min-w-0 flex-wrap items-center gap-x-2">
          <span className="min-w-0 break-words font-medium" data-schedule-agent>{name}</span>
          <span className="rounded-full bg-muted px-2 py-0.5 text-xs text-muted-foreground" data-schedule-every>{when}</span>
        </span>
        <span className="min-w-0 truncate text-xs text-muted-foreground" title={schedule.task} data-schedule-task>
          {schedule.name ? `${agentName} · ` : ''}{schedule.task}
        </span>
        <AgentProvider provider={schedule.provider} model={model} />
      </div>
      <div className={`flex min-w-0 flex-1 basis-36 flex-col items-start text-xs ${waiting ? '' : 'text-muted-foreground'}`}>
        <span className="break-words" data-schedule-status>{state}</span>
        {expiry !== null && !expired && <time className="text-muted-foreground" dateTime={schedule.expiresAt}>
          {L.form.expiryDate(localScheduleDate(new Date(expiry)))}
        </time>}
        <span className="text-muted-foreground" data-schedule-last>{lastText}</span>
        {cannotResume && <p className="text-muted-foreground">{L.form.problems.afterExpiry}</p>}
        {needsResave && can.save && <Button type="button" size="xs" variant="outline" className="mt-1"
          disabled={busy} aria-label={`${L.reviewSchedule}: ${name}`} onClick={() => onEdit(schedule.id)}>
          {L.reviewSchedule}
        </Button>}
        {paused && !needsResave && can.set && <Button type="button" size="xs" variant="outline" className="mt-1"
          disabled={busy || cannotResume} aria-label={`${L.resume}: ${name}`} onClick={() => void setState('active')}>
          {L.resume}
        </Button>}
      </div>
      <div className="ms-auto flex items-center justify-end gap-1">
            {can.run && timer && <Button type="button" size="icon-xs" variant="ghost" aria-label={L.runNow}
              title={runBlocked ?? L.runNow}
              disabled={runBusy || runBlocked !== null} onClick={() => void runNow()}>
              <Play aria-hidden size={16} />
            </Button>}
            {can.set && !paused && <Switch checked disabled={busy} aria-label={`${L.pause}: ${name}`}
              onCheckedChange={() => void setState('paused')} />}
            {(can.save || can.history || can.remove || can.cancel && cancellableRunId !== null) && (
              <DropdownMenu modal={false}>
                <DropdownMenuTrigger asChild>
                  <button type="button" className={BUTTON} aria-label={`${L.menu}: ${name}`}><Ellipsis aria-hidden size={18} /></button>
                </DropdownMenuTrigger>
                <DropdownMenuContent align="end" onCloseAutoFocus={event => { if (confirmDelete || showHistory) event.preventDefault(); }}>
                  {can.save && <DropdownMenuItem disabled={busy} onSelect={() => onEdit(schedule.id)}>{L.edit}</DropdownMenuItem>}
                  {can.history && <DropdownMenuItem onSelect={() => setShowHistory(true)}>{L.history}</DropdownMenuItem>}
                  {can.cancel && cancellableRunId !== null &&
                    <DropdownMenuItem disabled={busy} onSelect={() => void cancelRun(cancellableRunId)}>{L.cancelRun}</DropdownMenuItem>}
                  {can.remove && <DropdownMenuItem className="text-destructive" disabled={busy} onSelect={() => setConfirmDelete(true)}>{L.delete}</DropdownMenuItem>}
                </DropdownMenuContent>
              </DropdownMenu>
            )}
      </div>
      {showHistory && <ScheduleHistory bridge={bridge} scheduleId={schedule.id} name={name} onClose={() => setShowHistory(false)} />}
      {(error !== null || started || confirmDelete) && (
        <div className="min-w-0 basis-full">
          {error !== null && <p role="alert" className="break-words text-xs text-destructive" data-schedule-error>{error}</p>}
          {started && error === null && <p role="status" className="text-xs text-muted-foreground">{L.runStarted}</p>}
          {confirmDelete && (
            <div className="space-y-2 rounded-xl border border-destructive/40 p-2" role="group" aria-label={`${L.delete}: ${name}`} data-schedule-confirm>
              <p className="break-words text-xs">{L.deleteConfirm(name, schedule.projectPath, when)}</p>
              {schedule.running && <p className="text-xs text-muted-foreground">{L.deleteRunning}</p>}
              <div className="flex flex-wrap gap-2">
                <Button type="button" variant="outline" size="sm" autoFocus disabled={busy} onClick={() => setConfirmDelete(false)}>{L.cancel}</Button>
                <Button type="button" variant="destructive" size="sm" disabled={busy} onClick={() => void remove()}>{L.deleteConfirmButton}</Button>
              </div>
            </div>
          )}
        </div>
      )}
    </li>
  );
}

export function ScheduleList({ bridge, schedules, budget, readFailed, can, onNew, onEdit }: ScheduleListProps): JSX.Element {
  const L = S.parleyAgents.schedules;
  const now = useNow(60_000);
  const entries = useWorksStore(s => listedWorks(s.entries));
  const workTitle = (projectPath: string, workId: string | null): string | undefined =>
    entries.find(row => row.projectPath === projectPath && row.map.work.id === workId)?.map.work.title;
  // Расписания по работам, в порядке хоста.
  const groups = new Map<string, ScheduleView[]>();
  for (const schedule of schedules) {
    const key = `${schedule.projectPath}\0${schedule.workId ?? ''}`;
    groups.set(key, [...(groups.get(key) ?? []), schedule]);
  }
  const upcoming = schedules
    .filter(schedule => schedule.kind === 'timer' && schedule.state === 'active' && !scheduleExpired(schedule, now.getTime()) && isoMs(schedule.nextDueAt) !== null)
    .sort((a, b) => a.nextDueAt.localeCompare(b.nextDueAt));
  return (
    <section aria-label={L.title} className={`${BLOCK} @container/schedules`} data-schedules>
      <div className="flex min-w-0 items-center gap-2">
        <h3 className={`${BLOCK_HEADING} flex-1 truncate`}>{L.title}</h3>
        {can.save && <button type="button" className={BUTTON} onClick={() => onNew()}>{L.newSchedule}</button>}
      </div>
      {budget !== null && <p className="text-xs text-muted-foreground" data-schedule-budget>{L.budget(Math.round(budget.spentMinutes), budget.limitMinutes, Math.ceil(budget.reservedMinutes))}</p>}
      {!can.run && schedules.some(schedule => schedule.kind === 'timer') &&
        <p className="text-xs text-muted-foreground">{L.runUnavailable}</p>}
      {readFailed && <p role="alert" className="text-xs text-destructive">{L.readFailed}</p>}
      {schedules.length === 0 ? <p className="text-sm text-muted-foreground">{L.empty}</p> : (
        <div className="grid min-w-0 grid-cols-1 items-start gap-4 @min-[760px]/schedules:grid-cols-[minmax(0,800px)_minmax(240px,370px)]">
          <div className="flex min-w-0 flex-col gap-3">
            {[...groups].map(([key, rows]) => {
              const { projectPath, workId } = rows[0]!;
              const work = workTitle(projectPath, workId);
              const title = work ?? projectName(projectPath);
              return (
                <section key={key} aria-label={L.inWorkspace(title)} className="min-w-0 overflow-hidden rounded-2xl border border-border bg-card">
                  <div className="flex min-w-0 items-center gap-2 px-3 py-2">
                    <h4 className="min-w-0 truncate font-medium">{title}</h4>
                    <span className="min-w-0 flex-1 truncate text-xs text-muted-foreground" title={projectPath}>{projectName(projectPath)} · {rows.length}</span>
                    {can.save && workId !== null && work !== undefined && <Button type="button" size="xs" variant="outline"
                      aria-label={`${L.add}: ${title}`} onClick={() => onNew({ projectPath, workId, title: work })}>{L.add}</Button>}
                  </div>
                  <ul>{rows.map(schedule => <ScheduleRow key={schedule.id} bridge={bridge} schedule={schedule} now={now} can={can} onEdit={onEdit} />)}</ul>
                </section>
              );
            })}
          </div>
          <aside aria-label={L.nextRunsTitle} className="flex min-w-0 flex-col gap-2 rounded-2xl border border-border bg-card p-3" data-next-runs>
            <h4 className="font-medium">{L.nextRunsTitle}</h4>
            {upcoming.length === 0 ? <p className="text-xs text-muted-foreground">{L.nothingScheduled}</p> : (
              <ul className="divide-y divide-border">
                {upcoming.map(schedule => {
                  const due = new Date(schedule.nextDueAt);
                  return (
                    <li key={schedule.id} className="flex min-w-0 items-center gap-2 py-1.5 text-xs" data-next-run={schedule.id}>
                      <time className="w-20 shrink-0" dateTime={schedule.nextDueAt}>
                        <span className="block font-medium">{localScheduleTime(due)}</span>
                        <span className="block text-muted-foreground">{due.toLocaleDateString(displayLocale(), { day: 'numeric', month: 'short' })}</span>
                      </time>
                      <span className="min-w-0 flex-1">
                        <span className="block truncate font-medium">{schedule.name || schedule.agentName || schedule.agent}</span>
                        <span className="block truncate text-muted-foreground">
                          {workTitle(schedule.projectPath, schedule.workId) ?? projectName(schedule.projectPath)} · {scheduleWhenText(schedule)}
                        </span>
                      </span>
                    </li>
                  );
                })}
              </ul>
            )}
            <p className="text-xs text-muted-foreground">{L.neverAsks}</p>
          </aside>
        </div>
      )}
    </section>
  );
}
