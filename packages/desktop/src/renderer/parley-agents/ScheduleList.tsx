/**
 * Блок «On schedule»: каждое расписание автономных запусков, что оно стоит и почему не идёт. Список берётся из стора, который
 * обновляет `AgentsSync` по `agents.changed`; здесь только вид и кнопки. Решает хост: окно ничего не скрывает из его ответа
 * и показывает отказ его словами. «Pause», «Resume» и «Cancel run» зовут хост сразу, без вопроса; «Delete» сначала спрашивает.
 * Хост отменяет при паузе и удалении только ждущий запуск, идущий дорабатывает: поэтому у строки с живым запуском есть
 * «Cancel run». «Run now» может ждать хоста до 30 секунд — пока он в пути, остальные кнопки строки живы.
 * Время — раз в минуту (`useNow`), опроса нет.
 */
import { useEffect, useRef, useState } from 'react';
import { Pause, Pencil, Play, Square, StepForward, Trash2 } from 'lucide-react';
import type { ParleyAgentsMethodResults, ScheduleView } from '@parley/protocol';
import type { ParleyBridge } from '../../shared/bridge.js';
import { S } from '../../shared/strings.js';
import { useNow } from '../lib/use-now.js';
import { projectName } from '../lib/project-name.js';
import { relativeTime } from '../lib/relative-time.js';
import { Button } from '../ui/button.js';
import { useParleyAgentsStore } from './agents-store.js';
import { BLOCK, BLOCK_BODY, BLOCK_HEADING } from './block-style.js';
import { RowActions } from './RowActions.js';
import { hostSentence, runStateText } from './run-text.js';
import { everyText, isWaiting, scheduleStateText } from './schedule-text.js';

/** Какие методы есть у хоста: кнопка без метода не показывается. */
export interface ScheduleCapabilities { save: boolean; set: boolean; remove: boolean; run: boolean; cancel: boolean }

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

  const name = schedule.agentName ?? schedule.agent;
  const state = scheduleStateText(schedule, now.getTime());
  const waiting = isWaiting(schedule);
  const paused = schedule.state === 'paused';
  const last = schedule.lastRun;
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
      const store = useParleyAgentsStore.getState();
      void store.loadSchedules(bridge);
      if (action === 'runNow') { void store.loadRuns(bridge); setStarted(true); }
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

  const runNow = (): Promise<void> => act('runNow', () => bridge.call('agents.runNow', {
    stem: schedule.agent, projectPath: schedule.projectPath, task: schedule.task, provider: schedule.provider,
    ...(schedule.model === null ? {} : { model: schedule.model }),
  }));
  const setState = (next: 'active' | 'paused'): Promise<void> =>
    act(next === 'paused' ? 'pause' : 'resume', () => bridge.call('agents.setSchedule', { id: schedule.id, state: next }));
  const cancelRun = (runId: string): Promise<void> => act('cancelRun', async () => {
    const { ok } = await bridge.call('agents.cancelRun', { runId });
    if (!ok) throw new Error('agents.cancelRun: the run was not cancelled');
  });
  const remove = (): Promise<void> => act('delete', () => bridge.call('agents.deleteSchedule', { id: schedule.id }));

  return (
    <li className="flex min-w-0 flex-col gap-1 rounded-lg bg-card p-2.5 text-sm"
      data-schedule={schedule.id} data-schedule-state={schedule.state} data-schedule-pause={schedule.pauseReason ?? ''}
      data-schedule-running={schedule.running ? 'true' : 'false'}>
      <span className="flex min-w-0 items-center gap-2">
        <span className="min-w-0 flex-1 truncate font-medium" title={name} data-schedule-agent>{name}</span>
        <span className="shrink-0 text-xs text-muted-foreground" data-schedule-every>{everyText(schedule.everyMinutes)}</span>
      </span>
      <span className={`block break-words text-xs ${waiting ? '' : 'text-muted-foreground'}`} title={state} data-schedule-status>{state}</span>
      <span className="block truncate text-xs text-muted-foreground" title={`${schedule.projectPath} · ${schedule.task}`} data-schedule-task>
        {projectName(schedule.projectPath)} · {schedule.task.replace(/\s+/g, ' ')}
      </span>
      <span className="block truncate text-xs text-muted-foreground" data-schedule-last
        title={last === null ? L.noRuns : L.lastRun(runStateText(last), relativeTime(last.createdAt, now))}>
        {last === null ? L.noRuns : L.lastRun(runStateText(last), relativeTime(last.createdAt, now))}
      </span>
      {error !== null && <p role="alert" className="break-words text-xs text-destructive" data-schedule-error>{error}</p>}
      {started && error === null && <p role="status" className="text-xs text-muted-foreground">{L.runStarted}</p>}
      {confirmDelete ? (
        <div className="space-y-2 rounded-xl border border-destructive/40 p-2" role="group" aria-label={`${L.delete}: ${name}`} data-schedule-confirm>
          <p className="break-words text-xs">{L.deleteConfirm(name, schedule.projectPath, everyText(schedule.everyMinutes))}{schedule.running && ` ${L.deleteRunning}`}</p>
          <div className="flex flex-wrap gap-2">
            {/* Безопасная кнопка первая и в фокусе: Enter сразу после открытия вопроса ничего не удаляет. */}
            <Button type="button" size="sm" variant="outline" autoFocus disabled={busy} onClick={() => setConfirmDelete(false)}>{L.cancel}</Button>
            <Button type="button" size="sm" variant="destructive" disabled={busy} onClick={() => void remove()}>{L.deleteConfirmButton}</Button>
          </div>
        </div>
      ) : (
        <span className="flex min-w-0 items-center">
          <RowActions actions={[
            ...(can.run ? [{ key: 'run', icon: Play, title: L.runNow, label: `${L.runNow}: ${name}`, disabled: runBusy, onClick: () => void runNow() }] : []),
            ...(can.set ? [paused
              ? { key: 'resume', icon: StepForward, title: L.resume, label: `${L.resume}: ${name}`, disabled: busy, onClick: () => void setState('active') }
              : { key: 'pause', icon: Pause, title: L.pause, label: `${L.pause}: ${name}`, disabled: busy, onClick: () => void setState('paused') }] : []),
            ...(can.cancel && cancellableRunId !== null ? [{ key: 'cancel', icon: Square, title: L.cancelRun, label: `${L.cancelRun}: ${name}`, disabled: busy, dataAttr: 'data-schedule-cancel-run', onClick: () => void cancelRun(cancellableRunId) }] : []),
            ...(can.save ? [{ key: 'edit', icon: Pencil, title: L.edit, label: `${L.edit}: ${name}`, disabled: busy, onClick: () => onEdit(schedule.id) }] : []),
            ...(can.remove ? [{ key: 'delete', icon: Trash2, title: L.delete, label: `${L.delete}: ${name}`, disabled: busy, destructive: true, onClick: () => setConfirmDelete(true) }] : []),
          ]} />
        </span>
      )}
    </li>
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
      {readFailed && <p role="alert" className="text-xs text-destructive">{L.readFailed}</p>}
      {schedules.length === 0 ? <p className="text-sm text-muted-foreground">{L.empty}</p> : (
        <ul className="flex flex-col gap-2">
          {schedules.map(schedule => <ScheduleRow key={schedule.id} bridge={bridge} schedule={schedule} now={now} can={can} onEdit={onEdit} />)}
        </ul>
      )}
      </div>
    </section>
  );
}
