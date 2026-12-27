/** Запланированные циклы (8.3б): правка по состоянию и удаление без потерь у задач. */
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { openTaskTestProject } from '../../test/task-project.js';
import { createTask } from './task-commands.js';
import { createCycle, readCycles, removeCycle, updateCycle } from './task-cycle-commands.js';
import { readTask } from './task-store.js';

let fixture: Awaited<ReturnType<typeof openTaskTestProject>>;
beforeEach(async () => { fixture = await openTaskTestProject(); });
afterEach(() => fixture.dispose());
import { createGoal } from './task-goals.js';
const fields = { name: ' Week 1 ', purpose: 'Search', goalId: null, startDate: '2026-12-28', endDate: '2027-01-03' };
const refused = (code: string) => expect.objectContaining({ code });

describe('запланированные циклы', () => {
  it('у запланированного меняется всё, у идущего — название и цель периода, у завершённого — ничего', async () => {
    const { db, projectId, command } = fixture;
    const made = await createCycle(db, command(), fields);
    const { id } = made.cycles[0]!;
    expect(made.cycles[0]).toMatchObject({ name: 'Week 1', state: 'planned', version: 1 });
    await expect(createCycle(db, command(), { ...fields, endDate: '2026-12-27' })).rejects.toThrow(refused('task-invalid'));
    await updateCycle(db, command(), { cycleId: id, version: 1 }, { endDate: '2027-01-10' });
    db.prepare("UPDATE cycles SET state = 'active' WHERE id = ?").run(id);
    await expect(updateCycle(db, command(), { cycleId: id, version: 2 }, { endDate: '2027-01-11' })).rejects.toThrow(refused('task-conflict'));
    await expect(removeCycle(db, command(), { cycleId: id, version: 2 })).rejects.toThrow(refused('task-conflict'));
    const goal = (await createGoal(db, command(), { name: 'G', result: 'R', dueDate: '2099-01-01' })).goals[0]!;
    await updateCycle(db, command(), { cycleId: id, version: 2 }, { purpose: 'Search is fast', goalId: goal.id });
    db.prepare("UPDATE cycles SET state = 'closed' WHERE id = ?").run(id);
    await expect(updateCycle(db, command(), { cycleId: id, version: 3 }, { name: 'Late' })).rejects.toThrow(refused('task-conflict'));
    expect(readCycles(db, projectId)).toMatchObject([{ name: 'Week 1', purpose: 'Search is fast', endDate: '2027-01-10' }]);
  });

  it('удаление выводит задачи из цикла с записью в журнале, колонки прежние', async () => {
    const { db, projectId, command } = fixture;
    const cycle = (await createCycle(db, command(), fields)).cycles[0]!;
    const { task } = await createTask(db, command(), { title: 'One', cycleId: cycle.id });
    expect((await removeCycle(db, command(), { cycleId: cycle.id, version: 1 })).cycles).toEqual([]);
    expect(readTask(db, projectId, task.id)).toMatchObject({ cycleId: null, column: task.column, version: task.version + 1 });
    expect(db.prepare("SELECT kind FROM task_events WHERE task_id = ? AND cycle_id = ? ORDER BY seq").all(task.id, cycle.id).map((row) => row['kind']))
      .toEqual(['cycle-entered', 'cycle-left']);
  });
});
