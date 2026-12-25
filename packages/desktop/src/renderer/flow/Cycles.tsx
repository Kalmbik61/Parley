/** Список циклов (8.3г): идущий, следующие, завершённые. У завершённого числа берутся из снимка. */
import { Plus } from 'lucide-react';
import { displayCalendarDay } from '../../shared/app-locale.js';
import { S } from '../../shared/strings.js';
import { Button } from '../ui/button.js';
import type { CyclePointView } from './CycleChart.js';
import { Progress } from './Goals.js';
import type { FlowTask } from './task-model.js';

export type CycleOutcome = 'accepted' | 'manual' | 'unaccepted' | 'analysis' | 'moved' | 'no-cycle';

/** Неизменяемый отчёт завершённого цикла: после него задачи можно менять, а числа остаются. */
export interface CycleReportView {
  finishedAt: string;
  total: number;
  done: number;
  unaccepted: number;
  added: number;
  /** Фактическая длина в днях. */
  days: number;
  points: CyclePointView[];
  items: { taskId: string; number: string; title: string; outcome: CycleOutcome; movedTo?: string | undefined }[];
}

export interface CycleView {
  id: string;
  /** Версия для завершения: чужое изменение цикла — конфликт. */
  version: number;
  name: string;
  purpose: string;
  startDate: string;
  endDate: string;
  state: 'planned' | 'active' | 'finished';
  /** Нынешний состав; у завершённого не используется. */
  tasks: FlowTask[];
  /** Вошедшие после старта. */
  added: string[];
  points: CyclePointView[];
  report?: CycleReportView | undefined;
}

export const cycleDates = (cycle: Pick<CycleView, 'startDate' | 'endDate'>): string => `${displayCalendarDay(cycle.startDate)} – ${displayCalendarDay(cycle.endDate)}`;

export function Cycles({ cycles, onOpen, onNew }: { cycles: readonly CycleView[]; onOpen(cycleId: string): void; onNew(): void }): JSX.Element {
  const C = S.flow.cycles;
  return (
    <section aria-label={C.title} className="mx-auto flex w-full max-w-[1080px] min-w-0 flex-col gap-3" data-cycles>
      <div className="flex flex-wrap items-center gap-2">
        <span className="min-w-0 flex-[1_1_260px] text-sm text-muted-foreground">{C.intro}</span>
        <Button type="button" variant="outline" onClick={onNew}><Plus className="size-3.5" aria-hidden="true" />{C.new}</Button>
      </div>
      {cycles.length === 0 && <p className="m-0 rounded-3xl border border-border bg-card px-4 py-3.5 text-sm text-muted-foreground">{C.none}</p>}
      {(['active', 'planned', 'finished'] as const).map(state => {
        const list = cycles.filter(cycle => cycle.state === state);
        if (list.length === 0) return null;
        return (
          <section key={state} data-cycle-group={state}>
            <h2 className="m-0 mb-1.5 text-sm font-semibold">{C.group[state]}</h2>
            <ul className="m-0 list-none rounded-3xl border border-border bg-card px-3 py-1">
              {list.map(cycle => {
                const total = cycle.report?.total ?? cycle.tasks.length;
                const done = cycle.report?.done ?? cycle.tasks.filter(task => task.column === 'done').length;
                return (
                  <li key={cycle.id} className="border-t border-border first:border-t-0">
                    <button type="button" data-cycle={cycle.id} className="grid w-full min-w-0 grid-cols-1 items-center gap-x-3 gap-y-1 rounded-xl px-1 py-2.5 text-left text-sm hover:bg-foreground/5 min-[640px]:grid-cols-[minmax(0,1fr)_190px_110px]" onClick={() => onOpen(cycle.id)}>
                      <span className="min-w-0 [overflow-wrap:anywhere]"><b className="font-semibold">{cycle.name}</b><small className="block text-xs text-muted-foreground">{cycle.purpose}</small></span>
                      <span className="text-muted-foreground">{cycleDates(cycle)}</span>
                      <span className="flex items-center gap-2 whitespace-nowrap">{S.flow.goals.of(done, total)}<Progress done={done} total={total} /></span>
                    </button>
                  </li>
                );
              })}
            </ul>
          </section>
        );
      })}
    </section>
  );
}
