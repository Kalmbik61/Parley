/** Одно состояние задачи для карточки и панели: два места не могут говорить разное. */
import { S } from '../../shared/strings.js';
import type { useCardRun } from '../board/use-card-run.js';
import { activityFor } from '../store/activity.js';
import type { FlowTask } from './task-model.js';

type Run = Pick<ReturnType<typeof useCardRun>, 'alive' | 'dispatch' | 'agent' | 'line' | 'run' | 'activity'>;

/** Кто работает, тот же, что и владелец задачи: тогда о нём одна строка. */
export const agentIsOwner = (task: FlowTask, { agent, dispatch }: Run): boolean =>
  agent != null && dispatch !== null && (dispatch.runRef === task.taken || task.taken === undefined);

/** Задачу в Review никто не сдавал и никто не держит: её туда поставил человек. */
export const movedByHand = (task: FlowTask): boolean =>
  task.column === 'review' && !task.submittedAt && !task.execution.submitted && task.execution.owner === null && task.taken === undefined;

/**
 * `text` — строка о ходе работы (пустая — нечего сказать), `running` — есть что останавливать. Сданная задача ждёт
 * человека, а в Done работы нет, какая бы запись запуска ни осталась. Проверка колонки Review — отдельный запуск.
 */
export function taskState(task: FlowTask, run: Run): { text: string; running: boolean } {
  if (task.column === 'done') {
    const live = run.alive !== null;
    return { text: live ? '' : run.line, running: false };
  }
  if (task.column === 'review' && run.alive?.trigger !== 'rule:review' && (task.submittedAt || task.execution.submitted)) {
    return { text: S.flow.handedIn, running: false };
  }
  if (movedByHand(task)) return { text: S.flow.movedByHand, running: run.alive !== null };
  // Только по пришедшей активности: без неё о простое ничего не известно.
  const idle = agentIsOwner(task, run) && run.dispatch?.state === 'running' && run.run !== null
    && activityFor(run.activity, run.run.ref)?.activity.activity === 'idle';
  return { text: idle ? S.flow.idleRun : run.line, running: run.alive !== null };
}
