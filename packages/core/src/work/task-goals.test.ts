/** Команды целей (8.2а): повтор ключа, конфликт версии, оценка человека и удаление без потерь у задач. */
import { symlinkSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createTask, moveTask, updateTask } from './task-commands.js';
import { addGoalDocument, createGoal, moveGoalDocument, readGoals, relinkGoalDocument, removeGoal, removeGoalDocument, updateGoal } from './task-goals.js';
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

describe('документы цели', () => {
  it('только .md внутри проекта; путь и ссылка наружу отклонены; «Указать файл» сохраняет место', async () => {
    const { db, projectId, command } = fixture;
    const root = String(db.prepare('SELECT path FROM task_projects WHERE id = ?').get(projectId)!['path']);
    const file = (name: string): string => { const full = path.join(root, name); writeFileSync(full, 'x'); return full; };
    const outside = path.join(root, '..', 'outside.md');
    writeFileSync(outside, 'x');
    symlinkSync(outside, path.join(root, 'link.md'));
    file('plain.txt');
    symlinkSync(path.join(root, 'plain.txt'), path.join(root, 'inner.md'));
    const goal = (await createGoal(db, command(), fields)).goals[0]!;
    const change = (version: number) => ({ goalId: goal.id, version });
    await expect(addGoalDocument(db, command(), change(1), { source: path.join(root, 'inner.md') })).rejects.toThrow(expect.objectContaining({ code: 'task-invalid' }));
    for (const source of [outside, path.join(root, 'link.md'), file('notes.txt'), path.join(root, 'absent.md')]) {
      await expect(addGoalDocument(db, command(), change(1), { source })).rejects.toThrow(expect.objectContaining({ code: 'task-invalid' }));
    }
    await addGoalDocument(db, command(), change(1), { source: file('a.md') });
    const two = await addGoalDocument(db, command(), change(2), { source: file('b.md') });
    const [first, second] = two.goals[0]!.documents;
    const moved = await moveGoalDocument(db, command(), change(3), second!.id, null);
    expect(moved.goals[0]!.documents.map((document) => document.path)).toEqual(['b.md', 'a.md']);
    await expect(relinkGoalDocument(db, command(), change(4), first!.id, path.join(root, 'inner.md'))).rejects.toThrow(expect.objectContaining({ code: 'task-invalid' }));
    const relinked = await relinkGoalDocument(db, command(), change(4), first!.id, file('c.md'));
    expect(relinked.goals[0]!.documents.map((document) => document.path)).toEqual(['b.md', 'c.md']);
    const left = await removeGoalDocument(db, command(), change(5), second!.id);
    expect(left.goals[0]).toMatchObject({ version: 6, documents: [{ path: 'c.md' }] });
  });
});
