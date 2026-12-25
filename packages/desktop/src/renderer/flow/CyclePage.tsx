/**
 * Страница цикла (8.3г). Идущий: сделано, темп, в работе, добавлено, график, дольше всего ждут, задачи. Завершённый —
 * только снимок. Просроченный сам не закрывается: страница говорит, что время вышло, и ждёт человека.
 */
import { ChevronLeft, Clock, Kanban, Lock, Play, Plus } from 'lucide-react';
import { cyclePace, daysBetween } from '@parley/core/task-metrics';
import { displayCalendarDay } from '../../shared/app-locale.js';
import { S } from '../../shared/strings.js';
import { relativeTimeAgo } from '../lib/relative-time.js';
import { Button } from '../ui/button.js';
import { CycleChart } from './CycleChart.js';
import { cycleDates, type CycleView } from './Cycles.js';
import { columnTitle } from './move-text.js';
import type { FlowTask } from './task-model.js';

export interface CyclePageActions {
  back(): void;
  showOnBoard(cycle: CycleView): void;
  start(cycle: CycleView): void;
  finish(cycle: CycleView): void;
  addTask(cycle: CycleView): void;
  openTask(taskId: string): void;
}

const box = 'flex min-w-0 flex-col gap-2 rounded-3xl border border-border bg-card px-4 py-3.5';
const head = 'm-0 text-sm font-semibold';
const row = 'flex min-w-0 flex-wrap items-baseline gap-x-2 border-t border-border py-1.5 text-sm first:border-t-0';
const link = 'min-w-0 flex-[1_1_160px] text-left font-medium underline-offset-2 [overflow-wrap:anywhere] hover:underline';

const Numbers = ({ items }: { items: readonly [string, string, string, string?][] }): JSX.Element => (
  <dl className="m-0 grid grid-cols-2 gap-x-3 gap-y-3 rounded-3xl border border-border bg-card px-4 py-3.5 min-[640px]:grid-cols-4">
    {items.map(([key, label, value, hint]) => (
      <div key={key} className="min-w-0" data-cycle-number={key}>
        <dt className="text-xs text-muted-foreground">{label}</dt>
        <dd className="m-0 text-xl font-semibold tabular-nums">{value}</dd>
        {hint !== undefined && hint !== '' && <dd className="m-0 text-xs text-muted-foreground">{hint}</dd>}
      </div>
    ))}
  </dl>
);

export function CyclePage({ cycle, running, today, now = new Date(), actions }: {
  cycle: CycleView;
  /** Идущий цикл проекта: пока он есть, другой не стартует. */
  running?: CycleView | undefined;
  today: string;
  now?: Date;
  actions: CyclePageActions;
}): JSX.Element {
  const C = S.flow.cycles;
  const { report } = cycle;
  const finished = report !== undefined;
  const left = daysBetween(today, cycle.endDate) + 1;
  const blocked = cycle.state === 'planned' && running !== undefined;
  const done = cycle.tasks.filter(task => task.column === 'done');
  const open = cycle.tasks.filter(task => task.column !== 'done');
  const unaccepted = done.filter(task => task.closed?.kind === 'unaccepted').length;
  const pace = cyclePace(cycle.tasks.length, cycle, today);
  const lag = pace - done.length;
  const count = (column: FlowTask['column']): number => open.filter(task => task.column === column).length;
  const waiting = open.filter(task => (task.column === 'in-progress' || task.column === 'review') && task.lastWorkAt !== null)
    .sort((a, b) => Date.parse(a.lastWorkAt!) - Date.parse(b.lastWorkAt!)).slice(0, 3);
  const Icon = finished ? Lock : cycle.state === 'active' ? Play : Clock;
  return (
    <section aria-label={cycle.name} className="mx-auto flex w-full max-w-[1080px] min-w-0 flex-col gap-3" data-cycle-page={cycle.id}>
      <div className="flex min-w-0 flex-col gap-1.5">
        <button type="button" className="inline-flex items-center gap-1 self-start text-sm text-muted-foreground hover:text-foreground" onClick={actions.back}><ChevronLeft className="size-4" aria-hidden="true" />{C.all}</button>
        <h1 className="m-0 text-2xl font-semibold [overflow-wrap:anywhere]">{cycle.name}</h1>
        <div className="flex flex-wrap items-center gap-2">
          <span className="inline-flex items-center gap-1 text-xs font-semibold" data-cycle-state><Icon className="size-3.5" aria-hidden="true" />{finished ? C.finished : cycle.state === 'planned' ? C.notStarted : left > 0 ? C.daysLeft(left) : C.timeUp}</span>
          <span className="min-w-0 text-xs text-muted-foreground [overflow-wrap:anywhere]">{cycleDates(cycle)}{cycle.purpose !== '' && ` · ${cycle.purpose}`}</span>
          <span className="flex-1" />
          {!finished && <Button type="button" size="sm" variant="outline" onClick={() => actions.showOnBoard(cycle)}><Kanban className="size-3.5" aria-hidden="true" />{S.flow.goals.onBoard}</Button>}
          {cycle.state === 'active' && <Button type="button" size="sm" onClick={() => actions.finish(cycle)}>{C.finish}</Button>}
          {cycle.state === 'planned' && <Button type="button" size="sm" disabled={blocked} onClick={() => actions.start(cycle)}>{C.start}</Button>}
        </div>
        {blocked && <p className="m-0 text-sm text-muted-foreground">{C.stillGoing(running.name)}</p>}
        {finished && <p className="m-0 text-sm text-muted-foreground">{C.asOf(new Date(report.finishedAt).toLocaleDateString())}</p>}
      </div>

      {finished ? (
        <>
          <Numbers items={[
            ['done', C.doneLine, S.flow.goals.of(report.done, report.total), report.unaccepted > 0 ? C.unaccepted(report.unaccepted) : ''],
            ['open', C.notFinished, String(report.total - report.done), C.notFinishedHint],
            ['added', C.added, String(report.added)],
            ['length', C.length, C.days(report.days), report.days < daysBetween(cycle.startDate, cycle.endDate) + 1 ? C.early(daysBetween(cycle.startDate, cycle.endDate) + 1) : ''],
          ]} />
          <section className={box}><h2 className={head}>{C.howItWent}</h2><CycleChart startDate={cycle.startDate} endDate={cycle.endDate} total={report.total} points={report.points} lastLabel={C.atFinish} /></section>
          <section className={box}>
            <h2 className={head}>{C.atFinishTasks}</h2>
            <ul className="m-0 list-none p-0">
              {report.items.map(item => (
                <li key={item.taskId} className={row} data-cycle-item={item.number}>
                  <span className="text-xs text-muted-foreground">{item.number}</span>
                  <button type="button" className={link} onClick={() => actions.openTask(item.taskId)}>{item.title}</button>
                  <span className="text-xs text-muted-foreground">{item.outcome === 'moved' ? C.movedTo(item.movedTo ?? '') : C.outcome[item.outcome]}</span>
                </li>
              ))}
            </ul>
          </section>
        </>
      ) : (
        <>
          {cycle.state === 'active' && (
            <>
              <Numbers items={[
                ['done', C.doneLine, S.flow.goals.of(done.length, cycle.tasks.length), unaccepted > 0 ? C.unaccepted(unaccepted) : ''],
                ['pace', C.pace, lag > 0 ? C.behind(lag) : C.onPace, C.paceHint(pace)],
                ['progress', columnTitle('in-progress'), String(count('in-progress')), C.inReview(count('review'))],
                ['added', C.added, String(cycle.added.length), C.markedInList],
              ]} />
              <section className={box}><h2 className={head}>{C.doneByDay}</h2><CycleChart startDate={cycle.startDate} endDate={cycle.endDate} total={cycle.tasks.length} points={cycle.points} lastLabel={C.now} /></section>
              {waiting.length > 0 && (
                <section className={box}>
                  <h2 className={head}>{C.waiting} <span className="font-normal text-muted-foreground">{C.noEvents}</span></h2>
                  <ul className="m-0 list-none p-0">
                    {waiting.map(task => (
                      <li key={task.id} className={row} data-cycle-waiting={task.number}>
                        <span className="text-xs text-muted-foreground">{task.number}</span>
                        <button type="button" className={link} onClick={() => actions.openTask(task.id)}>{task.title}</button>
                        <span className="text-xs text-muted-foreground">{columnTitle(task.column)} · {relativeTimeAgo(task.lastWorkAt!, now)}</span>
                      </li>
                    ))}
                  </ul>
                </section>
              )}
            </>
          )}
          <section className={box}>
            <div className="flex flex-wrap items-center gap-2">
              <h2 className={head}>{S.flow.goals.tasks} <span className="font-normal text-muted-foreground">{cycle.tasks.length}</span></h2>
              <span className="flex-1" />
              <Button type="button" size="sm" variant="outline" onClick={() => actions.addTask(cycle)}><Plus className="size-3.5" aria-hidden="true" />{S.flow.goals.addTask}</Button>
            </div>
            {cycle.tasks.length === 0 && <p className="m-0 text-sm text-muted-foreground">{S.flow.goals.noTasks}</p>}
            <ul className="m-0 list-none p-0">
              {[...open, ...done].map(task => (
                <li key={task.id} className={row} data-cycle-task={task.number}>
                  <span className="text-xs text-muted-foreground">{task.number}</span>
                  <button type="button" className={link} onClick={() => actions.openTask(task.id)}>{task.title}</button>
                  {cycle.added.includes(task.id) && <span className="text-xs text-muted-foreground" data-added>{C.addedMark(task.cycleEnteredAt === null ? '' : displayCalendarDay(task.cycleEnteredAt))}</span>}
                  <span className="text-xs text-muted-foreground">{columnTitle(task.column)}</span>
                </li>
              ))}
            </ul>
          </section>
        </>
      )}
    </section>
  );
}
