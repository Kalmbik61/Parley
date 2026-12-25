/** Список целей (этап 8, задача 8.2в): состояние словом и значком, сколько задач закрыто и срок. */
import { CircleCheck, CircleDashed, CircleHelp, CircleX, Plus, TriangleAlert } from 'lucide-react';
import { goalPace, type GoalState } from '@parley/core/task-metrics';
import { displayCalendarDay } from '../../shared/app-locale.js';
import { S } from '../../shared/strings.js';
import { Button } from '../ui/button.js';
import type { DocumentView } from './DocumentList.js';
import type { FlowTask } from './task-model.js';

export interface GoalView {
  id: string;
  name: string;
  /** «Как поймём, что получилось». */
  result: string;
  startDate: string | null;
  dueDate: string | null;
  assessment: 'reached' | 'not-reached' | null;
  documents: DocumentView[];
  tasks: FlowTask[];
}

const TONE: Record<GoalState, [typeof CircleCheck, string]> = {
  reached: [CircleCheck, 'text-primary'], 'not-reached': [CircleX, 'text-destructive'], empty: [CircleDashed, 'text-muted-foreground'],
  unknown: [CircleDashed, 'text-muted-foreground'], check: [CircleHelp, 'text-primary'], 'on-track': [CircleCheck, 'text-primary'],
  'at-risk': [TriangleAlert, 'text-amber-600 dark:text-amber-400'], behind: [TriangleAlert, 'text-destructive'],
};

export function GoalStatus({ state }: { state: GoalState }): JSX.Element {
  const [Icon, tone] = TONE[state];
  return <span className={`inline-flex items-center gap-1 text-xs font-semibold ${tone}`} data-goal-state={state}><Icon className="size-3.5" aria-hidden="true" />{S.flow.goals.state[state]}</span>;
}

export const Progress = ({ done, total }: { done: number; total: number }): JSX.Element => (
  <span className="block h-1.5 w-full overflow-hidden rounded-full bg-foreground/10"><i className="block h-full rounded-full bg-primary" style={{ width: `${total === 0 ? 0 : (done / total) * 100}%` }} /></span>
);

export function Goals({ goals, today, onOpen, onNew }: { goals: readonly GoalView[]; today: string; onOpen(goalId: string): void; onNew(): void }): JSX.Element {
  const G = S.flow.goals;
  return (
    <section aria-label={G.title} className="mx-auto flex w-full max-w-[1080px] min-w-0 flex-col gap-3" data-goals>
      <div className="flex flex-wrap items-center gap-2">
        <span className="min-w-0 flex-[1_1_260px] text-sm text-muted-foreground">{G.intro}</span>
        <Button type="button" variant="outline" onClick={onNew}><Plus className="size-3.5" aria-hidden="true" />{G.new}</Button>
      </div>
      {goals.length === 0 ? <p className="m-0 rounded-3xl border border-border bg-card px-4 py-3.5 text-sm text-muted-foreground">{G.none}</p> : (
        <ul className="m-0 list-none rounded-3xl border border-border bg-card px-3 py-1">
          {goals.map(goal => {
            const pace = goalPace(goal, goal.tasks, today);
            return (
              <li key={goal.id} className="border-t border-border first:border-t-0">
                <button type="button" data-goal={goal.id} className="grid w-full min-w-0 grid-cols-1 items-center gap-x-3 gap-y-1 rounded-xl px-1 py-2.5 text-left text-sm hover:bg-foreground/5 min-[640px]:grid-cols-[minmax(0,1fr)_150px_110px_110px]" onClick={() => onOpen(goal.id)}>
                  <span className="min-w-0 [overflow-wrap:anywhere]"><b className="font-semibold">{goal.name}</b><small className="block text-xs text-muted-foreground">{goal.result}</small></span>
                  <GoalStatus state={pace.state} />
                  <span className="flex items-center gap-2 whitespace-nowrap">{G.of(pace.done, pace.total)}<Progress done={pace.done} total={pace.total} /></span>
                  <span className="text-muted-foreground">{goal.dueDate === null ? G.noDate : G.by(displayCalendarDay(goal.dueDate))}</span>
                </button>
              </li>
            );
          })}
        </ul>
      )}
    </section>
  );
}
