/** Проект задач, номера и журнал (этап 5, 5.2а): только временные дома и проекты. */

import { execFileSync, spawn } from 'node:child_process';
import { mkdirSync } from 'node:fs';
import { mkdtemp, realpath, rm } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { MIGRATIONS, WORK_DB_FILE, WORK_DB_SCHEMA_VERSION, closeWorkDb, runMigrations, workDb } from './db.js';
import { appendTaskEvent, bindTaskNumber, ensureTaskProject, taskProjectPath, type TaskEventInput } from './task-events.js';

let root = '';
let home = '';

beforeEach(async () => {
  root = await realpath(await mkdtemp(path.join(tmpdir(), 'parley-task-events-')));
  home = path.join(root, 'home');
  vi.stubEnv('PARLEY_HOME', home);
});

afterEach(async () => {
  closeWorkDb();
  vi.unstubAllEnvs();
  await rm(root, { recursive: true, force: true });
});

const write = <T>(body: () => T): T => {
  const db = workDb();
  db.exec('BEGIN IMMEDIATE');
  try {
    const value = body();
    db.exec('COMMIT');
    return value;
  } catch (error) {
    db.exec('ROLLBACK');
    throw error;
  }
};

const event = (projectId: string, commandId: string, extra: Partial<TaskEventInput> = {}): TaskEventInput =>
  ({ projectId, commandId, commandIndex: 0, actor: 'human', kind: 'column', ...extra });

const events = (): Record<string, unknown>[] =>
  workDb().prepare('SELECT * FROM task_events ORDER BY project_id, seq').all() as Record<string, unknown>[];

describe('схема', () => {
  it('база версии 31 получает таблицы журнала и сохраняет прежние данные; повтор открытия ничего не меняет', () => {
    mkdirSync(home, { recursive: true });
    const { DatabaseSync } = createRequire(import.meta.url)('node:sqlite') as typeof import('node:sqlite');
    const old = new DatabaseSync(path.join(home, WORK_DB_FILE));
    runMigrations(old, MIGRATIONS.filter((step) => step.version <= 31));
    old.exec(`INSERT INTO works(project_path,id,title,status,updated_at,work_json,extra_json)
      VALUES('/synthetic','w-01','Test','active','','{}','{}')`);
    old.close();

    write(() => ensureTaskProject(workDb(), '/synthetic'));
    closeWorkDb();

    expect(workDb().prepare('PRAGMA user_version').get()).toEqual({ user_version: WORK_DB_SCHEMA_VERSION });
    expect(workDb().prepare('SELECT title FROM works').all()).toEqual([{ title: 'Test' }]);
    expect(workDb().prepare('SELECT path FROM task_projects').all()).toEqual([{ path: '/synthetic' }]);
  });
});

describe('журнал', () => {
  it('хранит поля события; одна миллисекунда — разный порядок; повтор не удваивает', () => {
    const at = '2026-12-25T10:00:00.000Z';
    write(() => {
      const db = workDb();
      const projectId = ensureTaskProject(db, '/synthetic');
      const taskId = bindTaskNumber(db, projectId, 'b-001');
      const move = event(projectId, 'c-1', { at, taskId, fromColumn: 'backlog', toColumn: 'in-progress', attemptId: 'a-1', round: 1 });
      expect(appendTaskEvent(db, move)).toBe(1);
      expect(appendTaskEvent(db, { ...move, commandIndex: 1, kind: 'cycle-entered', cycleId: 'cy-1' })).toBe(2);
      expect(appendTaskEvent(db, move)).toBe(1);
      expect(appendTaskEvent(db, event(projectId, 'c-2', { at, kind: 'cycle-left', data: { reason: 'finish' } }))).toBe(3);
    });

    expect(events().map((row) => [row['seq'], row['kind'], row['at']])).toEqual([
      [1, 'column', at], [2, 'cycle-entered', at], [3, 'cycle-left', at],
    ]);
    expect(events()[0]).toMatchObject({
      command_id: 'c-1', actor: 'human', from_column: 'backlog', to_column: 'in-progress', attempt_id: 'a-1', round: 1,
    });
    expect(events()[2]!['data_json']).toBe('{"reason":"finish"}');
  });

  it('откат убирает событие и не сжигает номер', () => {
    const projectId = write(() => ensureTaskProject(workDb(), '/synthetic'));
    expect(() => write(() => {
      appendTaskEvent(workDb(), event(projectId, 'c-1'));
      throw new Error('boom');
    })).toThrow('boom');

    expect(events()).toEqual([]);
    expect(write(() => appendTaskEvent(workDb(), event(projectId, 'c-1')))).toBe(1);
  });

  it('вне транзакции и в неизвестном проекте не пишет', () => {
    expect(() => appendTaskEvent(workDb(), event('p-none', 'c-1'))).toThrow('open transaction');
    expect(() => write(() => appendTaskEvent(workDb(), event('p-none', 'c-1')))).toThrow('Unknown task project');
    expect(events()).toEqual([]);
  });

  it('тот же ключ с другим содержимым — конфликт, точный повтор — прежний номер', () => {
    write(() => {
      const db = workDb();
      const projectId = ensureTaskProject(db, '/synthetic');
      const first = event(projectId, 'c-1', { taskId: bindTaskNumber(db, projectId, 'b-001'), data: { a: 1 } });
      expect(appendTaskEvent(db, first)).toBe(1);
      expect(appendTaskEvent(db, { ...first, at: '2026-12-25T11:00:00.000Z' })).toBe(1);
      for (const other of [
        { taskId: bindTaskNumber(db, projectId, 'b-002') }, { actor: 'system' }, { kind: 'closed' as const }, { data: { a: 2 } },
      ]) expect(() => appendTaskEvent(db, { ...first, ...other })).toThrow('conflict');
    });
    expect(events()).toHaveLength(1);
  });

  it('событие не принимает задачу другого проекта', () => {
    const [second, foreign] = write(() => {
      const db = workDb();
      const first = ensureTaskProject(db, '/one');
      return [ensureTaskProject(db, '/two'), bindTaskNumber(db, first, 'b-001')] as const;
    });
    expect(() => write(() => appendTaskEvent(workDb(), event(second, 'c-1', { taskId: foreign })))).toThrow(/FOREIGN KEY/);
    expect(events()).toEqual([]);
  });

  it('в независимых проектах один номер b-001 даёт разные задачи и свои номера событий', () => {
    write(() => {
      const db = workDb();
      const first = ensureTaskProject(db, '/one');
      const second = ensureTaskProject(db, '/two');
      expect(bindTaskNumber(db, first, 'b-001')).not.toBe(bindTaskNumber(db, second, 'b-001'));
      expect(bindTaskNumber(db, first, 'b-001')).toBe(bindTaskNumber(db, first, 'b-001'));
      expect(appendTaskEvent(db, event(first, 'c-1'))).toBe(1);
      expect(appendTaskEvent(db, event(second, 'c-1'))).toBe(1);
    });
  });
});

describe('проект', () => {
  it('две связанные рабочие копии видят один проект', async () => {
    const main = path.join(root, 'main');
    const linked = path.join(root, 'linked');
    mkdirSync(main);
    const git = (...args: string[]): void => {
      execFileSync('git', ['-C', main, '-c', 'user.name=t', '-c', 'user.email=t@example.invalid', ...args], { stdio: 'ignore' });
    };
    git('init');
    git('commit', '--allow-empty', '-m', 'init');
    git('worktree', 'add', linked);

    const first = ensureTaskProject(workDb(), await taskProjectPath(main));
    expect(ensureTaskProject(workDb(), await taskProjectPath(linked))).toBe(first);
    expect(workDb().prepare('SELECT COUNT(*) AS n FROM task_projects').get()).toEqual({ n: 1 });
  });

  it('два соединения создают один проект одновременно — запись одна', async () => {
    const file = path.join(home, WORK_DB_FILE);
    workDb();
    // Замок держит отдельный процесс: node:sqlite синхронный, в одном потоке ожидание не отпустило бы замок.
    const child = spawn(
      process.execPath,
      [
        '-e',
        `const {DatabaseSync}=require('node:sqlite');const db=new DatabaseSync(process.argv[1]);
         db.exec('BEGIN IMMEDIATE');
         db.exec("INSERT INTO task_projects(id,path,created_at) VALUES('p-first','/synthetic','')");
         process.stdout.write('ready\\n');
         setTimeout(()=>{db.exec('COMMIT');db.close();},300);`,
        file,
      ],
      { stdio: ['ignore', 'pipe', 'inherit'] },
    );
    const exited = new Promise((resolve) => child.once('exit', resolve));
    await new Promise<void>((resolve, reject) => {
      child.once('error', reject);
      child.stdout.once('data', () => resolve());
    });

    expect(ensureTaskProject(workDb(), '/synthetic')).toBe('p-first');
    expect(workDb().prepare('SELECT COUNT(*) AS n FROM task_projects').get()).toEqual({ n: 1 });
    await exited;
  });
});
