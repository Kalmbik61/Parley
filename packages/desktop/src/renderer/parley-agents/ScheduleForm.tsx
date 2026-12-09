/**
 * Форма расписания: агент, проект, провайдер, модель, задание и интервал (число и единица). Поля цели общие с «Run now»
 * (`RunTargetFields`). Окно проверяет только то, что хост отвергнет заведомо (границы интервала, длина задания), и показывает
 * отказ хоста его словами. Расписание, удалённое при открытой форме, названо в форме, а сохранение выключено. Строка о том, почему
 * сохранить нельзя, стоит в нижней неподвижной части рядом с «Save»: в окне 800×500 поле интервала лежит у нижнего края
 * прокручиваемой части, и подпись под ним ушла бы за край.
 */
import { useId, useRef, useState } from 'react';
import type { ParleyBridge } from '../../shared/bridge.js';
import { S } from '../../shared/strings.js';
import { Button } from '../ui/button.js';
import { Input } from '../ui/input.js';
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '../ui/select.js';
import { useParleyAgentsStore } from './agents-store.js';
import { hostSentence } from './run-text.js';
import { FIT_LIST, RunTargetFields, TaskField, useRunTarget } from './RunTargetFields.js';
import { runsPerDay, SCHEDULE_EVERY_MAX, SCHEDULE_EVERY_MIN, SCHEDULE_EXPIRY_DAYS, SCHEDULE_TASK_MAX } from './schedule-text.js';

export interface ScheduleFormProps {
  bridge: ParleyBridge;
  /** Правимое расписание; `null` — новое. */
  id: string | null;
  /** Начальный агент для нового расписания (открыто из карточки). */
  agent?: string | undefined;
  /** Форма закрыта: «Back» или принятое хостом сохранение. */
  onClose: () => void;
}

type Unit = 'minutes' | 'hours' | 'days';
const UNIT_MINUTES: Record<Unit, number> = { minutes: 1, hours: 60, days: 1440 };
const UNITS: Unit[] = ['minutes', 'hours', 'days'];

/** Интервал для показа в форме: крупнейшая единица, в которую минуты укладываются нацело. */
function splitEvery(minutes: number): { value: string; unit: Unit } {
  if (minutes % 1440 === 0) return { value: String(minutes / 1440), unit: 'days' };
  if (minutes % 60 === 0) return { value: String(minutes / 60), unit: 'hours' };
  return { value: String(minutes), unit: 'minutes' };
}

export function ScheduleForm({ bridge, id, agent: initialAgent, onClose }: ScheduleFormProps): JSX.Element {
  const F = S.parleyAgents.schedules.form;
  const uid = useId();
  const agents = useParleyAgentsStore(s => s.agents);
  const budget = useParleyAgentsStore(s => s.budget);
  const schedule = useParleyAgentsStore(s => (id === null ? undefined : s.schedules.find(row => row.id === id)));
  const editing = id !== null;
  // Начальные значения берутся один раз при открытии: поздняя перезагрузка списка не затирает то, что человек уже набрал.
  const initial = useRef(schedule).current;
  const target = useRunTarget(bridge, initial === undefined ? undefined : { project: initial.projectPath, provider: initial.provider, model: initial.model });
  const [agent, setAgent] = useState<string | null>(initial?.agent ?? initialAgent ?? null);
  const [task, setTask] = useState(initial?.task ?? '');
  const [every, setEvery] = useState(() => splitEvery(initial?.everyMinutes ?? 30));
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const inflight = useRef(false);
  const gone = editing && schedule === undefined;

  const effectiveAgent = agent ?? agents[0]?.stem ?? null;
  const minutes = Number(every.value) * UNIT_MINUTES[every.unit];
  const entered = every.value.trim() !== '' && Number.isFinite(minutes);
  const trimmed = task.trim();
  const problem = !entered ? null
    : !Number.isInteger(minutes) ? F.problems.whole
      : minutes < SCHEDULE_EVERY_MIN ? F.problems.tooShort(SCHEDULE_EVERY_MIN)
        : minutes > SCHEDULE_EVERY_MAX ? F.problems.tooLong(SCHEDULE_EVERY_MAX / 1440)
          : trimmed.length > SCHEDULE_TASK_MAX ? F.problems.taskTooLong(SCHEDULE_TASK_MAX) : null;
  const canSave = !busy && !gone && effectiveAgent !== null && target.project !== null && target.provider !== null
    && trimmed !== '' && entered && problem === null;

  const save = async (): Promise<void> => {
    if (!canSave || inflight.current || effectiveAgent === null || target.project === null || target.provider === null) return;
    inflight.current = true;
    setBusy(true); setError(null);
    try {
      await bridge.call('agents.saveSchedule', {
        id, agent: effectiveAgent, projectPath: target.project, task, provider: target.provider, model: target.model, everyMinutes: minutes,
      });
      void useParleyAgentsStore.getState().loadSchedules(bridge);
      onClose();
    } catch (err: unknown) {
      console.warn('[parley] agents.saveSchedule', err);
      setError(hostSentence(err, F.failed));
    } finally {
      inflight.current = false;
      setBusy(false);
    }
  };

  return (
    <div className="flex h-full min-h-0 flex-col gap-3 p-(--space-3)" data-schedule-form={editing ? 'edit' : 'new'}>
      <h2 className="shrink-0 font-heading text-lg">{editing ? F.titleEdit : F.titleNew}</h2>
      <div className="scrollbar-sleek flex min-h-0 flex-1 flex-col gap-3 overflow-y-auto pr-1 pb-6 text-sm [mask-image:linear-gradient(to_bottom,black_calc(100%_-_1.5rem),transparent)]">
        {gone && <p role="alert" className="text-destructive" data-schedule-gone>{F.gone}</p>}
        <div className="flex min-w-0 flex-col gap-1">
          <span className="text-xs text-muted-foreground">{F.agent}</span>
          {agents.length === 0 ? <p className="text-muted-foreground">{F.noAgents}</p> : (
            <Select value={effectiveAgent ?? ''} disabled={busy} onValueChange={setAgent}>
              <SelectTrigger aria-label={F.agent} className="min-w-0 max-w-full"><SelectValue /></SelectTrigger>
              <SelectContent className={FIT_LIST} collisionPadding={8}>
                {agents.map(row => <SelectItem key={row.stem} value={row.stem}>{row.name}</SelectItem>)}
              </SelectContent>
            </Select>
          )}
        </div>
        <RunTargetFields target={target} busy={busy} />
        <TaskField value={task} disabled={busy} onChange={setTask} />
        <div className="flex min-w-0 flex-col gap-1">
          <label htmlFor={`${uid}-every`} className="text-xs text-muted-foreground">{F.every}</label>
          <div className="grid grid-cols-2 gap-2">
            <Input id={`${uid}-every`} type="number" min={1} step={1} inputMode="numeric" value={every.value} disabled={busy}
              onChange={(event) => setEvery({ ...every, value: event.target.value })} />
            <Select value={every.unit} disabled={busy} onValueChange={(unit) => setEvery({ ...every, unit: unit as Unit })}>
              <SelectTrigger aria-label={F.unit} className="min-w-0 max-w-full"><SelectValue /></SelectTrigger>
              <SelectContent className={FIT_LIST} collisionPadding={8}>
                {UNITS.map(unit => <SelectItem key={unit} value={unit}>{F.units[unit]}</SelectItem>)}
              </SelectContent>
            </Select>
          </div>
          {entered && Number.isInteger(minutes) && minutes > 0 && <p className="text-xs text-muted-foreground" data-schedule-per-day>{F.perDay(runsPerDay(minutes), budget?.limitMinutes)}</p>}
        </div>
      </div>
      <div className="flex min-w-0 shrink-0 flex-col gap-2">
        {problem !== null
          ? <p role="alert" className="break-words text-xs text-destructive" data-schedule-problem>{problem}</p>
          : (
            <p className="text-xs text-muted-foreground" data-schedule-notes>
              {F.whileOpen} {F.expires(SCHEDULE_EXPIRY_DAYS)}{editing && ` ${F.editResets}`}
            </p>
          )}
        {error !== null && <p role="alert" className="break-words text-xs text-destructive" data-schedule-error>{error}</p>}
        <div className="flex flex-wrap items-center gap-2">
          <Button type="button" size="sm" disabled={!canSave} onClick={() => void save()}>{busy ? F.saving : F.save}</Button>
          <Button type="button" size="sm" variant="outline" disabled={busy} onClick={onClose}>{F.back}</Button>
        </div>
      </div>
    </div>
  );
}
