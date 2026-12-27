/** Границы попыток (этап 5, 5.2в.2): только временные дома и проекты. */

import { mkdtemp, realpath, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { addBacklogItem } from './backlog.js';
import { boardMove, boardTake, markBoardReview } from './board.js';
import { closeWorkDb, workDb } from './db.js';
import { startSession } from './launch.js';
import { autonomousPlan } from '../../test/autonomous-map.js';
import { addSession } from './map.js';
import { addRoom } from './rooms.js';
import { createWork, updateMap } from './store.js';
import { endTaskSegments, recordFileTaskEvent, startTaskSegments } from './task-events.js';
import { HUMAN } from './types.js';

let root = '';
let project = '';
let ref = { projectPath: '', workId: '', sessionId: '' };
let who = '';

beforeEach(async () => {
  root = await realpath(await mkdtemp(path.join(tmpdir(), 'parley-segments-')));
  vi.stubEnv('PARLEY_HOME', path.join(root, 'home'));
  project = await realpath(await mkdtemp(path.join(root, 'project-')));
  const work = await createWork(project, { title: 'Work', goal: '' });
  let sessionId = '';
  await updateMap(project, work.work.id, map => {
    sessionId = addSession(map, { provider: 'claude', label: 'one', task: '', parent: null }).id;
  });
  ref = { projectPath: project, workId: work.work.id, sessionId };
  who = `${ref.workId}/${sessionId}`;
  await addBacklogItem(project, { title: 'One' });
});

afterEach(async () => {
  closeWorkDb();
  vi.unstubAllEnvs();
  await rm(root, { recursive: true, force: true });
});

const run = async (pid: number): Promise<void> => {
  await startSession(ref.projectPath, ref.workId, ref.sessionId, null, { pid, startedAtProcess: `t${pid}`, launchedBy: 'host' });
  await startTaskSegments(ref);
};
const segments = (): { kind: string; attempt: string; data: { session?: string; workPath?: string; gap?: string; agent?: object; process?: { pid: number } } }[] => workDb()
  .prepare(`SELECT kind, attempt_id, data_json FROM task_events WHERE kind LIKE 'attempt-%' ORDER BY seq`).all()
  .map(row => ({ kind: String(row['kind']), attempt: String(row['attempt_id']), data: JSON.parse(String(row['data_json'])) }));
const short = () => segments().map(row => [row.kind, row.data.process?.pid ?? null, row.data.gap ?? null]);

describe('отрезки попыток', () => {
  it('сон закрывает отрезок, пробуждение открывает следующий; повтор завершения без дубликата; переживают перезапуск', async () => {
    await boardTake(project, 'b-001', who);
    await run(10);
    await startTaskSegments(ref);
    await endTaskSegments(ref);
    await endTaskSegments(ref);
    closeWorkDb();
    await run(11);
    expect(short()).toEqual([['attempt-started', 10, null], ['attempt-ended', null, null], ['attempt-started', 11, null]]);
    const [first, ended, second] = segments();
    expect(first!.data).toMatchObject({ session: who, workPath: project, agent: { provider: 'claude' } });
    expect(ended!.attempt).toBe(first!.attempt);
    expect(second!.attempt).not.toBe(first!.attempt);
  });

  it('без карточки отрезков нет', async () => {
    await run(10);
    await endTaskSegments(ref);
    expect(segments()).toEqual([]);
  });

  it('взятие идущей сессией: начало неизвестно и помечено; выход без записи — конец неизвестен', async () => {
    await run(10);
    await boardTake(project, 'b-001', who);
    await endTaskSegments(ref);
    await run(11);
    await run(12);
    expect(short()).toEqual([
      ['attempt-ended', null, 'start-unknown'], ['attempt-started', 11, null],
      ['attempt-ended', null, 'end-unknown'], ['attempt-started', 12, null],
    ]);
  });

  it('сдача отрезок не рвёт, закрытие карточки кончает его и после него отрезков нет', async () => {
    await boardTake(project, 'b-001', who);
    await run(10);
    await markBoardReview(project, ['b-001'], [who]);
    expect(segments()).toHaveLength(1);
    await boardMove(project, 'b-001', 'done');
    await endTaskSegments(ref);
    await run(11);
    expect(short()).toEqual([['attempt-started', 10, null], ['attempt-ended', null, null]]);
  });

  it.each(['worker', 'verifier'] as const)('Autonomous: сессия попытки (%s) получает отрезки по карточкам плана', async (field) => {
    await addBacklogItem(project, { title: 'Two' });
    const plan = autonomousPlan();
    plan.backlog = ['b-001', 'b-002'];
    Object.assign(plan.autonomous!.attempts[0]!, { worker: null, verifier: null, [field]: ref.sessionId });
    await updateMap(project, ref.workId, map => {
      addRoom(map, { title: 'Room', creator: HUMAN, members: [ref.sessionId], lead: ref.sessionId });
      plan.roomId = map.rooms[0]!.id;
      map.plans = [plan];
    });
    await run(10);
    await endTaskSegments(ref);
    await run(11);
    expect(short()).toEqual([
      ['attempt-started', 10, 'card-shared'], ['attempt-started', 10, 'card-shared'],
      ['attempt-ended', null, null], ['attempt-ended', null, null],
      ['attempt-started', 11, 'card-shared'], ['attempt-started', 11, 'card-shared'],
    ]);
    // Отменённый план карточками сессию не держит; уже начатые отрезки всё равно закрываются.
    await endTaskSegments(ref);
    await boardMove(project, 'b-001', 'done');
    await updateMap(project, ref.workId, map => { map.plans![0]!.status = 'cancelled'; });
    const before = segments().length;
    await run(12);
    expect(segments().slice(before).map(row => row.data.process?.pid)).toEqual([12]);
  });

  it('карточку передали: прежняя сессия после сна отрезка не получает, а вернувшаяся карточка — снова её', async () => {
    const give = (session: string): void => recordFileTaskEvent(project, 'b-001', { kind: 'assigned', actor: 'human', toColumn: 'in-progress', data: { taken: `${ref.workId}/${session}` } });
    await boardTake(project, 'b-001', who);
    await run(10);
    give('s-99');
    await endTaskSegments(ref);
    await run(11);
    expect(short()).toEqual([['attempt-started', 10, null], ['attempt-ended', null, null]]);
    give(ref.sessionId);
    await run(12);
    expect(short().at(-1)).toEqual(['attempt-started', 12, null]);
  });

  it('проверка по правилу колонки получает отрезок по записи диспетчера', async () => {
    workDb().prepare(`INSERT INTO board_dispatch (id, card_project_path, work_project_path, card_id, work_id, trigger, target_json,
      provider, worktree, state, start_at, run_ref, created_at, updated_at)
      VALUES ('bd1', ?, ?, 'b-001', ?, 'rule:review', '{}', 'claude', 0, 'starting', '', ?, '', '')`).run(project, project, ref.workId, who);
    await run(10);
    await endTaskSegments(ref);
    expect(short()).toEqual([['attempt-started', 10, null], ['attempt-ended', null, null]]);
  });
});
