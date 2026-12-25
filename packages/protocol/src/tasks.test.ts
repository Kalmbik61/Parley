import { describe, expect, it } from 'vitest';
import { METHODS } from './methods.js';
import { REMOTE_STAGES, isRemoteForbidden } from './remote/allowlist.js';
import { taskCard, taskMethodSchemas, tasksChanged } from './tasks.js';

const card = {
  id: 't-1', projectId: 'p-1', number: 'b-001', title: 'Title', description: '', section: null, author: null, workId: null,
  dueDate: null, priority: 'none', column: 'backlog', position: 1024, goalId: null, cycleId: null, cycleEnteredAt: null,
  criteriaVersion: 1, lastWorkAt: null, closed: null, archivedAt: null, version: 1, createdAt: null, updatedAt: 'now', submittedAt: null, execution: { owner: null, submitted: false, unaccepted: false, analysis: false },
  labelIds: [], items: { done: 0, total: 0 }, blockedBy: [],
};
const change = { projectId: 'p-1', taskId: 't-1', commandId: 'c-1', version: 1 };

describe('tasks wire boundary', () => {
  it('reads a card with unknown dates and rejects extra fields', () => {
    expect(taskCard.parse(card)).toEqual(card);
    expect(taskCard.safeParse({ ...card, taken: 'w-01/s-01' }).success).toBe(false);
    expect(tasksChanged.safeParse({ projectId: 'p-1', seq: 1, path: '/secret' }).success).toBe(false);
  });

  it('does not let a client choose the author, generation, owner or column of a new task', () => {
    const create = { projectId: 'p-1', commandId: 'c-1', title: 'Title' };
    expect(taskMethodSchemas['tasks.create'].parse(create)).toEqual(create);
    for (const extra of [{ author: 'x' }, { generation: 2 }, { taken: 'w-01/s-01' }, { column: 'done' }, { number: 'b-009' }]) {
      expect(taskMethodSchemas['tasks.create'].safeParse({ ...create, ...extra }).success).toBe(false);
      expect(taskMethodSchemas['tasks.update'].safeParse({ ...change, patch: extra }).success).toBe(false);
    }
    expect(taskMethodSchemas['tasks.create'].safeParse({ ...create, dueDate: '31.12.2026' }).success).toBe(false);
  });

  it('creates a task with files and an agent in one request', () => {
    const agent = { role: 'parley:developer', provider: 'claude', model: null, workId: 'w-0001', workProjectPath: '/p', worktree: true };
    const create = { projectId: 'p-1', commandId: 'c-1', title: 'Title', attachments: [{ path: '/a.png', size: 0, mtimeMs: 1.5 }], agent };
    const ok = (extra: object) => taskMethodSchemas['tasks.create'].safeParse({ ...create, ...extra }).success;
    expect(taskMethodSchemas['tasks.create'].parse(create)).toEqual(create);
    for (const bad of [{ attachments: [] }, { attachments: Array(17).fill(create.attachments[0]) }, { attachments: ['/a.png'] }, { attachments: [{ path: '/a\0', size: 0, mtimeMs: 1 }] }, { attachments: [{ path: '/a', size: 0 }] }, { agent: { ...agent, model: undefined } }, { agent: { ...agent, target: {} } }]) expect(ok(bad)).toBe(false);
  });

  it('requires a command id and versions for changes', () => {
    const move = { ...change, toColumn: 'review', orderVersion: 0 };
    expect(taskMethodSchemas['tasks.move'].parse(move)).toEqual(move);
    for (const key of ['commandId', 'version', 'orderVersion'] as const) {
      const rest = Object.fromEntries(Object.entries(move).filter(([name]) => name !== key));
      expect(taskMethodSchemas['tasks.move'].safeParse(rest).success).toBe(false);
    }
    expect(taskMethodSchemas['tasks.update'].safeParse({ ...change, patch: {} }).success).toBe(false);
  });

  it('carries the assignment the window has shown', () => {
    const move = { ...change, toColumn: 'done', orderVersion: 0 };
    for (const run of [null, { id: 'run-1', owner: null }, { id: 'run-1', owner: 'w-01/s-01' }]) expect(taskMethodSchemas['tasks.move'].parse({ ...move, run })).toEqual({ ...move, run });
    for (const run of [{ id: 'run-1' }, { owner: 'w-01/s-01' }, { id: 'run-1', owner: null, generation: 2 }, 'run-1']) expect(taskMethodSchemas['tasks.move'].safeParse({ ...move, run }).success).toBe(false);
  });

  it('undoes a move by the key of its command', () => {
    const undo = { projectId: 'p-1', commandId: 'c-2', moveCommandId: 'c-1' };
    expect(taskMethodSchemas['tasks.undoMove'].parse(undo)).toEqual(undo);
    for (const bad of [{ ...undo, moveCommandId: 'c-2' }, { ...undo, moveCommandId: undefined }, { ...undo, version: 1 }]) expect(taskMethodSchemas['tasks.undoMove'].safeParse(bad).success).toBe(false);
  });

  it('changes or moves a set of tasks, but never both and never what needs a question', () => {
    const bulk = { projectId: 'p-1', commandId: 'c-1', tasks: [{ taskId: 't-1', version: 1 }, { taskId: 't-2', version: 3 }] };
    const move = { toColumn: 'in-progress', orderVersion: 0 };
    const ok = (extra: object) => taskMethodSchemas['tasks.bulk'].safeParse({ ...bulk, ...extra }).success;
    const start = [{ taskId: 't-1', version: 1, run: { id: 'r', owner: null }, requires: ['start-rule'] }];
    for (const good of [{ patch: { priority: 'high' } }, { patch: { dueDate: null } }, { move }, { move, tasks: start }]) expect(ok(good)).toBe(true);
    for (const bad of [{}, { move, patch: { priority: 'high' } }, { patch: {} }, { patch: { title: 'Same' } }, { patch: { priority: 'high' }, tasks: start }, { move, tasks: [] },
      { move, tasks: [bulk.tasks[0], bulk.tasks[0]] }, { move, tasks: Array.from({ length: 201 }, (_, index) => ({ taskId: `t-${index}`, version: 1 })) },
      { move, tasks: [{ taskId: 't-1', version: 1, requires: ['withdraw'] }] }, { move: { ...move, previousTaskId: 't-9', nextTaskId: 't-9' } }]) expect(ok(bad), JSON.stringify(bad).slice(0, 90)).toBe(false);
    const undo = { projectId: 'p-1', commandId: 'c-2', moveCommandId: 'c-1' };
    expect(taskMethodSchemas['tasks.undoBulk'].parse(undo)).toEqual(undo);
    expect(taskMethodSchemas['tasks.undoBulk'].safeParse({ ...undo, moveCommandId: 'c-2' }).success).toBe(false);
  });

  it('saves a view whole and takes a column limit only with the one the human saw', () => {
    const settings = { layout: 'board', rows: 'none', sort: 'manual', fields: { priority: true }, filters: { priorities: ['high'], labelIds: [], who: null, query: '' } };
    const create = { projectId: 'p-1', commandId: 'c-1', name: 'Urgent', settings };
    expect(taskMethodSchemas['tasks.view.create'].parse(create)).toEqual(create);
    for (const bad of [{ name: ' ' }, { name: 'a\nb' }, { settings: { ...settings, layout: 'wall' } }, { settings: { ...settings, extra: 1 } }, { settings: { ...settings, fields: { priority: 'yes' } } }]) {
      expect(taskMethodSchemas['tasks.view.create'].safeParse({ ...create, ...bad }).success, JSON.stringify(bad)).toBe(false);
    }
    const update = { projectId: 'p-1', commandId: 'c-1', viewId: 'v-1', version: 1 };
    expect(taskMethodSchemas['tasks.view.update'].safeParse(update).success).toBe(false);
    expect(taskMethodSchemas['tasks.view.update'].safeParse({ ...update, name: 'New' }).success).toBe(true);
    const limit = { projectId: 'p-1', commandId: 'c-1', column: 'review', limit: 3, previous: null };
    const ok = (extra: object) => taskMethodSchemas['tasks.column.limit'].safeParse({ ...limit, ...extra }).success;
    expect([ok({}), ok({ limit: null, previous: 3 }), ok({ limit: 0 }), ok({ limit: 1.5 }), ok({ previous: undefined }), ok({ column: 'inbox' })]).toEqual([true, true, false, false, false, false]);
  });

  it('takes a return note only together with its consequence', () => {
    const move = { ...change, toColumn: 'in-progress', orderVersion: 0 };
    const ok = (extra: object) => taskMethodSchemas['tasks.move'].safeParse({ ...move, ...extra }).success;
    expect(ok({ requires: ['stop-run', 'return-note'], note: 'Fix the test' })).toBe(true);
    for (const extra of [{ note: 'Alone' }, { requires: ['return-note'] }, { requires: ['confirm'], note: 'Extra' }, { requires: ['confirm', 'confirm'] }, { requires: ['other'] }]) expect(ok(extra)).toBe(false);
  });

  it('announces only the methods that have a handler and keeps every one of them away from the phone', () => {
    expect(Object.keys(METHODS).filter((name) => name.startsWith('tasks.') && !/^tasks\.(?:transition|flow)\./.test(name)).sort()).toEqual(Object.keys(taskMethodSchemas).sort());
    for (const name of [...Object.keys(taskMethodSchemas), 'tasks.changed']) expect(isRemoteForbidden(name)).toBe(true);
  });

  it('rejects a self neighbour, a duplicated neighbour and a transfer into the same project', () => {
    const move = { ...change, toColumn: 'review', orderVersion: 0 };
    expect(taskMethodSchemas['tasks.move'].safeParse({ ...move, previousTaskId: 't-2', nextTaskId: 't-3' }).success).toBe(true);
    expect(taskMethodSchemas['tasks.move'].safeParse({ ...move, previousTaskId: 't-1' }).success).toBe(false);
    expect(taskMethodSchemas['tasks.move'].safeParse({ ...move, nextTaskId: 't-1' }).success).toBe(false);
    expect(taskMethodSchemas['tasks.move'].safeParse({ ...move, previousTaskId: 't-2', nextTaskId: 't-2' }).success).toBe(false);
    expect(taskMethodSchemas['tasks.transfer'].safeParse({ ...change, toProjectId: 'p-1' }).success).toBe(false);
  });

  it('no remote stage opens the methods', () => {
    for (const name of Object.keys(taskMethodSchemas)) {
      for (const stage of Object.values(REMOTE_STAGES)) expect(stage.methods).not.toContain(name);
    }
  });
});
