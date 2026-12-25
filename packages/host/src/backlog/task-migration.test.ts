/** Барьер перевода бэклога на синтетических проектах во временной папке: настоящие доска, замки, карты и диспетчер. */
import fs from 'node:fs';
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  addBacklogItem, addRoom, addSession, archiveRoom, boardTake, boardTransfer, closeWorkDb, createWork, flushPlanEffects, openTaskProject, readBacklog, readBoardItems, readMap, reservePlanEffects, resolveProposal, setProposal, sharedProjectPaths, submitPlanItem, transitionSession, updateMap,
  withSharedProjectLock, workDb,
} from '@parley/core';
import type { WorkMap } from '@parley/core';
import { METHODS } from '@parley/protocol';
import type { SessionRef } from '@parley/protocol';
import { createDispatchStore, type NewDispatch } from '../board/dispatch-store.js';
import type { AnyHandler } from '../context.js';
import type { PtyManager } from '../pty/pty-manager.js';
import { aliveDispatches, changesCards, createTaskGate, gatedDispatchStore, gatedMethods, gatedPty, type TaskGateDeps } from './task-migration.js';

let root: string;
let project: string;
let other: string;
beforeEach(async () => {
  root = await realpath(await mkdtemp(path.join(tmpdir(), 'parley-task-gate-')));
  vi.stubEnv('PARLEY_HOME', path.join(root, 'home'));
  [project, other] = [path.join(root, 'a-project'), path.join(root, 'b-project')];
  for (const dir of [project, other]) {
    await mkdir(dir);
    expect((await sharedProjectPaths(dir)).context.projectPath).toBe(dir);
  }
});
afterEach(async () => { closeWorkDb(); vi.unstubAllEnvs(); await rm(root, { recursive: true, force: true }); });

const moving = { code: 'conflict', data: { code: 'task-project-moving' } };
function gateOf(deps: Partial<TaskGateDeps> = {}) {
  return createTaskGate({ holdsHostLock: async () => true, liveSessions: () => [], starting: () => false, dispatches: () => aliveDispatches(createDispatchStore(workDb())), waitMs: 5000, ...deps });
}
function latch() {
  let release!: () => void;
  const released = new Promise<void>((resolve) => { release = resolve; });
  return { released, release };
}
/** Останавливает замену файла с этим именем: операция встаёт точно между двумя своими записями. */
function pauseWrite(name: string) {
  const [reached, held] = [latch(), latch()];
  const rename = fs.promises.rename;
  fs.promises.rename = async (from, to) => {
    if (path.basename(String(to)) === name) { reached.release(); await held.released; }
    return rename(from, to);
  };
  syncBuiltinESMExports();
  return { reached: reached.released, release: held.release, restore: () => { held.release(); fs.promises.rename = rename; syncBuiltinESMExports(); } };
}
const soon = () => new Promise((resolve) => setTimeout(resolve, 40));
async function work(at = project, change: (map: WorkMap) => void = () => {}): Promise<string> {
  const { work: created } = await createWork(at, { title: 'Work' });
  await updateMap(at, created.id, (map) => { addSession(map, { provider: 'claude', label: 'Agent', task: '' }); change(map); });
  return created.id;
}
const row = (over: Partial<NewDispatch> = {}): NewDispatch => ({
  cardProjectPath: project, workProjectPath: project, cardId: 'b-001', workId: 'w-0001', trigger: 'delegate', target: { kind: 'role', role: 'builtin:executor' },
  provider: 'claude', model: null, worktree: false, prompt: '', state: 'waiting', reason: null, detail: '', startAt: '2026-12-25T10:00:00.000Z', attempts: 0, retries: 0,
  label: null, runRef: null, returnTo: null, returnTries: 0, seenResult: null, seenSummaryHash: null, lastSeenAt: null, ackAt: null, doneAt: null, ...over,
} as NewDispatch);

describe('начатые операции', () => {
  it('перенос между проектами, вставший после вставки в цель, доводится до конца: карточка остаётся одна', async () => {
    await addBacklogItem(project, { title: 'Moving' });
    const gate = gateOf();
    const held = latch();
    // Замок источника держит перенос ровно между вставкой в цель и удалением.
    const source = withSharedProjectLock(await sharedProjectPaths(project), () => held.released);
    await soon();
    const transfer = gate.run([project, other], () => boardTransfer(project, 'b-001', other));
    await vi.waitFor(async () => expect((await readBacklog(other)).items).toHaveLength(1));
    let entered = false;
    const admitted = gate.barrier([other], async () => { entered = true; return (await readBacklog(project)).items.length; });
    await soon();
    expect(entered).toBe(false);
    await expect(gate.run([other], async () => 'late')).rejects.toMatchObject(moving);
    held.release();
    await source;
    await transfer;
    expect(await admitted).toEqual({ state: 'done', result: 0 });
    expect((await readBacklog(other)).items).toMatchObject([{ title: 'Moving' }]);
    // Барьер снят: проект снова принимает операции.
    expect(await gate.run([other], async () => 'open')).toBe('open');
  });

  it('взятие, вставшее между строкой файла и метаданными, доводится до конца', async () => {
    const workId = await work();
    await addBacklogItem(project, { title: 'Card' });
    const gate = gateOf();
    const pause = pauseWrite('board.json');
    try {
      const operation = gate.run([project], () => boardTake(project, 'b-001', `${workId}/s-01`));
      await pause.reached;
      expect((await readBacklog(project)).items[0]!.taken).toBe(`${workId}/s-01`);
      let entered = false;
      const admitted = gate.barrier([project], async () => { entered = true; return (await readBoardItems(project)).items[0]; });
      await soon();
      expect(entered).toBe(false);
      pause.release();
      await operation;
      expect(await admitted).toMatchObject({ state: 'done', result: { taken: `${workId}/s-01`, sent: expect.any(String) } });
    } finally { pause.restore(); }
  });

  it('вложенный шаг начатой операции барьер не останавливает', async () => {
    const gate = gateOf();
    const held = latch();
    const operation = gate.run([project], async () => { await held.released; gate.assertOpen(project); return gate.run([project], async () => 'finished'); });
    const admitted = gate.barrier([project], async () => 'entered');
    await soon();
    expect(() => { gate.assertOpen(project); }).toThrow();
    held.release();
    expect(await operation).toBe('finished');
    expect(await admitted).toMatchObject({ state: 'done' });
  });

  it('право операции не переживает её конец', async () => {
    const gate = gateOf();
    const held = latch();
    let late: Promise<unknown> = Promise.resolve();
    await gate.run([project], async () => { late = held.released.then(() => gate.run([project], async () => 'leaked')); });
    const inside = latch();
    const admitted = gate.barrier([project], async () => { held.release(); await expect(late).rejects.toMatchObject(moving); inside.release(); });
    await inside.released;
    expect(await admitted).toMatchObject({ state: 'done' });
  });

  it('не закончились в срок — отказ с причиной, прежний режим возвращается; чужой проект не ждёт и не стоит', async () => {
    const gate = gateOf({ waitMs: 60 });
    const held = latch();
    const slow = gate.run([project], () => held.released);
    expect(await gate.barrier([project], async () => 'no')).toEqual({ state: 'blocked', blockers: [{ code: 'operations-active', projectPath: project }] });
    expect(await gate.run([project], async () => 'open')).toBe('open');
    expect(await gate.barrier([other], () => gate.run([project], async () => 'foreign'))).toEqual({ state: 'done', result: 'foreign' });
    held.release();
    await slow;
  });

  it('ошибка тела снимает барьер', async () => {
    const gate = gateOf();
    await expect(gate.barrier([project], async () => { throw new Error('boom'); })).rejects.toThrow('boom');
    expect(await gate.run([project], async () => 'open')).toBe('open');
  });
});

describe('помехи', () => {
  const blocked = async (gate = gateOf(), at = project) => {
    const body = vi.fn(async () => 'admitted');
    const result = await gate.admit([at], body);
    if (result.state === 'done') return [];
    expect(body).not.toHaveBeenCalled();
    // Отказ не оставляет проект закрытым.
    expect(await gate.run([at], async () => 'open')).toBe('open');
    return result.blockers;
  };
  /** Завершённый план с карточкой b-004: намерение появляется так же, как у настоящей комнаты. */
  const plan = (at: string, workId: string, status: 'pending' | 'written' | 'conflict' | 'withdrawn' | null) => updateMap(at, workId, (map, letters) => {
    const now = new Date().toISOString();
    addSession(map, { provider: 'claude', label: 'Second', task: '' });
    addRoom(map, { title: 'Plan', creator: 'human', members: ['s-01', 's-02'], lead: 's-01', mode: 'checklist' }, now);
    const draft = { mode: 'checklist' as const, goal: 'Done', backlog: ['b-004'], items: [{ id: 1, title: 'Item', owner: 's-02', scope: 'src' }] };
    const made = setProposal(map, 'r-01', 's-01', 'Decision', now, { plan: draft });
    resolveProposal(map, letters, 'r-01', made.proposalId, 'accept', { rev: made.rev, planId: map.rooms[0]!.proposal!.plan!.id, planRev: 0 }, now);
    if (status === null) return;
    submitPlanItem(map, letters, 'pl-01', 0, 1, 's-02', { text: 'Measured', artifacts: [] }, now);
    reservePlanEffects(map, letters, 20, now);
    map.planBacklogIntents![0]!.status = status;
  });

  it.each(['written', 'withdrawn'] as const)('спящая и закрытая сессии, конченое намерение (%s) и завершённый запуск не мешают', async (settled) => {
    const workId = await work(project, (map) => { transitionSession(map, 's-01', 'active'); transitionSession(map, 's-01', 'sleeping'); });
    await plan(project, workId, settled);
    await updateMap(project, workId, (map) => { map.sessions[1]!.lifecycle = 'closed'; });
    createDispatchStore(workDb()).insert(row({ state: 'done' }));
    expect(await blocked()).toEqual([]);
  });

  it('сессия: живая по карте, живая только у хоста, запускается, ждёт места', async () => {
    const workId = await work(project, (map) => { transitionSession(map, 's-01', 'active'); });
    const at = { projectPath: project, workId, sessionId: 's-01' };
    expect(await blocked()).toEqual([{ code: 'session-live', ...at }]);
    await updateMap(project, workId, (map) => { transitionSession(map, 's-01', 'sleeping'); });
    expect(await blocked(gateOf({ liveSessions: () => [at as SessionRef] }))).toEqual([{ code: 'session-live', ...at }]);
    expect(await blocked(gateOf({ starting: (ref) => ref.sessionId === 's-01' }))).toEqual([{ code: 'session-live', ...at }]);
    await updateMap(project, workId, (map) => { map.sessions[0]!.queued = { at: '2026-12-25T10:00:00.000Z' } as never; });
    expect(await blocked()).toEqual([{ code: 'launch-queued', ...at }]);
    // Чужому проекту это не мешает.
    expect(await blocked(gateOf(), other)).toEqual([]);
  });

  it.each(['waiting', 'starting', 'running', 'needs-you', 'returning', 'capturing'] as const)('запись диспетчера %s: и по карточке, и по месту исполнения', async (state) => {
    const store = createDispatchStore(workDb());
    store.insert(row({ state, cardId: 'b-007', workProjectPath: other }));
    for (const at of [project, other]) expect(await blocked(gateOf(), at)).toEqual([{ code: 'dispatch-active', projectPath: at, number: 'b-007' }]);
  });

  it.each(['pending', 'conflict'] as const)('намерение плана в состоянии %s называет план и карточку', async (status) => {
    const workId = await work();
    await plan(project, workId, status);
    expect(await blocked()).toEqual([{ code: 'plan-intent', projectPath: project, workId, number: 'b-004', planId: 'pl-01' }]);
  });

  it('идущий план называет свои карточки, отменённый не мешает', async () => {
    const workId = await work();
    await plan(project, workId, null);
    expect(await blocked()).toEqual([{ code: 'plan-active', projectPath: project, workId, number: 'b-004', planId: 'pl-01' }]);
    await updateMap(project, workId, (map, letters) => { archiveRoom(map, letters, 'r-01'); });
    expect(await blocked()).toEqual([]);
  });

  it('без замка хоста перевод не начинается: чужих запусков этот процесс не видит', async () => {
    const body = vi.fn();
    await expect(gateOf({ holdsHostLock: async () => false }).admit([project], body)).rejects.toMatchObject({ data: { code: 'host-lock-lost' } });
    expect(body).not.toHaveBeenCalled();
  });

  it('эффект плана, вставший после намерения, не даёт перевести проект; записанный — даёт', async () => {
    await addBacklogItem(project, { title: 'Card' });
    const source = path.join(project, '.parley', 'backlog.md');
    await writeFile(source, (await readFile(source, 'utf8')).replace('b-001', 'b-004'));
    const workId = await work();
    await plan(project, workId, 'pending');
    const gate = gateOf();
    const pause = pauseWrite('backlog.md');
    try {
      const effect = gate.run([project], () => flushPlanEffects(project, workId));
      await pause.reached;
      expect((await readMap(project, workId)).planBacklogIntents![0]!.expectedVersion).toBeDefined();
      expect(await blocked(gate)).toMatchObject([{ code: 'plan-intent', number: 'b-004' }]);
      pause.release();
      await effect;
    } finally { pause.restore(); }
    expect((await readBacklog(project)).items[0]!.checked).toBe(true);
    expect(await blocked(gate)).toEqual([]);
  });

  it('непрочитанная карта — помеха, а не пропуск', async () => {
    const workId = await work();
    const touched = workDb().prepare("UPDATE entries SET json = '{' WHERE work_id = ?").run(workId);
    expect(Number(touched.changes)).toBeGreaterThan(0);
    // Карта в кэше процесса иначе осталась бы прежней.
    workDb().prepare('UPDATE works SET version = version + 1 WHERE id = ?').run(workId);
    expect(await blocked()).toEqual([{ code: 'map-unreadable', projectPath: project, workId }]);
  });

  it('удалённая папка чужой работы не мешает, пока в её карте нечему мешать', async () => {
    await work(other);
    await rm(other, { recursive: true });
    expect(await blocked()).toEqual([]);
  });

  it('помеха, появившаяся за ожиданием замка, видна второй проверке', async () => {
    const workId = await work();
    const gate = gateOf();
    const held = latch();
    const lock = withSharedProjectLock(await sharedProjectPaths(project), () => held.released);
    await soon();
    const admitted = gate.admit([project], async () => 'admitted');
    await soon();
    try { await plan(project, workId, 'pending'); } finally { held.release(); }
    await lock;
    expect(await admitted).toMatchObject({ state: 'blocked', blockers: [{ code: 'plan-intent' }] });
  });

  it('занятый замок называется помехой; встречные допуски двух проектов не ждут друг друга вечно', async () => {
    const held = latch();
    const lock = withSharedProjectLock(await sharedProjectPaths(project), () => held.released);
    await soon();
    expect(await gateOf({ lockTimeoutMs: 50 }).admit([project], async () => 'no')).toEqual({ state: 'blocked', blockers: [{ code: 'lock-busy', projectPath: project }] });
    held.release();
    await lock;
    const gates = [gateOf(), gateOf()];
    expect(await Promise.all([gates[0]!.admit([project, other], async () => 1), gates[1]!.admit([other, project], async () => 2)]))
      .toEqual([{ state: 'done', result: 1 }, { state: 'done', result: 2 }]);
  });
});

describe('незаконченная обратная выгрузка', () => {
  async function exporting(state: string) {
    const { id } = await openTaskProject(workDb(), project);
    workDb().prepare("UPDATE task_projects SET mode = 'db', generation = 1 WHERE id = ?").run(id);
    workDb().prepare('DELETE FROM task_transfers').run();
    workDb().prepare(`INSERT INTO task_transfers (id, project_id, kind, state, generation, digest, data_json, created_at)
      VALUES ('x-1', ?, 'export', ?, 1, '', '{}', '2026-12-25T10:00:00.000Z')`).run(id, state);
  }
  const set = (state: string) => workDb().prepare('UPDATE task_transfers SET state = ?').run(state);

  it.each(['done', 'cancelled'])('барьер переживает обрыв и новый хост, снимается только после %s', async (end) => {
    await work();
    await exporting('staged');
    const gate = gateOf();
    // Обрыв после возврата маркера: файлы уже открыты старому процессу, проект ещё в базе.
    await expect(gate.barrier([project], async () => { set('running'); throw new Error('killed'); })).rejects.toThrow('killed');
    const restarted = gateOf();
    await restarted.holdRunning();
    const starts = vi.fn();
    for (const held of [gate, restarted]) {
      await expect(held.run([project], async () => 'late')).rejects.toMatchObject(moving);
      expect(() => gatedPty({ start: starts } as unknown as PtyManager, held).start({ projectPath: project, workId: 'w-1', sessionId: 's-1' }, {} as never)).toThrow();
      expect(await held.admit([project], async () => 'import')).toEqual({ state: 'blocked', blockers: [{ code: 'transfer-running', projectPath: project }] });
      expect(await held.run([other], async () => 'foreign')).toBe('foreign');
    }
    expect(starts).not.toHaveBeenCalled();
    // Закончить выгрузку барьер даёт; осталась незаконченной — стоит дальше.
    expect(await restarted.barrier([project], async () => 'retry')).toEqual({ state: 'done', result: 'retry' });
    await expect(restarted.run([project], async () => 'late')).rejects.toMatchObject(moving);
    await restarted.barrier([project], async () => { set(end); });
    expect(await restarted.run([project], async () => 'open')).toBe('open');
  });
});

describe('последние рубежи и методы окна', () => {
  it('за барьером не стартует процесс и не появляется запись диспетчера; уже начатая операция заканчивается', async () => {
    const gate = gateOf();
    const start = vi.fn(() => 'handle');
    const pty = gatedPty({ start } as unknown as PtyManager, gate);
    const store = gatedDispatchStore(createDispatchStore(workDb()), gate);
    const cancelled = store.insert(row({ state: 'cancelled' }));
    const ref = { projectPath: project, workId: 'w-1', sessionId: 's-1' };
    await gate.barrier([project], async () => {
      expect(() => pty.start(ref, {} as never)).toThrow();
      expect(() => store.insert(row())).toThrow();
      expect(() => store.insert(row({ cardProjectPath: other }))).toThrow();
      await expect(store.enqueue(row())).rejects.toMatchObject(moving);
      await expect(store.requeue(cancelled, { state: 'waiting' })).rejects.toMatchObject(moving);
    });
    expect(start).not.toHaveBeenCalled();
    expect(store.listByState(['waiting'])).toEqual([]);
    expect(pty.start(ref, {} as never)).toBe('handle');
    expect((await store.requeue(cancelled, { state: 'waiting' }))?.state).toBe('waiting');
  });

  it('каждый пишущий метод карточек проходит через барьер всеми своими проектами, чтение — мимо', async () => {
    const { id } = await openTaskProject(workDb(), project);
    const { id: otherId } = await openTaskProject(workDb(), other);
    const names = Object.keys(METHODS).filter((name) => /^(backlog|tasks|board\.dispatch)\./.test(name) || name.startsWith('agents.run'));
    const handler = vi.fn(async () => 'ran');
    const run = vi.fn(async (_paths: readonly string[], body: () => Promise<unknown>) => body());
    const methods = gatedMethods(Object.fromEntries(names.map((name) => [name, handler as unknown as AnyHandler])), { run: run as never },
      { dispatch: () => ({ cardProjectPath: project, workProjectPath: other }), schedule: () => ({ projectPath: other }) });
    const seen = async (name: string, params: object) => { run.mockClear(); await (methods[name] as (params: object) => Promise<unknown>)(params); return run.mock.calls[0]?.[0]; };
    const reads = ['backlog.get', 'backlog.inbox', 'backlog.subscribe', 'backlog.unsubscribe', 'board.dispatch.list', 'board.dispatch.resultDiff',
      'tasks.cycle.preview', 'tasks.cycle.report', 'tasks.overview', 'tasks.details', 'tasks.flow.get', 'tasks.flow.check', 'tasks.flow.copy', 'tasks.get', 'tasks.history', 'tasks.labels', 'tasks.list', 'tasks.subscribe', 'tasks.unsubscribe', 'tasks.views', 'tasks.goals', 'tasks.cycles', 'tasks.needs', 'tasks.updates', 'tasks.transition.get', 'tasks.transition.check', 'tasks.transition.run', 'agents.run', 'agents.runSteps', 'agents.runs'];
    expect(names.filter((name) => !changesCards(name)).sort()).toEqual(reads.sort());
    for (const name of names) expect((await seen(name, { projectPath: project })) !== undefined, name).toBe(!reads.includes(name));
    expect(await seen('backlog.transfer', { projectPath: project, toProjectPath: other })).toEqual([project, other]);
    expect(await seen('backlog.take', { projectPath: project, target: { projectPath: other } })).toEqual([project, other]);
    expect(await seen('tasks.transfer', { projectId: id, toProjectId: otherId })).toEqual([project, other]);
    expect(await seen('board.dispatch.retry', { rowId: 'bd1' })).toEqual([project, other]);
    expect(await seen('agents.runScheduleNow', { id: 'sc1' })).toEqual([other]);
    // Проект не назван: останавливает барьер любого.
    expect(await seen('board.dispatch.startRule', { cardId: 'b-001' })).toEqual(['']);
    const gate = gateOf();
    await gate.barrier([project], async () => { await expect(gate.run([''], async () => 'no')).rejects.toMatchObject(moving); });
  });

  it('файлы проекта от отказа допуска не меняются', async () => {
    await addBacklogItem(project, { title: 'Card' });
    await writeFile(path.join(project, '.parley', 'preferences.json'), '{"version":1}');
    const bytes = () => Promise.all(['backlog.md', 'board.json', 'backlog-suggestions.json', 'preferences.json'].map((name) => readFile(path.join(project, '.parley', name), 'utf8').catch(() => null)));
    const before = await bytes();
    await work(project, (map) => { transitionSession(map, 's-01', 'active'); });
    expect(await gateOf().admit([project], async () => 'no')).toMatchObject({ state: 'blocked' });
    expect(await bytes()).toEqual(before);
  });
});
