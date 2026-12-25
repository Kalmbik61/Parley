import { randomUUID } from 'node:crypto';
import { mkdtemp, mkdir, realpath, rm, writeFile } from 'node:fs/promises';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  addBacklogItem, addSession, boardMove, createTask, createWork, openTaskProject, readBacklog, readBoardItems, readOpenRun, readTaskList, releaseTask, transitionSession, updateMap, workDb,
} from '@parley/core';
import { returnTakenCard, takeCard } from './take-card.js';

const run = promisify(execFile);
let root: string;
let previous: string | undefined;

beforeEach(async () => {
  root = await realpath(await mkdtemp(path.join(tmpdir(), 'parley-take-card-')));
  previous = process.env['PARLEY_HOME']; process.env['PARLEY_HOME'] = path.join(root, 'home');
});
afterEach(async () => {
  if (previous === undefined) delete process.env['PARLEY_HOME']; else process.env['PARLEY_HOME'] = previous;
  await rm(root, { recursive: true, force: true });
});

async function workWithSession(project: string, lifecycle: 'pending' | 'active' | 'closed'): Promise<string> {
  const work = await createWork(project, { title: 'Work' });
  await updateMap(project, work.work.id, map => {
    const session = addSession(map, { provider: 'claude', label: 'Worker', task: '' });
    if (lifecycle === 'active') transitionSession(map, session.id, 'active');
    if (lifecycle === 'closed') map.sessions[0]!.lifecycle = 'closed';
  });
  return work.work.id;
}
async function card(project: string, title = 'Card'): Promise<string> {
  await addBacklogItem(project, { title });
  return (await readBacklog(project)).items.at(-1)!.id!;
}

describe('takeCard', () => {
  it('accepts a pending session and takes the current version when none is given', async () => {
    const workId = await workWithSession(root, 'pending');
    const id = await card(root);
    await takeCard({ projectPath: root, id, target: { projectPath: root, workId, sessionId: 's-01' } });
    expect((await readBacklog(root)).items[0]!.taken).toBe(`${workId}/s-01`);
  });
  it('refuses a closed session with not_found', async () => {
    const workId = await workWithSession(root, 'closed');
    const id = await card(root);
    await expect(takeCard({ projectPath: root, id, target: { projectPath: root, workId, sessionId: 's-01' } })).rejects.toMatchObject({ code: 'not_found' });
    expect((await readBacklog(root)).items[0]!.taken).toBeUndefined();
  });
  it('refuses a card taken by another target and repeats quietly for the same one', async () => {
    const workId = await workWithSession(root, 'active');
    await updateMap(root, workId, map => { addSession(map, { provider: 'claude', label: 'Other', task: '' }); });
    const id = await card(root);
    const first = { projectPath: root, workId, sessionId: 's-01' };
    await takeCard({ projectPath: root, id, target: first });
    await expect(takeCard({ projectPath: root, id, target: { ...first, sessionId: 's-02' } })).rejects.toMatchObject({ code: 'backlog-conflict' });
    await expect(takeCard({ projectPath: root, id, target: first })).resolves.toEqual([]);
  });
  it('accepts a target under a worktree path of the same project copy', async () => {
    const main = path.join(root, 'main'), tree = path.join(root, 'tree'); await mkdir(main);
    await run('git', ['init', '-b', 'main', main]); await run('git', ['-C', main, 'config', 'user.name', 'Fixture']); await run('git', ['-C', main, 'config', 'user.email', 'fixture@example.invalid']);
    await writeFile(path.join(main, 'README.md'), 'Fixture'); await run('git', ['-C', main, 'add', 'README.md']); await run('git', ['-C', main, 'commit', '-m', 'fixture']);
    await run('git', ['-C', main, 'worktree', 'add', '-b', 'tree', tree]);
    const workId = await workWithSession(tree, 'active');
    const id = await card(main);
    await takeCard({ projectPath: main, id, target: { projectPath: tree, workId, sessionId: 's-01' } });
    expect((await readBacklog(main)).items[0]!.taken).toBe(`${workId}/s-01`);
  });
});

describe('returnTakenCard', () => {
  it('returns a card taken by this run to Backlog', async () => {
    const workId = await workWithSession(root, 'active');
    const id = await card(root);
    await takeCard({ projectPath: root, id, target: { projectPath: root, workId, sessionId: 's-01' } });
    await expect(returnTakenCard({ projectPath: root, id, taken: `${workId}/s-01` })).resolves.toBe(true);
    const item = (await readBoardItems(root)).items.find(row => row.id === id)!;
    expect(item.taken).toBeUndefined();
    expect(item.state).toBe('backlog');
  });
  it('leaves a card taken by another target, a done card and a missing card alone', async () => {
    const workId = await workWithSession(root, 'active');
    await updateMap(root, workId, map => { addSession(map, { provider: 'claude', label: 'Other', task: '' }); });
    const id = await card(root);
    await takeCard({ projectPath: root, id, target: { projectPath: root, workId, sessionId: 's-02' } });
    await expect(returnTakenCard({ projectPath: root, id, taken: `${workId}/s-01` })).resolves.toBe(true);
    expect((await readBacklog(root)).items[0]!.taken).toBe(`${workId}/s-02`);

    await boardMove(root, id, 'done');
    await expect(returnTakenCard({ projectPath: root, id, taken: `${workId}/s-02` })).resolves.toBe(true);
    expect((await readBacklog(root)).items[0]!.checked).toBe(true);

    await expect(returnTakenCard({ projectPath: root, id: 'b-999', taken: `${workId}/s-02` })).resolves.toBe(true);
  });
});

describe('карточка проекта, переведённого в базу', () => {
  async function stored(project = root): Promise<{ id: string; taskId: string }> {
    const { id: projectId } = await openTaskProject(workDb(), project);
    workDb().prepare("UPDATE task_projects SET mode = 'db', generation = 1 WHERE id = ?").run(projectId);
    const { task } = await createTask(workDb(), { projectId, commandId: `create-${projectId}`, actor: 'human', generation: 1 }, { title: 'Card' });
    return { id: task.number, taskId: task.id };
  }
  const column = async (project = root) => readTaskList(workDb(), (await openTaskProject(workDb(), project)).id).tasks[0]!.column;

  it('два взятия: одно назначение, повтор своего тих, файл бэклога не появляется', async () => {
    const workId = await workWithSession(root, 'active');
    await updateMap(root, workId, map => { addSession(map, { provider: 'claude', label: 'Other', task: '' }); });
    const { id, taskId } = await stored();
    const take = (sessionId: string) => takeCard({ projectPath: root, id, target: { projectPath: root, workId, sessionId }, commandId: randomUUID() });
    const results = await Promise.allSettled([take('s-01'), take('s-02')]);
    expect(results.map(result => result.status).sort()).toEqual(['fulfilled', 'rejected']);
    const run = readOpenRun(workDb(), taskId)!;
    expect(results.find(result => result.status === 'rejected')).toMatchObject({ reason: { code: 'conflict', data: { code: 'backlog-conflict', owner: run.owner } } });
    await expect(take(run.owner!.split('/')[1]!)).resolves.toEqual([]);
    expect(readOpenRun(workDb(), taskId)).toEqual(run);
    expect(run.initiator).toBe('system');
    expect(await column()).toBe('in-progress');
    expect((await readBacklog(root)).items).toEqual([]);
  });

  it('повтор того же взятия после возврата карточку не занимает, новое намерение — занимает; закрытая сессия и взятие без ключа — отказ', async () => {
    const workId = await workWithSession(root, 'active');
    const { id, taskId } = await stored();
    const input = { projectPath: root, id, target: { projectPath: root, workId, sessionId: 's-01' } };
    await expect(takeCard(input)).rejects.toMatchObject({ code: 'bad_request' });
    await takeCard({ ...input, commandId: 'first' });
    const run = readOpenRun(workDb(), taskId)!;
    const command = { projectId: (await openTaskProject(workDb(), root)).id, commandId: 'return', actor: 'human', generation: 1 };
    await releaseTask(workDb(), command, run);
    await takeCard({ ...input, commandId: 'first' });
    expect(readOpenRun(workDb(), taskId)).toBeNull();
    expect(await column()).toBe('backlog');

    await takeCard({ ...input, commandId: 'second' });
    expect(readOpenRun(workDb(), taskId)).toMatchObject({ owner: run.owner, generation: 2 });
    await updateMap(root, workId, map => { map.sessions[0]!.lifecycle = 'closed'; });
    await expect(takeCard({ ...input, commandId: 'third' })).rejects.toMatchObject({ code: 'not_found' });
  });

  it('возврат по одному владельцу — отказ: назначение на месте', async () => {
    const workId = await workWithSession(root, 'active');
    const { id, taskId } = await stored();
    await takeCard({ projectPath: root, id, target: { projectPath: root, workId, sessionId: 's-01' }, commandId: 'take' });
    const run = readOpenRun(workDb(), taskId);
    await expect(returnTakenCard({ projectPath: root, id, taken: `${workId}/s-01` })).rejects.toMatchObject({ code: 'backlog-conflict' });
    expect(readOpenRun(workDb(), taskId)).toEqual(run);
  });

  it('работа другого проекта и место из снимка файла — отказ; связанная копия берёт и запоминается как место работы', async () => {
    const main = path.join(root, 'main'), tree = path.join(root, 'tree'), other = path.join(root, 'other'); await mkdir(main); await mkdir(other);
    await run('git', ['init', '-b', 'main', main]);
    await run('git', ['-C', main, '-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', 'commit', '--allow-empty', '-m', 'fixture']);
    await run('git', ['-C', main, 'worktree', 'add', '-b', 'tree', tree]);
    const { id, taskId } = await stored(main);
    const foreign = await workWithSession(other, 'active');
    await expect(takeCard({ projectPath: main, id, target: { projectPath: other, workId: foreign, sessionId: 's-01' } })).rejects.toMatchObject({ code: 'bad_request' });
    const workId = await workWithSession(tree, 'active');
    const target = { projectPath: tree, workId, sessionId: 's-01' };
    await expect(takeCard({ projectPath: main, index: 0, version: 'v', target })).rejects.toMatchObject({ code: 'backlog-conflict' });
    await expect(takeCard({ projectPath: main, id, version: 'v', target })).rejects.toMatchObject({ code: 'backlog-conflict' });
    await expect(takeCard({ projectPath: main, id: 'b-999', target, commandId: 'take' })).rejects.toMatchObject({ code: 'not_found' });
    expect(readOpenRun(workDb(), taskId)).toBeNull();
    await takeCard({ projectPath: main, id, target, actor: 'human', commandId: 'take' });
    expect(readOpenRun(workDb(), taskId)).toMatchObject({ owner: `${workId}/s-01`, workProjectPath: tree, initiator: 'human' });
  });
});
