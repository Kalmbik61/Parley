import { useRef, useState } from 'react';
import type { ScheduleExpiryDays, ScheduleKind, ScheduleWhen } from '@parley/protocol';
import type { ParleyBridge } from '../../shared/bridge.js';
import { S } from '../../shared/strings.js';
import { useNow } from '../lib/use-now.js';
import { Button } from '../ui/button.js';
import { Dialog, DialogContent, DialogFooter, DialogTitle } from '../ui/dialog.js';
import { Input } from '../ui/input.js';
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '../ui/select.js';
import { useParleyAgentsStore } from './agents-store.js';
import { hostSentence } from './run-text.js';
import { FIT_LIST, RunTargetFields, TaskField, useRunTarget } from './RunTargetFields.js';
import { useRunWorkspace } from './RunWorkspaceField.js';
import {
  localScheduleDate, localScheduleTime, nextRuns, runsPerDay, scheduleColumnText, scheduleExpiry, SCHEDULE_DAYS, SCHEDULE_EVERY_MAX,
  SCHEDULE_EVERY_MIN, SCHEDULE_EXPIRY_DAYS, SCHEDULE_TASK_MAX, WORKDAYS,
} from './schedule-text.js';

export interface ScheduleFormProps {
  bridge: ParleyBridge;
  id: string | null;
  agent?: string | undefined;
  columnRule?: { projectPath: string; column: 'in-progress' | 'review' };
  /** Работа, выбранная заранее: «Add» в её группе расписаний. */
  place?: { projectPath: string; workId: string; title: string } | undefined;
  onClose: () => void;
}

type Unit = 'minutes' | 'hours' | 'days';
const UNIT_MINUTES = { minutes: 1, hours: 60, days: 1440 } satisfies Record<Unit, number>;
const UNITS = ['minutes', 'hours', 'days'] as const;
const CALENDAR = { daily: SCHEDULE_DAYS, weekdays: WORKDAYS, mondays: [1] } as const;
const PRESETS = ['hourly', 'daily', 'weekdays', 'mondays', 'halfHour', 'other'] as const;
const COLUMNS = ['in-progress', 'review'] as const;
type Preset = typeof PRESETS[number];

function initialPreset(when: ScheduleWhen | undefined): Preset {
  if (when === undefined) return 'daily';
  if ('every' in when) return when.every === 30 ? 'halfHour' : when.every === 60 ? 'hourly' : 'other';
  if (when.days.length === 1 && when.days.includes(1)) return 'mondays';
  if (when.days.length === 5 && WORKDAYS.every(day => when.days.includes(day))) return 'weekdays';
  return 'daily';
}

export function ScheduleForm({ bridge, id, agent: initialAgent, columnRule, place, onClose }: ScheduleFormProps): JSX.Element {
  const L = S.parleyAgents.schedules;
  const F = L.form;
  const now = useNow(60_000).getTime();
  const allAgents = useParleyAgentsStore(s => s.agents);
  // Р12: правило In progress — агенты `session` и `own`, правило Review — только `session`.
  const agents = columnRule === undefined ? allAgents
    : allAgents.filter(row => row.mode === 'session' || (row.mode === 'own' && columnRule.column === 'in-progress'));
  const budget = useParleyAgentsStore(s => s.budget);
  const schedule = useParleyAgentsStore(s => id === null ? undefined : s.schedules.find(row => row.id === id));
  const initial = useRef(schedule).current;
  const initialWhen = initial?.when ?? (initial?.kind === 'timer' ? { every: initial.everyMinutes } : undefined);
  const [agent, setAgent] = useState(initial?.agent ?? initialAgent ?? '');
  const selectedAgent = agent === '' ? agents[0] : agents.find(row => row.stem === agent);
  const mode = selectedAgent?.mode ?? 'reads';
  const card = mode !== 'reads';
  const [kindChoice, setKind] = useState<ScheduleKind>(initial?.kind ?? (columnRule === undefined ? 'timer' : 'column'));
  // Правило колонки — у агентов `session` и `own`; у `own` только In progress (Р12).
  const columnAgent = mode === 'session' || mode === 'own';
  const kind = columnRule !== undefined ? 'column' : columnAgent ? kindChoice : 'timer';
  const sessionTimer = kind === 'timer' && mode === 'session';
  const columns = mode === 'own' ? (['in-progress'] as const) : COLUMNS;
  const [name, setName] = useState(initial?.name ?? '');
  const [task, setTask] = useState(initial?.task ?? '');
  const [columnChoice, setColumn] = useState<typeof COLUMNS[number]>(columnRule?.column ?? (initial?.columnKey === 'in-progress' ? 'in-progress' : 'review'));
  const column = mode === 'own' ? 'in-progress' : columnChoice;
  const [preset, setPreset] = useState(() => initialPreset(initialWhen));
  const [at, setAt] = useState(initialWhen && 'at' in initialWhen ? initialWhen.at : '09:00');
  const [days, setDays] = useState<readonly number[]>(initialWhen && 'days' in initialWhen ? initialWhen.days : SCHEDULE_DAYS);
  const initialMinutes = initialWhen && 'every' in initialWhen ? initialWhen.every : card ? 1440 : 30;
  const [unit, setUnit] = useState<Unit>(() => initialMinutes % 1440 === 0 ? 'days' : initialMinutes % 60 === 0 ? 'hours' : 'minutes');
  const [every, setEvery] = useState(() => String(initialMinutes / UNIT_MINUTES[unit]));
  const [expiresDays, setExpiresDays] = useState<ScheduleExpiryDays>(initial?.expiresDays ?? SCHEDULE_EXPIRY_DAYS);
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const inflight = useRef(false);
  const gone = id !== null && schedule === undefined;

  const projectPath = columnRule?.projectPath ?? initial?.projectPath ?? place?.projectPath;
  const runTarget = useRunTarget(bridge, projectPath === undefined ? undefined : {
    project: projectPath, provider: initial?.provider ?? null, model: initial?.model ?? null,
  }, { kind: mode, preferredProvider: selectedAgent?.provider, scheduleTimer: kind === 'timer' });
  const target = columnRule === undefined ? runTarget : { ...runTarget, projects: [columnRule.projectPath] };
  const permissionProfile = sessionTimer && target.provider === 'kimi' ? 'kimiSession'
    : mode === 'reads' && (target.provider === 'codex' || target.provider === 'qwen' || target.provider === 'kimi')
      ? 'sandboxedReads' : mode;
  const { workspace, workspaceField, creating } = useRunWorkspace(bridge, target.project, pending,
    initial?.workId != null ? { id: initial.workId, projectPath: initial.projectPath, title: initial.workId }
      : place === undefined ? undefined : { id: place.workId, projectPath: place.projectPath, title: place.title });
  const busy = pending || creating;
  const calendar = preset === 'daily' || preset === 'weekdays' || preset === 'mondays';
  const minutes = preset === 'hourly' ? 60 : preset === 'halfHour' ? 30 : Number(every) * UNIT_MINUTES[unit];
  const missingEvery = preset === 'other' && every.trim() === '';
  const intervalProblem = kind !== 'timer' || calendar || missingEvery ? null
    : !Number.isInteger(minutes) ? F.problems.whole
      : minutes < SCHEDULE_EVERY_MIN ? F.problems.tooShort(SCHEDULE_EVERY_MIN)
        : minutes > SCHEDULE_EVERY_MAX ? F.problems.tooLong(SCHEDULE_EVERY_MAX / 1440) : null;
  const when: ScheduleWhen | null = kind === 'column' ? null : calendar
    ? (/^(?:[01]\d|2[0-3]):[0-5]\d$/.test(at) && days.length > 0 ? { at, days: [...days].sort((a, b) => a - b) } : null)
    : (intervalProblem === null && !missingEvery ? { every: minutes } : null);
  const expiresAt = scheduleExpiry(now, expiresDays);
  const preview = when === null ? [] : nextRuns(when, now).filter(date => date.getTime() < expiresAt);
  const trimmed = task.trim();
  const problem = intervalProblem ?? (when !== null && preview.length === 0 ? F.problems.afterExpiry : null)
    ?? (trimmed.length > SCHEDULE_TASK_MAX ? F.problems.taskTooLong(SCHEDULE_TASK_MAX) : null);
  const canSave = !busy && !gone && selectedAgent !== undefined && target.project !== null && target.providerReady
    && (!card || workspace !== null) && trimmed !== '' && problem === null
    && (kind === 'column' || when !== null);

  const save = async (): Promise<void> => {
    if (!canSave || inflight.current || selectedAgent === undefined || target.project === null || target.provider === null) return;
    inflight.current = true;
    setPending(true); setError(null);
    try {
      await bridge.call('agents.saveSchedule', {
        id, agent: selectedAgent.stem, name: name.trim() || null, kind, when, columnKey: kind === 'column' ? column : null,
        projectPath: workspace?.projectPath ?? target.project, workId: workspace?.id ?? null,
        task, provider: target.provider, model: target.model, expiresDays, startWithoutMe: kind === 'timer' && card,
        ...(sessionTimer ? { sessionAccess: 'full' as const } : {}),
      });
      void useParleyAgentsStore.getState().loadSchedules(bridge);
      onClose();
    } catch (err: unknown) {
      console.warn('[parley] agents.saveSchedule', err);
      setError(hostSentence(err, F.failed));
    } finally {
      inflight.current = false;
      setPending(false);
    }
  };
  const pill = (label: string, pressed: boolean, onClick: () => void): JSX.Element => (
    <Button key={label} type="button" size="sm" variant={pressed ? 'default' : 'outline'} aria-pressed={pressed}
      disabled={busy} onClick={onClick}>{label}</Button>
  );

  return (
    <Dialog open onOpenChange={open => { if (!open && !busy) onClose(); }}>
      <DialogContent aria-describedby={undefined} className="w-[calc(100%-2rem)] max-w-[640px]" data-schedule-form={id === null ? 'new' : 'edit'}>
        <DialogTitle>{id === null ? F.titleNew : F.titleEdit}</DialogTitle>
        <div className="scrollbar-sleek grid min-h-0 grid-cols-1 overflow-y-auto gap-3 text-sm sm:grid-cols-2">
          {gone && <p role="alert" className="text-destructive sm:col-span-2" data-schedule-gone>{F.gone}</p>}
          <div className="flex min-w-0 flex-col gap-1">
            <span className="text-xs text-muted-foreground">{F.agent}</span>
            {agents.length === 0 ? <p>{F.noAgents}</p> : (
              <Select value={selectedAgent?.stem ?? ''} disabled={busy} onValueChange={value => { setAgent(value); setKind('timer'); }}>
                <SelectTrigger aria-label={F.agent}><SelectValue /></SelectTrigger>
                <SelectContent className={FIT_LIST} collisionPadding={8}>
                  {agents.map(row => <SelectItem key={row.stem} value={row.stem}>{row.name}</SelectItem>)}
                </SelectContent>
              </Select>
            )}
          </div>
          <label className="flex flex-col gap-1 text-xs text-muted-foreground">
            {F.name}<Input value={name} maxLength={80} disabled={busy} onChange={event => setName(event.target.value)} />
          </label>
          {columnRule === undefined && (
            <fieldset className="flex flex-wrap gap-2 sm:col-span-2">
              <legend className="mb-1 text-xs text-muted-foreground">{F.starts}</legend>
              {pill(F.timer, kind === 'timer', () => setKind('timer'))}
              {columnAgent && pill(F.column, kind === 'column', () => setKind('column'))}
            </fieldset>
          )}
          {kind === 'timer' ? (
            <>
              <fieldset className="flex flex-wrap gap-2 sm:col-span-2">
                <legend className="mb-1 text-xs text-muted-foreground">{F.when}</legend>
                {PRESETS.map(key => pill(F.presets[key], key === preset, () => {
                  setPreset(key);
                  if (key === 'daily' || key === 'weekdays' || key === 'mondays') setDays(CALENDAR[key]);
                }))}
              </fieldset>
              {calendar && <>
                <label className="flex flex-col gap-1 text-xs text-muted-foreground">
                  {F.at}<Input type="time" value={at} disabled={busy} onChange={event => setAt(event.target.value)} />
                </label>
                <fieldset className="flex flex-wrap gap-2">
                  <legend className="mb-1 text-xs text-muted-foreground">{F.days}</legend>
                  {SCHEDULE_DAYS.map(day => (
                    <label key={day} className="inline-flex items-center gap-1 text-xs">
                      <input type="checkbox" checked={days.includes(day)} disabled={busy} onChange={event =>
                        setDays(event.target.checked ? [...days, day] : days.filter(value => value !== day))} />
                      {F.weekdays[day - 1]}
                    </label>
                  ))}
                </fieldset>
              </>}
              {preset === 'other' && <>
                <label className="flex flex-col gap-1 text-xs text-muted-foreground">
                  {F.every}<Input type="number" value={every} disabled={busy} onChange={event => setEvery(event.target.value)} />
                </label>
                <div className="flex flex-col gap-1">
                  <span className="text-xs text-muted-foreground">{F.unit}</span>
                  <Select value={unit} disabled={busy} onValueChange={value => setUnit(value as Unit)}>
                    <SelectTrigger aria-label={F.unit}><SelectValue /></SelectTrigger>
                    <SelectContent>{UNITS.map(value => <SelectItem key={value} value={value}>{F.units[value]}</SelectItem>)}</SelectContent>
                  </Select>
                </div>
              </>}
              {preview.length > 0 && <p data-schedule-preview className="rounded-md bg-muted p-2 text-xs sm:col-span-2">
                {F.nextRuns(preview.map(localScheduleTime).join(' · '))}
              </p>}
              {when !== null && (
                <p data-schedule-per-day className="text-xs text-muted-foreground sm:col-span-2">
                  {'every' in when ? F.perDay(runsPerDay(when.every), card ? undefined : budget?.limitMinutes) : F.calendarRate(when.days.length)}
                </p>
              )}
              <div className="space-y-1 text-xs text-muted-foreground sm:col-span-2">
                {!card && budget !== null && <p>{L.budget(Math.round(budget.spentMinutes), budget.limitMinutes, Math.ceil(budget.reservedMinutes))}</p>}
                <p>{F.limits} {card && F.boardLimits}</p>
              </div>
            </>
          ) : (
            <div className="flex flex-col gap-1 sm:col-span-2">
              <span className="text-xs text-muted-foreground">{F.columnKey}</span>
              <Select value={column} disabled={busy || columnRule !== undefined} onValueChange={value => setColumn(value as typeof column)}>
                <SelectTrigger aria-label={F.columnKey}><SelectValue /></SelectTrigger>
                <SelectContent>{columns.map(key => <SelectItem key={key} value={key}>{scheduleColumnText(key)}</SelectItem>)}</SelectContent>
              </Select>
            </div>
          )}
          <RunTargetFields target={target} busy={busy} workspace={workspaceField} agent={selectedAgent} />
          {kind === 'timer' && <fieldset className="flex flex-wrap gap-2">
            <legend className="mb-1 text-xs text-muted-foreground">{F.stopsAfter}</legend>
            {([7, 30] as const).map(value => pill(F.daysCount(value), expiresDays === value, () => setExpiresDays(value)))}
            <p className="w-full text-xs text-muted-foreground">{F.expiryDate(localScheduleDate(new Date(expiresAt)))}</p>
          </fieldset>}
          <div className="sm:col-span-2">
            <TaskField value={task} disabled={busy} onChange={setTask} {...(kind === 'column' ? { label: F.rulePrompt, hint: F.columnHint } : {})} />
          </div>
        </div>
        <DialogFooter className={kind === 'timer' ? 'flex-col sm:flex-col' : 'sm:flex-col'}>
          {error !== null && <p role="alert" className="text-xs text-destructive">{error}</p>}
          {problem !== null ? <p role="alert" className="text-xs text-destructive" data-schedule-problem>{problem}</p> : (
            <p className="text-xs text-muted-foreground" data-schedule-notes>
              {[F.whileOpen, ...(kind === 'timer' ? [F.expires(expiresDays), ...(id !== null ? [F.editResets] : [])] : [])].join(' ')}
            </p>
          )}
          {kind === 'timer' && (
            <p className="text-xs text-muted-foreground" data-schedule-permissions>{F.permissions[permissionProfile]}</p>
          )}
          <div className="flex flex-wrap gap-2">
            <Button type="button" size="sm" disabled={!canSave} onClick={() => void save()}>{pending ? F.saving : F.save}</Button>
            <Button type="button" size="sm" variant="outline" disabled={busy} onClick={onClose}>{F.back}</Button>
          </div>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
