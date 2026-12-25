/** Команды целей (8.2а): повтор ключа, конфликт версии, оценка человека и удаление без потерь у задач. */
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createTask, moveTask, updateTask } from './task-commands.js';
import { createGoal, readGoals, removeGoal, updateGoal } from './task-goals.js';
import { readTask } from './task-store.js';
import { openTaskTestProject } from '../../test/task-project.js';

let fixture: Awaited<ReturnType<typeof openTaskTestProject>>;
beforeEach(async () => { fixture = await openTaskTestProject(); });
afterEach(() => fixture.dispose());
const fields = { name: ' Payment without errors ', result: 'Fewer than 1 of 100 fail', dueDate: '2099-01-10' };

describe('цели', () => {
  it('создание повторяется по ключу, правка по старой версии — конфликт, плохие поля не пишутся', async () => {
    const { db, projectId, command } = fixture;
    const key = command();
    const first = await createGoal(db, key, fields);
    expect(await createGoal(db, key, fields)).toEqual(first);
    expect(first.goals).toMatchObject([{ name: 'Payment without errors', assessment: null, version: 1 }]);
    const { id } = first.goals[0]!;
    const next = await updateGoal(db, command(), { goalId: id, version: 1 }, { assessment: 'reached' });
    expect(next.goals[0]).toMatchObject({ assessment: 'reached', version: 2 });
    await expect(updateGoal(db, command(), { goalId: id, version: 1 }, { name: 'Late' })).rejects.toThrow(expect.objectContaining({ code: 'task-conflict' }));
    await expect(createGoal(db, command(), { ...fields, dueDate: '2000-01-01' })).rejects.toThrow(expect.objectContaining({ code: 'task-invalid' }));
    await expect(createGoal(db, { ...command(), actor: 'w-01/s-01' }, fields)).rejects.toThrow();
    expect(readGoals(db, projectId)).toHaveLength(1);
  });

  it('закрытие задач не меняет оценку; удаление снимает цель и оставляет номера, колонки и даты', async () => {
    const { db, projectId, command } = fixture;
    const goal = (await createGoal(db, command(), fields)).goals[0]!;
    const made = await createTask(db, command(), { title: 'One', goalId: goal.id, dueDate: '2099-01-01' });
    const done = await moveTask(db, command(), { taskId: made.task.id, version: made.task.version }, { toColumn: 'done', orderVersion: 0, requires: [] }, { rule: false });
    expect(readGoals(db, projectId)[0]).toMatchObject({ assessment: null, version: 1 });
    const removed = await removeGoal(db, command(), { goalId: goal.id, version: 1 });
    expect(removed.goals).toEqual([]);
    const task = readTask(db, projectId, made.task.id)!;
    expect(task).toMatchObject({ goalId: null, number: done.task.number, column: 'done', dueDate: '2099-01-01', version: done.task.version + 1 });
    await expect(updateTask(db, command(), { taskId: task.id, version: task.version }, { goalId: goal.id })).rejects.toThrow();
  });
});
