import { chmod, lstat, mkdir, mkdtemp, readFile, realpath, rename, rm, symlink, writeFile } from 'node:fs/promises';
import path from 'node:path';
import {
  addSession, createTask, createWork, HUMAN, openTaskProject, readOpenRun, readStoredMap, readTaskByNumber,
  summarizePlanEffects, updateMap, workDb, workPaths, type WorkMap,
} from '@parley/core';
import type { SessionRef } from '@parley/protocol';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { addAutonomousRoom } from '../../../core/test/autonomous-map.js';
import type { RequestInfo } from '../context.js';
import { hostText } from '../host-text.js';
import { createPlanHandlers } from '../methods/rooms.js';
import { planCards } from './plan-effects.js';
import { archiveHumanRoom, createHumanRoom, deleteHumanRoom } from './rooms-service.js';

let root: string;
let projectPath: string;
let workId: string;
let planDir: string;
let previousHome: string | undefined;

/** Рабочая папка с планом снятого режима, каким его оставила 0.48: сессии, копии, сдачи и ветки движка. */
beforeEach(async () => {
  root = await realpath(await mkdtemp('/private/tmp/parley-retired-plans-'));
  projectPath = path.join(root, 'project');
  await mkdir(projectPath);
  await mkdir(path.join(root, 'home'));
  previousHome = process.env['PARLEY_HOME'];
  process.env['PARLEY_HOME'] = path.join(root, 'home');
  workId = (await createWork(projectPath, { title: 'Retired' })).work.id;
  planDir = path.join(workPaths(projectPath, workId).dir, 'autonomous', 'pl-01');
  await updateMap(projectPath, workId, (map) => addAutonomousRoom(map));
  for (const file of ['integration/a.txt', 'attempts/at-0001/clone/deep/a.txt', 'attempts/at-0001/artifacts/evidence.txt', '../../engine.git/HEAD']) {
    await mkdir(path.dirname(path.join(planDir, file)), { recursive: true });
    await writeFile(path.join(planDir, file), 'kept');
  }
});
afterEach(async () => {
  if (previousHome === undefined) delete process.env['PARLEY_HOME'];
  else process.env['PARLEY_HOME'] = previousHome;
  await rm(root, { recursive: true, force: true });
});

const stored = () => readStoredMap(projectPath, workId);
const plan = () => stored().plans![0]!;
const edit = (body: (map: WorkMap) => void) => updateMap(projectPath, workId, body);
const exists = (file: string) => lstat(file).then(() => true, () => false);
const markClosed = async (ref: SessionRef) => {
  await edit((map) => { map.sessions.find((session) => session.id === ref.sessionId)!.lifecycle = 'closed'; });
};
function handlers(close: (ref: SessionRef) => Promise<void> = markClosed) {
  const spy = vi.fn(close);
  const flush = async () => summarizePlanEffects(stored());
  const all = createPlanHandlers({ start() {}, stop() {}, flush }, { close: spy });
  return {
    close: spy,
    cancel: (rev = 1) => all['plans.cancel']({ projectPath, workId, planId: 'pl-01', rev }, {} as RequestInfo),
    setMode: () => all['rooms.setMode']({ projectPath, workId, roomId: 'r-01', mode: 'free', reason: 'Continue as Lightweight' }, {} as RequestInfo),
  };
}
const copiesLeft = async () => [await exists(path.join(planDir, 'integration')), await exists(path.join(planDir, 'attempts/at-0001/clone'))];

describe('закрытие плана снятого режима Autonomous', () => {
  it('новую комнату Autonomous хост не заводит', async () => {
    await expect(createHumanRoom({ projectPath, workId, title: 'Engine', members: ['s-01'], lead: 's-01', mode: 'autonomous' }))
      .rejects.toMatchObject({ code: 'bad_request', message: expect.stringContaining('was removed') });
    expect(stored().rooms).toHaveLength(1);
  });

  it('закрывает сессии движка, удаляет копии и отменяет план; сдачи и ветки остаются', async () => {
    const h = handlers();
    expect(await h.cancel()).toMatchObject({ messageId: null });
    // Ведущего (s-01) завёл человек, его не трогают.
    expect(h.close.mock.calls.map(([ref]) => ref.sessionId)).toEqual(['s-02', 's-03']);
    expect(await copiesLeft()).toEqual([false, false]);
    expect(plan()).toMatchObject({ status: 'cancelled', rev: 1 });
    expect(await readFile(path.join(planDir, 'attempts/at-0001/artifacts/evidence.txt'), 'utf8')).toBe('kept');
    expect(await readFile(path.join(planDir, '../../engine.git/HEAD'), 'utf8')).toBe('kept');
    const after = JSON.stringify(stored());
    await h.cancel();
    expect(JSON.stringify(stored())).toBe(after);
    expect(h.close).toHaveBeenCalledTimes(2);
  });

  it('обрыв на любом шаге оставляет план незакрытым, повтор доводит дело до конца', async () => {
    // Вторая сессия не закрылась: копии ещё целы.
    const stuck = handlers(async (ref) => {
      if (ref.sessionId === 's-03') throw new Error('stop failed');
      await markClosed(ref);
    });
    await expect(stuck.cancel()).rejects.toMatchObject({ code: 'internal' });
    expect([plan().status, ...(await copiesLeft())]).toEqual(['active', true, true]);

    // Копия не удалилась: первая уже удалена, план всё ещё незакрыт.
    const attempt = path.join(planDir, 'attempts/at-0001');
    await chmod(attempt, 0o555);
    const h = handlers();
    await expect(h.cancel()).rejects.toMatchObject({ code: 'internal' });
    await chmod(attempt, 0o755);
    expect(h.close.mock.calls.map(([ref]) => ref.sessionId)).toEqual(['s-03']);
    expect([plan().status, (await copiesLeft())[0]]).toEqual(['active', false]);

    await h.cancel();
    expect(h.close).toHaveBeenCalledTimes(1);
    expect([plan().status, ...(await copiesLeft())]).toEqual(['cancelled', false, false]);
  });

  it('сессия, найденная уже после чтения карты, не даёт записать план закрытым', async () => {
    let late = true;
    const h = handlers(async (ref) => {
      await markClosed(ref);
      if (!late) return;
      late = false;
      await edit((map) => {
        addSession(map, { provider: 'codex', label: 'pl-01/at-0002/worker/op-0009', task: 'Late', workspace: { kind: 'clone', path: '/tmp/c', branch: 'b', sha: 'a'.repeat(40) } });
      });
    });
    await expect(h.cancel()).rejects.toMatchObject({ code: 'bad_request' });
    expect(plan().status).toBe('active');
    await h.cancel();
    expect(h.close.mock.calls.map(([ref]) => ref.sessionId)).toEqual(['s-02', 's-03', 's-04']);
    expect(plan().status).toBe('cancelled');
  });

  it('по ссылке за пределы Workspace не удаляет ничего', async () => {
    const outside = path.join(root, 'outside');
    await mkdir(path.join(outside, 'clone'), { recursive: true });
    await writeFile(path.join(outside, 'clone/mine.txt'), 'mine');
    const attempt = path.join(planDir, 'attempts/at-0001');
    await rm(attempt, { recursive: true });
    await symlink(outside, attempt);
    const refusal = { code: 'internal', message: hostText('retiredPlanFolder', { folder: attempt }).english };
    await expect(handlers().cancel()).rejects.toMatchObject(refusal);
    expect(await readFile(path.join(outside, 'clone/mine.txt'), 'utf8')).toBe('mine');
    expect(plan().status).toBe('active');

    // Ссылкой стала сама копия: снимается ссылка, а то, на что она указывала, остаётся.
    await rm(attempt);
    await mkdir(attempt);
    await symlink(path.join(outside, 'clone'), path.join(attempt, 'clone'));
    await handlers().cancel();
    expect(await exists(path.join(attempt, 'clone'))).toBe(false);
    expect(await readFile(path.join(outside, 'clone/mine.txt'), 'utf8')).toBe('mine');
    expect(plan().status).toBe('cancelled');
  });

  // Каталог состояния, `works` или папку Workspace заменили ссылкой на чужое место с такой же раскладкой.
  it.each([
    ['.parley', () => path.resolve(planDir, '../../../..')],
    ['works', () => path.resolve(planDir, '../../..')],
    ['works/<id>', () => path.resolve(planDir, '../..')],
    ['attempts/<id>', () => path.join(planDir, 'attempts/at-0001')],
  ])('ссылка на месте %s — отказ до первого шага: сессии и все копии целы, план незакрыт', async (_name, folder) => {
    const link = folder();
    const outside = path.join(root, 'outside');
    await rename(link, outside);
    await symlink(outside, link);
    const mine = path.join(planDir, 'attempts/at-0001/clone/mine.txt');
    await writeFile(mine, 'mine');
    const h = handlers();
    await expect(h.cancel()).rejects.toMatchObject({ code: 'internal', message: hostText('retiredPlanFolder', { folder: link }).english });
    expect(h.close).not.toHaveBeenCalled();
    expect(await readFile(mine, 'utf8')).toBe('mine');
    expect(await copiesLeft()).toEqual([true, true]);
    expect(plan().status).toBe('active');

    // Папку вернули на место — то же нажатие закрывает план.
    await rm(link);
    await rename(outside, link);
    await h.cancel();
    expect([plan().status, ...(await copiesLeft())]).toEqual(['cancelled', false, false]);
  });

  it('ссылка появилась, пока закрывались сессии, — копии не удаляются', async () => {
    const works = path.resolve(planDir, '../../..');
    const outside = path.join(root, 'outside');
    const h = handlers(async (ref) => {
      await markClosed(ref);
      if (ref.sessionId !== 's-03') return;
      await rename(works, outside);
      await symlink(outside, works);
    });
    await expect(h.cancel()).rejects.toMatchObject({ code: 'internal', message: hostText('retiredPlanFolder', { folder: works }).english });
    expect(await copiesLeft()).toEqual([true, true]);
    expect(plan().status).toBe('active');
  });

  it('устаревшая ревизия и уже принятый план — conflict, без единого действия', async () => {
    const h = handlers();
    await expect(h.cancel(0)).rejects.toMatchObject({ code: 'conflict' });
    await edit((map) => { map.plans![0]!.status = 'completed'; });
    await expect(h.cancel()).rejects.toMatchObject({ code: 'conflict' });
    expect(h.close).not.toHaveBeenCalled();
    expect(await copiesLeft()).toEqual([true, true]);
  });

  it('работает в архивном Workspace и когда копий на диске уже нет', async () => {
    await edit((map) => { map.work.status = 'archived'; });
    await rm(planDir, { recursive: true });
    await handlers().cancel();
    expect(plan().status).toBe('cancelled');
  });

  it('освобождает карточки, которые держал план: они остаются на доске', async () => {
    const db = workDb();
    const { id: projectId } = await openTaskProject(db, projectPath);
    db.prepare("UPDATE task_projects SET mode = 'db', generation = 1 WHERE id = ?").run(projectId);
    const { task } = await createTask(db, { projectId, commandId: 'c-1', actor: HUMAN, generation: 1 }, { title: 'Card' });
    const reserve = await planCards(projectPath, workId);
    await edit((map) => {
      map.plans![0]!.backlog = [task.number];
      reserve(map, 'pl-01');
    });
    expect(readOpenRun(db, task.id)).toMatchObject({ kind: 'plan' });
    await handlers().cancel();
    expect(readOpenRun(db, task.id)).toBeNull();
    expect(readTaskByNumber(db, projectId, task.number)).toMatchObject({ closed: null, title: 'Card' });
  });

  it('незакрытый план держит комнату; после закрытия человек продолжает её как Lightweight', async () => {
    const refusal = { code: 'bad_request', message: hostText('closeRetiredPlanFirst').english };
    const h = handlers();
    await expect(h.setMode()).rejects.toMatchObject(refusal);
    await expect(archiveHumanRoom({ projectPath, workId, roomId: 'r-01', stopSessions: false }, { live: () => [], stop: async () => {} } as never)).rejects.toMatchObject(refusal);
    await expect(deleteHumanRoom({ projectPath, workId, roomId: 'r-01' })).rejects.toMatchObject(refusal);
    await h.cancel();
    await edit((map) => { for (const session of map.sessions) session.lifecycle = 'closed'; });
    expect((await h.setMode()).messageId).toMatch(/^m-/);
    expect(stored().rooms[0]).toMatchObject({ mode: 'free', proposal: null });
  });
});
