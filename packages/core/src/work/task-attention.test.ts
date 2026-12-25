/** «Ждёт вас» (8.1а): отсрочка одной причины открывает следующую, новая сдача видна, срок снимается. */
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { openTaskTestProject } from '../../test/task-project.js';
import { readAttention, snoozeAttention } from './task-attention.js';
import { createTask, moveTask, updateTask } from './task-commands.js';

let fixture: Awaited<ReturnType<typeof openTaskTestProject>>;
beforeEach(async () => { fixture = await openTaskTestProject(); });
afterEach(() => fixture.dispose());
const kinds = (items: { kind: string; snoozedUntil: string | null }[]) => items.map((item) => `${item.kind}${item.snoozedUntil === null ? '' : ' snoozed'}`);

/** Сданный и не принятый результат, как его пишет движок: событие сдачи и переезд в Review. */
async function submitted(title: string, dueDate?: string) {
  const { db, command, projectId } = fixture;
  const { task } = await createTask(db, command(), { title, ...(dueDate === undefined ? {} : { dueDate }) });
  db.prepare("UPDATE tasks SET board_column = 'review' WHERE id = ?").run(task.id);
  db.prepare("INSERT INTO task_events (project_id, seq, command_id, command_index, actor, kind, at, task_id, to_column) VALUES (?, ?, ?, 0, 'w-01/s-01', 'submitted', ?, ?, 'review')")
    .run(projectId, 1000 + task.position, `sub-${task.id}`, '2026-12-24T10:00:00.000Z', task.id);
  return task;
}

describe('ждёт вас', () => {
  it('одна строка на задачу; отсрочка причины открывает следующую и переживает повторное чтение; истёкшая не действует', async () => {
    const { db, projectId, command } = fixture;
    const task = await submitted('Done by an agent', '2026-12-01');
    const manual = await createTask(db, command(), { title: 'Manual review' });
    await moveTask(db, command(), { taskId: manual.task.id, version: manual.task.version }, { toColumn: 'review', orderVersion: 0, requires: [] }, { rule: false }).catch(() => undefined);
    const first = readAttention(db, projectId, '2026-12-26T12:00:00.000Z');
    expect(kinds(first.items)).toEqual(['result']);
    expect(first.items[0]).toMatchObject({ taskId: task.id, cause: 'result:2026-12-24T10:00:00.000Z' });
    const snoozed = await snoozeAttention(db, command(), { taskId: task.id, cause: first.items[0]!.cause, snooze: true });
    expect(kinds(snoozed.items)).toEqual(['result snoozed', 'due']);
    const until = snoozed.items.find((item) => item.snoozedUntil !== null)!.snoozedUntil!;
    expect(until).toMatch(/T09:00:00\.000Z$/);
    expect(kinds(readAttention(db, projectId, until).items)).toEqual(['result']);
    const back = await snoozeAttention(db, command(), { taskId: task.id, cause: first.items[0]!.cause, snooze: false });
    expect(kinds(back.items)).toEqual(['result']);
    await expect(snoozeAttention(db, command(), { taskId: task.id, cause: 'result:other', snooze: true })).rejects.toThrow(expect.objectContaining({ code: 'task-conflict' }));
  });

  it('смена срока и закрытие убирают просрочку; сегодняшний срок не просрочен', async () => {
    const { db, projectId, command } = fixture;
    const { task } = await createTask(db, command(), { title: 'Late', dueDate: '2026-12-25' });
    const at = '2026-12-26T12:00:00.000Z';
    expect(kinds(readAttention(db, projectId, at).items)).toEqual(['due']);
    expect(kinds(readAttention(db, projectId, '2026-12-25T12:00:00.000Z').items)).toEqual([]);
    const moved = await updateTask(db, command(), { taskId: task.id, version: task.version }, { dueDate: '2027-01-10' });
    expect(readAttention(db, projectId, at).items).toEqual([]);
    const late = await updateTask(db, command(), { taskId: task.id, version: moved.task.version }, { dueDate: '2026-12-01' });
    await moveTask(db, command(), { taskId: task.id, version: late.task.version }, { toColumn: 'done', orderVersion: 0, requires: [] }, { rule: false });
    expect(readAttention(db, projectId, at).items).toEqual([]);
  });
});
