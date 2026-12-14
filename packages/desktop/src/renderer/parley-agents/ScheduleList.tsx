import { useEffect, useRef, useState } from 'react';
import { Ellipsis, Play } from 'lucide-react';
import { toast } from 'sonner';
import type { ParleyAgentsMethodResults, ScheduleView } from '@parley/protocol';
import type { ParleyBridge } from '../../shared/bridge.js';
import { S } from '../../shared/strings.js';
import { hostMethods } from '../lib/capabilities.js';
import { isoMs } from '../lib/iso-time.js';
import { useHostStore } from '../store/host.js';
import { useNow } from '../lib/use-now.js';
import { projectName } from '../lib/project-name.js';
import { relativeTime } from '../lib/relative-time.js';
import { Button } from '../ui/button.js';
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from '../ui/dropdown-menu.js';
import { Switch } from '../ui/switch.js';
import { AgentProvider } from './AgentProvider.js';
import { openBoard } from './open-board.js';
import { ScheduleHistory } from './ScheduleHistory.js';
import { useParleyAgentsStore } from './agents-store.js';
import { BLOCK, BLOCK_BODY, BLOCK_HEADING } from './block-style.js';
import { hostSentence } from './run-text.js';
import {
  isWaiting, localScheduleDate, nextRuns, scheduleExpired, scheduleExpiry, scheduleResultEntries, scheduleRunBlocked,
  scheduleStateText, scheduleWhenText,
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
  onNew: () => void;
  onEdit: (id: string) => void;
}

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
    <>
      <tr className="border-b border-border text-sm" data-schedule={schedule.id} data-schedule-state={schedule.state}
        data-schedule-pause={schedule.pauseReason ?? ''} data-schedule-running={schedule.running ? 'true' : 'false'}>
        <th scope="row" className="px-2 py-2 text-left font-medium">
          <span className="block break-words" data-schedule-agent>{name}</span>
          <div className="flex flex-wrap items-center gap-x-1.5 text-xs font-normal text-muted-foreground">
            <span className="min-w-0 break-words" title={schedule.task} data-schedule-task>
              {schedule.name ? `${agentName} · ` : ''}{projectName(schedule.projectPath)}
            </span>
            <AgentProvider provider={schedule.provider} model={schedule.model} />
          </div>
        </th>
        <td className="px-2 py-2" data-schedule-every>{when}</td>
        <td className={`px-2 py-2 text-xs ${waiting ? '' : 'text-muted-foreground'}`}>
          <span className="block" data-schedule-status>{state}</span>
          {expiry !== null && !expired && <time className="block text-muted-foreground" dateTime={schedule.expiresAt}>
            {L.form.expiryDate(localScheduleDate(new Date(expiry)))}
          </time>}
          {cannotResume && <p className="text-muted-foreground">{L.form.problems.afterExpiry}</p>}
          {needsResave && can.save && <Button type="button" size="xs" variant="outline" className="mt-1"
            disabled={busy} aria-label={`${L.reviewSchedule}: ${name}`} onClick={() => onEdit(schedule.id)}>
            {L.reviewSchedule}
          </Button>}
          {paused && !needsResave && can.set && <Button type="button" size="xs" variant="outline" className="mt-1"
            disabled={busy || cannotResume} aria-label={`${L.resume}: ${name}`} onClick={() => void setState('active')}>
            {L.resume}
          </Button>}
        </td>
        <td className="px-2 py-2 text-xs text-muted-foreground" data-schedule-last>{lastText}</td>
        <td className="px-2 py-2">
          <div className="flex items-center justify-end gap-1">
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
        </td>
      </tr>
      {(error !== null || started || confirmDelete) && (
        <tr><td colSpan={5} className="px-2 py-2">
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
        </td></tr>
      )}
    </>
  );
}

export function ScheduleList({ bridge, schedules, budget, readFailed, can, onNew, onEdit }: ScheduleListProps): JSX.Element {
  const L = S.parleyAgents.schedules;
  const now = useNow(60_000);
  return (
    <section aria-label={L.title} className={BLOCK} data-schedules>
      <div className="flex min-w-0 items-center gap-2">
        <h3 className={`${BLOCK_HEADING} flex-1 truncate`}>{L.title}</h3>
        {can.save && <button type="button" className={BUTTON} onClick={onNew}>{L.newSchedule}</button>}
      </div>
      <div className={BLOCK_BODY}>
      {budget !== null && <p className="text-xs text-muted-foreground" data-schedule-budget>{L.budget(Math.round(budget.spentMinutes), budget.limitMinutes, Math.ceil(budget.reservedMinutes))}</p>}
      {!can.run && schedules.some(schedule => schedule.kind === 'timer') &&
        <p className="text-xs text-muted-foreground">{L.runUnavailable}</p>}
      {readFailed && <p role="alert" className="text-xs text-destructive">{L.readFailed}</p>}
      {schedules.length === 0 ? <p className="text-sm text-muted-foreground">{L.empty}</p> : (
        <div className="overflow-x-auto">
          <table className="w-full min-w-[30rem] table-fixed text-left">
            <thead className="border-b border-border text-xs text-muted-foreground">
              <tr>
                {L.headings.map(heading => <th scope="col" key={heading} className="px-2 py-2">{heading}</th>)}
                <th scope="col" className="w-28"><span className="sr-only">{L.menu}</span></th>
              </tr>
            </thead>
            <tbody>
              {schedules.map(schedule => <ScheduleRow key={schedule.id} bridge={bridge} schedule={schedule} now={now} can={can} onEdit={onEdit} />)}
            </tbody>
          </table>
        </div>
      )}
      </div>
    </section>
  );
}
