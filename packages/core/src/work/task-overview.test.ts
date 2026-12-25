/** Числа Overview из журнала (8.4а): история решений и шесть недель. Журнал пишется напрямую: нужны прошлые дни. */
import { createRequire } from 'node:module';
import { mkdtemp, realpath, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { closeWorkDb, workDb } from './db.js';
import { appendTaskEvent, ensureTaskProject, type TaskEventInput } from './task-events.js';
import { readRecentAcceptance, readTaskAcceptance, readTaskWeeks } from './task-overview.js';

const { DatabaseSync: Database } = createRequire(import.meta.url)('node:sqlite') as typeof import('node:sqlite');

const NOW = Date.parse('2026-12-25T12:00:00.000Z');
let home = '';
let db: DatabaseSync;
let projectId = '';
let other = '';
let key = 0;

beforeEach(async () => {
  home = await realpath(await mkdtemp(path.join(tmpdir(), 'parley-overview-')));
  vi.stubEnv('PARLEY_HOME', home);
  closeWorkDb();
  workDb();
  db = new Database(path.join(home, 'parley.db'));
  projectId = ensureTaskProject(db, '/projects/alpha');
  other = ensureTaskProject(db, '/projects/beta');
  db.prepare("UPDATE task_projects SET time_zone = 'UTC'").run();
});
afterEach(async () => {
  db.close();
  closeWorkDb();
  vi.unstubAllEnvs();
  await rm(home, { recursive: true, force: true });
});

const bind = (taskId: string, project = projectId): void => {
  db.prepare('INSERT OR IGNORE INTO task_numbers (project_id, number, task_id) VALUES (?, ?, ?)').run(project, `b-${taskId}`, taskId);
};
/** Событие `ago` дней назад; возвращает номер. */
function event(taskId: string, ago: number, fields: Partial<TaskEventInput> = {}): number {
  bind(taskId);
  db.exec('BEGIN IMMEDIATE');
  const seq = appendTaskEvent(db, {
    projectId, commandId: `c-${++key}`, commandIndex: 0, actor: 'human', kind: 'column', taskId,
    at: new Date(NOW - ago * 86_400_000).toISOString(), ...fields,
  });
  db.exec('COMMIT');
  return seq;
}
const created = (taskId: string, ago: number, fields: Partial<TaskEventInput> = {}) => event(taskId, ago, { kind: 'created', toColumn: 'backlog', ...fields });
const accept = (taskId: string, ago: number) => event(taskId, ago, { kind: 'closed', fromColumn: 'review', toColumn: 'done', data: { closeAs: 'accepted', decision: 'accept' } });
const move = (taskId: string, ago: number, from: 'backlog' | 'in-progress' | 'review' | 'done', to: 'backlog' | 'in-progress' | 'review' | 'done', data?: Record<string, unknown>) =>
  event(taskId, ago, { fromColumn: from, toColumn: to, ...(data === undefined ? {} : { data }) });
/** Строка карточки: по ней считается последняя неделя. */
function card(taskId: string, closedAgo: number): void {
  const at = new Date(NOW - closedAgo * 86_400_000).toISOString();
  bind(taskId);
  db.prepare(`INSERT INTO tasks (id, project_id, number, title, description, priority, board_column, position, criteria_version, closed_at, closed_kind, version, updated_at)
    VALUES (?, ?, ?, 'Task', '', 'none', 'done', 1, 1, ?, 'accepted', 1, ?)`).run(taskId, projectId, `b-${taskId}`, at, at);
}
const history = (taskId: string) => readTaskAcceptance(db, projectId).get(taskId);

describe('история решений', () => {
  it('две приёмки через Backlog — повторно открытая; Return любой давности виден', () => {
    created('a', 30); accept('a', 20); move('a', 15, 'done', 'backlog'); accept('a', 1);
    created('b', 30); move('b', 25, 'review', 'in-progress', { decision: 'return' }); accept('b', 1);
    created('c', 30); accept('c', 1);
    expect(history('a')).toEqual({ returned: false, reopened: true, complete: true });
    expect(history('b')).toEqual({ returned: true, reopened: false, complete: true });
    expect(history('c')).toEqual({ returned: false, reopened: false, complete: true });
  });

  it('отменённое и отмена в счёт не идут, внутреннее исправление команды не возврат', () => {
    created('a', 10); accept('a', 9);
    const closed = move('a', 8, 'done', 'backlog');
    move('a', 7, 'backlog', 'done', { undo: closed });
    move('a', 6, 'done', 'done');
    event('a', 5, { kind: 'updated', data: { flow: 'rework' } });
    expect(history('a')).toEqual({ returned: false, reopened: false, complete: true });
  });

  it('загруженная карточка и карточка без начала — история неполная; перенесённая продолжает прежнюю', () => {
    created('i', 10, { data: { import: 'load' } });
    accept('j', 10);
    bind('old', other);
    db.exec('BEGIN IMMEDIATE');
    appendTaskEvent(db, { projectId: other, commandId: 'x-1', commandIndex: 0, actor: 'human', kind: 'created', taskId: 'old', toColumn: 'backlog' });
    appendTaskEvent(db, { projectId: other, commandId: 'x-2', commandIndex: 0, actor: 'human', kind: 'column', taskId: 'old', fromColumn: 'review', toColumn: 'in-progress', data: { decision: 'return' } });
    db.exec('COMMIT');
    created('moved', 5, { data: { from: { projectId: other, taskId: 'old' } } });
    expect(history('i')?.complete).toBe(false);
    expect(history('j')?.complete).toBe(false);
    expect(history('moved')).toEqual({ returned: true, reopened: false, complete: true });
    expect(readTaskAcceptance(db, projectId, 'moved').get('moved')).toEqual(history('moved'));
  });
});

it('историю отдаёт только принятым за последние восемь дней', () => {
  for (const id of ['now', 'edge', 'old', 'open']) created(id, 30);
  accept('now', 1);
  const task = (id: string, ago: number, column: 'done' | 'review' = 'done') => ({ id, column, closed: { at: new Date(NOW - ago * 86_400_000).toISOString(), kind: 'accepted' as const } });
  expect([...readRecentAcceptance(db, projectId, [task('now', 1), task('edge', 7), task('old', 8), task('open', 1, 'review')], NOW).keys()]).toEqual(['now', 'edge']);
  expect(readRecentAcceptance(db, projectId, [task('now', 1)], NOW).get('now')).toEqual({ returned: false, reopened: false, complete: true });
});

describe('шесть недель', () => {
  const weeks = () => readTaskWeeks(db, projectId, NOW);

  it('только окна, целиком покрытые журналом; последнее равно «сделано за неделю»', () => {
    expect(weeks()).toEqual([]);
    created('old', 16);
    expect(weeks().map((week) => [week.start, week.end])).toEqual([['2026-12-12', '2026-12-18'], ['2026-12-19', '2026-12-25']]);
    accept('old', 9); card('old', 9);
    created('new', 3); accept('new', 2); card('new', 2);
    created('gone', 3); event('gone', 2, { kind: 'removed', fromColumn: 'backlog' });
    created('loaded', 3, { data: { import: 'load' } });
    created('moved', 3, { data: { from: { projectId: other, taskId: 'none' } } });
    expect(weeks()).toMatchObject([{ added: 0, done: 1 }, { added: 1, done: 1 }]);
  });

  it('удалённая из файла и вернувшаяся карточка входит в «добавлено»', () => {
    created('seed', 30);
    created('back', 3); event('back', 2, { kind: 'removed', fromColumn: 'backlog' }); move('back', 1, 'backlog', 'backlog', { import: 'load' });
    expect(weeks().at(-1)!.added).toBe(1);
  });

  it('Undo переноса из Done возвращает прежний день закрытия, повторно открытая из окна уходит', () => {
    created('a', 30); accept('a', 16);
    const closedAt = new Date(NOW - 16 * 86_400_000).toISOString();
    const left = move('a', 9, 'done', 'backlog', { before: { closed: { at: closedAt, kind: 'accepted' } } });
    move('a', 9, 'backlog', 'done', { undo: left });
    card('a', 16);
    created('b', 30); accept('b', 16); move('b', 9, 'done', 'in-progress');
    expect(weeks().map((week) => week.done)).toEqual([0, 2, 0, 0]);
  });

  it('закрытие при загрузке без времени: день берётся из карточки', () => {
    created('seed', 30);
    event('a', 2, { toColumn: 'done', data: { import: 'load', gap: 'time-unknown' } });
    card('a', 10);
    expect(weeks().map((week) => week.done)).toEqual([0, 0, 1, 0]);
  });
});
