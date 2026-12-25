/** Страница цели (8.2в): правило состояния с обеими долями, оценка человека, задачи и документы. */
import { ChevronLeft, Kanban, Plus } from 'lucide-react';
import { goalPace } from '@parley/core/task-metrics';
import { displayCalendarDay } from '../../shared/app-locale.js';
import { S } from '../../shared/strings.js';
import { Button } from '../ui/button.js';
import { DocumentList, type DocumentView } from './DocumentList.js';
import { GoalStatus, Progress, type GoalView } from './Goals.js';
import { columnTitle } from './move-text.js';
import type { FlowTask } from './task-model.js';

export interface GoalPageActions {
  back(): void;
  showOnBoard(goal: GoalView): void;
  edit(goal: GoalView): void;
  remove(goal: GoalView): void;
  assess(goal: GoalView, assessment: GoalView['assessment']): void;
  openTask(task: FlowTask): void;
  addTask(goal: GoalView): void;
  linkDocument(goal: GoalView): void;
  findDocument(goal: GoalView, document: DocumentView): void;
  moveDocument(goal: GoalView, documentId: string, afterDocumentId: string | null): void;
  removeDocument(goal: GoalView, documentId: string): void;
}

const box = 'flex min-w-0 flex-col gap-2 rounded-3xl border border-border bg-card px-4 py-3.5';
const head = 'm-0 text-sm font-semibold';

export function GoalPage({ goal, today, workKey, actions }: { goal: GoalView; today: string; workKey?: string | undefined; actions: GoalPageActions }): JSX.Element {
  const G = S.flow.goals;
  const pace = goalPace(goal, goal.tasks, today);
  const share = (part: number, all: number): number => Math.round((all === 0 ? 0 : part / all) * 100);
  const gone = pace.time === null ? 0 : share(pace.time.gone, pace.time.all);
  const closed = share(pace.done, pace.total);
  const why = goal.assessment !== null ? G.marked(G.state[goal.assessment], pace.done, pace.total)
    : pace.state === 'empty' ? G.addToSee
    : pace.state === 'check' ? G.checkIt
    : pace.state === 'unknown' ? G.noPace
    : G.rule(closed, gone, Math.max(0, gone - closed));
  return (
    <section aria-label={goal.name} className="mx-auto flex w-full max-w-[1080px] min-w-0 flex-col gap-3" data-goal-page={goal.id}>
      <div className="flex min-w-0 flex-col gap-1.5">
        <button type="button" className="inline-flex items-center gap-1 self-start text-sm text-muted-foreground hover:text-foreground" onClick={actions.back}><ChevronLeft className="size-4" aria-hidden="true" />{G.all}</button>
        <h1 className="m-0 text-2xl font-semibold [overflow-wrap:anywhere]">{goal.name}</h1>
        <div className="flex flex-wrap items-center gap-2">
          <GoalStatus state={pace.state} />
          <span className="text-xs text-muted-foreground">{goal.startDate === null ? '' : `${displayCalendarDay(goal.startDate)} – `}{goal.dueDate === null ? G.noDate : displayCalendarDay(goal.dueDate)}</span>
          <span className="flex-1" />
          <Button type="button" size="sm" variant="outline" onClick={() => actions.showOnBoard(goal)}><Kanban className="size-3.5" aria-hidden="true" />{G.onBoard}</Button>
          <Button type="button" size="sm" variant="outline" onClick={() => actions.edit(goal)}>{G.edit}</Button>
          <Button type="button" size="sm" variant="outline" onClick={() => actions.remove(goal)}>{G.remove}</Button>
        </div>
        <p className="m-0 max-w-[80ch] text-sm text-muted-foreground" data-goal-why>{why}</p>
      </div>
      <section className={box}>
        <h2 className={head}>{G.how}</h2>
        <p className="m-0 whitespace-pre-line text-[15px] [overflow-wrap:anywhere]">{goal.result}</p>
        <div className="flex flex-wrap items-center gap-2 text-sm">
          <span>{G.reachedQuestion}</span>
          <div role="group" aria-label={G.reachedQuestion} className="inline-flex rounded-full border border-border p-0.5">
            {([[null, G.notChecked], ['reached', G.state.reached], ['not-reached', G.state['not-reached']]] as const).map(([value, label]) => (
              <button key={label} type="button" aria-pressed={goal.assessment === value}
                className={`rounded-full px-3 py-1 text-xs font-semibold ${goal.assessment === value ? 'bg-primary text-primary-foreground' : 'hover:bg-foreground/10'}`}
                onClick={() => actions.assess(goal, value)}>{label}</button>
            ))}
          </div>
          <span className="text-xs text-muted-foreground">{G.onlyYou}</span>
        </div>
      </section>
      <section className={box}>
        <div className="flex flex-wrap items-center gap-2">
          <h2 className={head}>{G.tasks} <span className="font-normal text-muted-foreground" data-goal-count>{G.done(pace.done, pace.total)}{pace.unaccepted > 0 && `, ${G.unaccepted(pace.unaccepted)}`}</span></h2>
          <span className="flex-1" />
          <Button type="button" size="sm" variant="outline" onClick={() => actions.addTask(goal)}><Plus className="size-3.5" aria-hidden="true" />{G.addTask}</Button>
        </div>
        <Progress done={pace.done} total={pace.total} />
        {goal.tasks.length === 0 && <p className="m-0 text-sm text-muted-foreground">{G.noTasks}</p>}
        <ul className="m-0 list-none p-0">
          {goal.tasks.map(task => (
            <li key={task.id} className="flex min-w-0 flex-wrap items-baseline gap-x-2 border-t border-border py-1.5 text-sm first:border-t-0" data-goal-task={task.number}>
              <span className="text-xs text-muted-foreground">{task.number}</span>
              <button type="button" className="min-w-0 flex-1 text-left font-medium underline-offset-2 [overflow-wrap:anywhere] hover:underline" onClick={() => actions.openTask(task)}>{task.title}</button>
              {task.column === 'done' && task.closed?.kind === 'unaccepted' && <span className="text-xs text-muted-foreground">{G.withoutAcceptance}</span>}
              <span className="text-xs text-muted-foreground">{columnTitle(task.column)}</span>
            </li>
          ))}
        </ul>
      </section>
      <section className={box}>
        <h2 className={head}>{S.flow.extras.documents}</h2>
        {goal.documents.length === 0 && <p className="m-0 text-sm text-muted-foreground">{G.documentsHint}</p>}
        <DocumentList documents={goal.documents} workKey={workKey}
          onMove={(id, after) => actions.moveDocument(goal, id, after)}
          onRemove={id => actions.removeDocument(goal, id)}
          onFind={document => actions.findDocument(goal, document)} />
        <Button type="button" size="sm" variant="secondary" className="self-start" onClick={() => actions.linkDocument(goal)}><Plus className="size-3.5" aria-hidden="true" />{G.link}</Button>
      </section>
    </section>
  );
}
