/**
 * Первый экран Flow (8.4в): что ждёт человека, числа по задачам, текущий цикл, недели и расход. Числа считает
 * `taskMetrics` из тех же строк, что и доска, и наружу отдаются сами списки: число равно числу карточек по построению.
 */
import type { ReactNode } from 'react';
import { daysBetween, dayInZone, taskMetrics, type TaskMetrics } from '@parley/core/task-metrics';
import { S } from '../../shared/strings.js';
import { Button } from '../ui/button.js';
import { MetricTile, ShareTile } from './MetricTile.js';
import { UsageByAgent, type UsageView } from './UsageByAgent.js';
import { WeeksChart, type WeekView } from './WeeksChart.js';
import type { FlowTask } from './task-model.js';

export type MetricKey = 'in-progress' | 'stalled' | 'review' | 'done-week' | 'first' | 'accepted';

/** Список за числом: им же фильтруется доска. */
export function metricTasks<T>(metrics: TaskMetrics<T>, key: MetricKey): T[] {
  switch (key) {
    case 'in-progress': return metrics.inProgress;
    case 'stalled': return metrics.stalled;
    case 'review': return metrics.review;
    case 'done-week': return metrics.doneWeek;
    case 'first': return metrics.firstTime.first;
    case 'accepted': return metrics.firstTime.accepted;
  }
}

export const metricLabel = (key: MetricKey): string => {
  const O = S.flow.overview;
  return { 'in-progress': O.inProgress, stalled: O.stalled, review: O.review, 'done-week': O.doneWeek, first: O.first, accepted: O.first }[key];
};

export interface CurrentCycleView {
  id: string;
  name: string;
  purpose: string;
  done: number;
  total: number;
  /** Сколько было бы сделано при ровном темпе к сегодняшнему дню. */
  pace: number;
  /** Ноль и меньше — срок вышел. */
  daysLeft: number;
}

const BOX = 'flex min-w-0 flex-col gap-2 rounded-3xl border border-border bg-card px-4 py-3.5';

function Box({ title, note, children }: { title: string; note?: string; children: ReactNode }): JSX.Element {
  return (
    <section aria-label={title} className={BOX}>
      <h2 className="m-0 flex flex-wrap items-baseline gap-x-2 text-base font-semibold">{title}{note !== undefined && <small className="text-xs font-normal text-muted-foreground">{note}</small>}</h2>
      {children}
    </section>
  );
}

export function Overview({ tasks, now, timeZone, stallHours, inProgressLimit, needs, changed, cycle, weeks, usage, onMetric, onCycle, onNewTask, onNewGoal }: {
  tasks: readonly FlowTask[];
  now: number;
  timeZone: string;
  stallHours: number;
  inProgressLimit: number | null;
  /** Готовые разделы «Ждёт вас» и «Изменилось». */
  needs: ReactNode;
  changed: ReactNode;
  cycle: CurrentCycleView | null;
  weeks: readonly WeekView[];
  usage: readonly UsageView[];
  onMetric(key: MetricKey): void;
  onCycle(cycleId: string): void;
  onNewTask(): void;
  onNewGoal(): void;
}): JSX.Element {
  const O = S.flow.overview;
  if (tasks.length === 0) return (
    <div className="flex h-full items-center justify-center p-4" data-overview>
      <div className="flex max-w-md flex-col items-center gap-3 text-center">
        <b className="text-xl font-semibold">{O.emptyTitle}</b>
        <p className="m-0 text-sm text-muted-foreground">{O.emptyText}</p>
        <div className="flex flex-wrap justify-center gap-2"><Button type="button" onClick={onNewTask}>{O.newTask}</Button><Button type="button" variant="outline" onClick={onNewGoal}>{O.setGoal}</Button></div>
      </div>
    </div>
  );
  const metrics = taskMetrics(tasks, { now, timeZone, stallHours });
  const { first, accepted, incomplete, notAccepted } = metrics.firstTime;
  const today = dayInZone(now, timeZone);
  const waits = metrics.review.flatMap(task => (task.submittedAt ? [daysBetween(dayInZone(task.submittedAt, timeZone), today)] : []));
  const oldest = waits.length === 0 ? 0 : Math.max(...waits);
  const lag = cycle === null ? 0 : cycle.pace - cycle.done;
  const percent = (value: number): number => (cycle === null || cycle.total === 0 ? 0 : (value / cycle.total) * 100);
  const link = 'cursor-pointer border-0 bg-transparent p-0 font-sans underline underline-offset-2 hover:text-foreground';
  return (
    <div className="mx-auto grid w-full max-w-[1080px] min-w-0 grid-cols-1 items-start gap-3 @min-[640px]:grid-cols-2" data-overview>
      <div className="flex min-w-0 flex-col gap-3">
        {needs}
        <Box title={O.weeks} note={O.byWeek}><WeeksChart weeks={weeks} /></Box>
      </div>
      <div className="flex min-w-0 flex-col gap-3">
        {cycle !== null && (
          <Box title={O.cycle} note={cycle.daysLeft > 0 ? O.daysLeft(cycle.daysLeft) : O.timeUp}>
            <button type="button" className={`${link} w-fit text-left text-[15px] font-semibold`} onClick={() => onCycle(cycle.id)}>{cycle.name}</button>
            {cycle.purpose !== '' && <span className="text-xs text-muted-foreground">{cycle.purpose}</span>}
            <span className="relative block h-2 rounded-full bg-foreground/10" role="img" aria-label={O.paceBar(cycle.done, cycle.total, cycle.pace)}>
              <i className="block h-full rounded-full bg-primary" style={{ width: `${percent(cycle.done)}%` }} />
              {cycle.total > 0 && <u className="absolute -top-0.5 h-3 w-0.5 bg-foreground no-underline" style={{ left: `${percent(cycle.pace)}%` }} />}
            </span>
            <span className="flex flex-wrap justify-between gap-2 text-xs"><span>{O.cycleDone(cycle.done, cycle.total)}</span>
              <span className={lag > 0 ? 'text-amber-600 dark:text-amber-400' : 'text-muted-foreground'}>{lag > 0 ? O.behind(lag) : O.onPace}</span></span>
          </Box>
        )}
        <div className="grid grid-cols-2 gap-2.5">
          <MetricTile metric="in-progress" label={O.inProgress} value={metrics.inProgress.length} note={inProgressLimit === null ? O.noLimit : O.softLimit(inProgressLimit)} onOpen={() => onMetric('in-progress')} />
          <MetricTile metric="stalled" label={O.stalled} value={metrics.stalled.length} note={O.quietFor(stallHours)} onOpen={() => onMetric('stalled')} />
          <MetricTile metric="review" label={O.review} value={metrics.review.length} note={oldest > 0 ? O.oldest(oldest) : O.nothingLate} onOpen={() => onMetric('review')} />
          <MetricTile metric="done-week" label={O.doneWeek} value={metrics.doneWeek.length} note={weeks.length >= 2 ? O.weekBefore(weeks.at(-2)!.done) : O.allCount} onOpen={() => onMetric('done-week')} />
          <ShareTile label={O.first} value={accepted.length === 0 ? '—' : `${Math.round((first.length / accepted.length) * 100)}%`}>
            {accepted.length === 0 ? <span>{O.noResults}</span> : <>
              <button type="button" className={link} data-share="first" onClick={() => onMetric('first')}>{O.acceptedFirst(first.length)}</button>
              <button type="button" className={link} data-share="accepted" onClick={() => onMetric('accepted')}>{O.ofResults(accepted.length)}</button>
            </>}
            {incomplete.length + notAccepted.length > 0 && <span className="w-full">{O.notCounted(O.excluded(incomplete.length, notAccepted.length))}</span>}
          </ShareTile>
        </div>
        {changed}
        <Box title={O.spend} note={O.spendHint}><UsageByAgent rows={usage} /></Box>
      </div>
    </div>
  );
}
