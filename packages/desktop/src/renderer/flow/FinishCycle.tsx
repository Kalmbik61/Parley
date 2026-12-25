/**
 * «Завершить цикл» (этап 8, задача 8.3д): про каждую незаконченную задачу решить, куда она идёт, и подтвердить одной
 * командой. Решение держится вместе с версией задачи: после конфликта список обновляется, решения по неизменившимся
 * задачам остаются, изменившиеся нужно решить заново. Отмена ничего не пишет.
 */
import { useRef, useState } from 'react';
import { daysBetween } from '@parley/core/task-metrics';
import { S } from '../../shared/strings.js';
import { Button } from '../ui/button.js';
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '../ui/dialog.js';
import { CycleFields, cycleDraftValid, type CycleDraft } from './CycleDialog.js';
import { cycleDates, type CycleView } from './Cycles.js';
import { columnTitle } from './move-text.js';

export type FinishTarget = 'next' | 'none';

export interface FinishCommand {
  cycleId: string;
  version: number;
  /** Весь состав: `to` есть у каждой открытой и нет у закрытых. */
  tasks: { taskId: string; version: number; to?: FinishTarget }[];
  next: { cycleId: string; version: number } | { create: CycleDraft } | null;
  startNext: boolean;
}

const addDays = (day: string, count: number): string => new Date(Date.parse(day) + count * 86_400_000).toISOString().slice(0, 10);

export function FinishCycle({ cycle, next, today, working, onFinish, onClose }: {
  cycle: CycleView;
  /** Уже запланированный следующий цикл. */
  next?: CycleView | undefined;
  today: string;
  /** Задача → кто над ней сейчас работает: агент продолжит и после завершения. */
  working?: ReadonlyMap<string, string> | undefined;
  /** `conflict` — состав изменился, ничего не записано; `failed` — другая ошибка, причину показывает вызывающий. */
  onFinish(command: FinishCommand): Promise<'done' | 'conflict' | 'failed'>;
  onClose(): void;
}): JSX.Element {
  const F = S.flow.finish;
  const [choices, setChoices] = useState<Record<string, { to: FinishTarget; version: number }>>({});
  const [draft, setDraft] = useState<CycleDraft>({ name: '', purpose: '', startDate: today, endDate: addDays(today, 6) });
  const [startNext, setStartNext] = useState(false);
  const [problem, setProblem] = useState<'conflict' | 'draft' | null>(null);
  const [busy, setBusy] = useState(false);
  const sending = useRef(false);

  const open = cycle.tasks.filter(task => task.column !== 'done');
  const chosen = (taskId: string, version: number): FinishTarget | undefined => (choices[taskId]?.version === version ? choices[taskId].to : undefined);
  const left = open.filter(task => chosen(task.id, task.version) === undefined).length;
  const moving = open.some(task => chosen(task.id, task.version) === 'next');
  const create = next === undefined && moving;
  const choose = (ids: readonly { id: string; version: number }[], to: FinishTarget): void =>
    setChoices(current => ({ ...current, ...Object.fromEntries(ids.map(task => [task.id, { to, version: task.version }])) }));
  const starting = startNext && (next !== undefined || create);
  const nextName = next?.name ?? draft.name.trim();

  const finish = async (): Promise<void> => {
    if (sending.current) return;
    if (create && !cycleDraftValid(draft)) { setProblem('draft'); return; }
    sending.current = true;
    setBusy(true);
    setProblem(null);
    try {
      const result = await onFinish({
        cycleId: cycle.id,
        version: cycle.version,
        tasks: cycle.tasks.map(task => ({ taskId: task.id, version: task.version, ...(task.column === 'done' ? {} : { to: chosen(task.id, task.version)! }) })),
        next: next !== undefined && (moving || starting) ? { cycleId: next.id, version: next.version }
          : create ? { create: { ...draft, name: draft.name.trim(), purpose: draft.purpose.trim() } } : null,
        startNext: starting,
      });
      if (result === 'done') onClose();
      if (result === 'conflict') setProblem('conflict');
    } finally {
      sending.current = false;
      setBusy(false);
    }
  };

  const target = next === undefined ? F.toNext : F.to(next.name);
  return (
    <Dialog open onOpenChange={value => { if (!value) onClose(); }}>
      <DialogContent className="flex max-h-[min(90vh,720px)] w-full max-w-2xl flex-col gap-3">
        <DialogHeader>
          <DialogTitle>{F.title}</DialogTitle>
          <DialogDescription>{F.summary(cycle.tasks.length - open.length, cycle.tasks.length, cycle.name)} {open.length === 0 ? F.nothingLeft : F.decide(open.length)}</DialogDescription>
        </DialogHeader>
        <div className="flex min-h-0 flex-col gap-3 overflow-y-auto text-sm">
          {problem === 'conflict' && <p role="alert" className="m-0 text-destructive">{F.conflict}</p>}
          {open.length > 0 && (
            <>
              <div className="flex flex-wrap items-center gap-2">
                <span className="text-muted-foreground">{F.all}</span>
                <Button type="button" size="sm" variant="outline" className="font-sans" onClick={() => choose(open, 'next')}>{target}</Button>
                <Button type="button" size="sm" variant="outline" onClick={() => choose(open, 'none')}>{F.noCycle}</Button>
              </div>
              <ul className="m-0 list-none p-0">
                {open.map(task => {
                  const agent = working?.get(task.id);
                  return (
                    <li key={task.id} className="flex min-w-0 flex-wrap items-center gap-x-3 gap-y-1 border-t border-border py-2 first:border-t-0" data-finish-task={task.number}>
                      <span className="min-w-0 flex-[1_1_220px] [overflow-wrap:anywhere]">{task.title}
                        <small className="block text-xs text-muted-foreground">{task.number} · {columnTitle(task.column)}{agent !== undefined && ` · ${F.willGoOn(agent)}`}</small>
                      </span>
                      <span role="group" aria-label={task.number} className="inline-flex rounded-full border border-border p-0.5">
                        {([['next', F.nextCycle], ['none', F.noCycle]] as const).map(([to, label]) => (
                          <button key={to} type="button" aria-pressed={chosen(task.id, task.version) === to}
                            className={`rounded-full px-3 py-1 text-xs font-semibold ${chosen(task.id, task.version) === to ? 'bg-primary text-primary-foreground' : 'hover:bg-foreground/10'}`}
                            onClick={() => choose([task], to)}>{label}</button>
                        ))}
                      </span>
                    </li>
                  );
                })}
              </ul>
            </>
          )}
          {create && (
            <div className="flex flex-col gap-2 rounded-2xl border border-border p-3" data-new-cycle>
              <span className="font-semibold">{F.noNext}</span>
              <CycleFields draft={draft} onChange={patch => { setProblem(null); setDraft(current => ({ ...current, ...patch })); }} />
            </div>
          )}
          {problem === 'draft' && <p role="alert" className="m-0 text-destructive">{S.flow.cycles.needs}</p>}
          {(next !== undefined || create) && (
            <label className="flex items-start gap-2">
              <input type="checkbox" className="mt-0.5" checked={startNext} onChange={event => setStartNext(event.target.checked)} />
              <span className="min-w-0 [overflow-wrap:anywhere]">
                {next === undefined && nextName === '' ? F.startNew : F.startToday(nextName)}
                {next !== undefined && daysBetween(today, next.startDate) > 0 && (
                  <span className="block text-xs text-muted-foreground" data-new-dates>{F.newDates(cycleDates({ startDate: today, endDate: next.endDate }), cycleDates(next))}</span>
                )}
              </span>
            </label>
          )}
        </div>
        <DialogFooter className="items-center gap-2">
          <span className="flex-1 text-xs text-muted-foreground">{F.note}</span>
          <Button type="button" variant="outline" onClick={onClose}>{S.board.cancel}</Button>
          <Button type="button" disabled={busy || left > 0} className={left > 0 ? 'font-sans' : undefined} data-finish onClick={() => { void finish(); }}>{left > 0 ? F.left(left) : F.confirm}</Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
