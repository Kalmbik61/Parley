/** Рабочая база SQLite (спека хранилища 6.1): только временные дома, настоящий `~/.parley` не трогаем. */

import { existsSync, mkdirSync, statSync } from 'node:fs';
import { createRequire } from 'node:module';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { spawn } from 'node:child_process';
import {
  BUSY_TIMEOUT_MS,
  MIGRATIONS,
  WORK_DB_FILE,
  SCHEMA_BOARD_DISPATCH,
  WORK_DB_SCHEMA_VERSION,
  closeWorkDb,
  ensureBoardDispatchSchema,
  runMigrations,
  workDb,
} from './db.js';
import { createRunStepsStore } from '../parley-agents/run-steps.js';

let root = '';
let home = '';

beforeEach(async () => {
  root = await mkdtemp(path.join(tmpdir(), 'parley-db-'));
  home = path.join(root, 'home');
  vi.stubEnv('PARLEY_HOME', home);
});

afterEach(async () => {
  closeWorkDb();
  vi.unstubAllEnvs();
  await rm(root, { recursive: true, force: true });
});

const pragma = (name: string): unknown => {
  const row = workDb().prepare(`PRAGMA ${name}`).get();
  return row === undefined ? undefined : Object.values(row)[0];
};

const insertWork = (id: string, projectPath = '/p'): void => {
  workDb()
    .prepare(
      `INSERT INTO works (project_path, id, title, status, updated_at, work_json, extra_json)
       VALUES (?, ?, 'Work', 'active', '2026-10-24T00:00:00.000Z', '{}', '{}')`,
    )
    .run(projectPath, id);
};

const insertEntry = (workId: string, key: string, projectPath = '/p'): void => {
  workDb()
    .prepare(
      `INSERT INTO entries (project_path, work_id, kind, key, ord, json) VALUES (?, ?, 'task', ?, 0, '{}')`,
    )
    .run(projectPath, workId, key);
};

const countEntries = (): number =>
  Number((workDb().prepare('SELECT COUNT(*) AS n FROM entries').get() as { n: number }).n);

describe('workDb', () => {
  it('новый parley.db (и его -wal/-shm) — с правами 0600: в нём переписка всех проектов', () => {
    insertWork('w-0001');

    const file = path.join(home, WORK_DB_FILE);
    const modes = [file, `${file}-wal`, `${file}-shm`]
      .filter((candidate) => existsSync(candidate))
      .map((candidate) => [path.basename(candidate), statSync(candidate).mode & 0o777]);
    expect(modes[0]).toEqual([WORK_DB_FILE, 0o600]);
    expect(modes.every(([, mode]) => mode === 0o600)).toBe(true);
  });

  it('создаёт parley.db в PARLEY_HOME с WAL и актуальным user_version', () => {
    expect(WORK_DB_FILE).toBe('parley.db');
    expect(WORK_DB_SCHEMA_VERSION).toBe(42);
    expect(existsSync(home)).toBe(false);

    workDb();

    expect(existsSync(path.join(home, 'parley.db'))).toBe(true);
    expect(pragma('journal_mode')).toBe('wal');
    expect(pragma('user_version')).toBe(WORK_DB_SCHEMA_VERSION);
  });

  it('шаг 4 создаёт таблицы Assistant Core: idempotency_key уникален, состояния ограничены', () => {
    const db = workDb();
    const names = db.prepare(`SELECT name FROM sqlite_master WHERE name LIKE 'assistant_%' AND type = 'table' ORDER BY name`).all().map((row) => row['name']);
    expect(names).toEqual(['assistant_cards', 'assistant_conversations', 'assistant_jobs', 'assistant_messages', 'assistant_request_deliveries', 'assistant_requests']);
    const insert = db.prepare(
      `INSERT INTO assistant_jobs (job_id, idempotency_key, origin, correlation_json, state, revision, request_text, provider, created_at, updated_at) VALUES (?, ?, 'island', '{}', ?, 1, 't', 'claude', 1, 1)`,
    );
    insert.run('j1', 'k', 'queued');
    expect(() => insert.run('j2', 'k', 'queued')).toThrow(/UNIQUE/);
    expect(() => insert.run('j3', 'k2', 'bogus')).toThrow(/CHECK/);
  });

  it('шаг 7 создаёт voice_usage: одна строка на сессию, состояния ограничены', () => {
    const db = workDb();
    const insert = db.prepare(`INSERT INTO voice_usage (voice_session_id, day, state) VALUES (?, '2026-11-04', ?)`);
    insert.run('live_1', 'open');
    expect(() => insert.run('live_1', 'open')).toThrow(/UNIQUE/);
    expect(() => insert.run('live_2', 'bogus')).toThrow(/CHECK/);
    expect(db.prepare('SELECT seconds_estimate, seconds_final FROM voice_usage').get()).toEqual({ seconds_estimate: 0, seconds_final: null });
  });

  it('ставит synchronous=NORMAL, busy_timeout=5000 и включает внешние ключи', () => {
    expect(pragma('synchronous')).toBe(1);
    expect(pragma('busy_timeout')).toBe(5000);
    expect(pragma('foreign_keys')).toBe(1);
  });

  it('создаёт таблицы works и entries и индекс entries_order', () => {
    const names = workDb()
      .prepare(`SELECT name FROM sqlite_master WHERE name NOT LIKE 'sqlite_%' ORDER BY name`)
      .all()
      .map((row) => (row as { name: string }).name);

    expect(names).toEqual(expect.arrayContaining(['works', 'entries', 'entries_order']));
  });

  it('создаёт таблицы писем messages, message_reads, message_unread и индексы messages_id, messages_channel, messages_at, messages_sender, message_unread_seq', () => {
    const names = workDb()
      .prepare(`SELECT name FROM sqlite_master WHERE name NOT LIKE 'sqlite_%' ORDER BY name`)
      .all()
      .map((row) => (row as { name: string }).name);

    expect(names).toEqual(
      expect.arrayContaining([
        'messages',
        'message_reads',
        'message_unread',
        'messages_id',
        'messages_channel',
        'messages_at',
        'messages_sender',
        'message_unread_seq',
      ]),
    );
  });

  const indexColumns = (name: string): string[] =>
    (workDb().prepare(`PRAGMA index_info(${name})`).all() as Array<{ name: string }>).map((row) => row.name);

  it('индекс messages_sender — (project_path, work_id, room_id, sender, seq): письма отправителя комнаты по номеру', () => {
    expect(indexColumns('messages_sender')).toEqual(['project_path', 'work_id', 'room_id', 'sender', 'seq']);
  });

  it('существующая база без индекса messages_sender получает его при открытии: схема 3, письма и работа целы', () => {
    insertWork('w-0001');
    workDb()
      .prepare(
        `INSERT INTO messages (project_path, work_id, seq, id, room_id, sender, recipients, at, kind, body)
         VALUES ('/p', 'w-0001', 1, 'm-01', 'r-01', 'human', '[]', '2026-10-24T00:00:00.000Z', 'note', '{"text":"hi"}')`,
      )
      .run();
    workDb().exec('DROP INDEX messages_sender');
    closeWorkDb();

    expect(indexColumns('messages_sender')).toEqual(['project_path', 'work_id', 'room_id', 'sender', 'seq']);
    expect(pragma('user_version')).toBe(WORK_DB_SCHEMA_VERSION);
    expect(workDb().prepare('SELECT id, sender FROM messages').all()).toEqual([{ id: 'm-01', sender: 'human' }]);
    expect(workDb().prepare('SELECT id FROM works').all()).toEqual([{ id: 'w-0001' }]);
  });

  /** База схемы 1 (сборка плана 3) с одной работой и одним письмом в `entries`; `letter` — текст JSON строки письма. */
  const writeV1 = (letter: string): string => {
    const { DatabaseSync } = createRequire(import.meta.url)('node:sqlite') as typeof import('node:sqlite');
    mkdirSync(home, { recursive: true });
    const file = path.join(home, WORK_DB_FILE);
    const old = new DatabaseSync(file);
    old.exec(`
      CREATE TABLE works (
        project_path TEXT NOT NULL, id TEXT NOT NULL, title TEXT NOT NULL, status TEXT NOT NULL, updated_at TEXT NOT NULL,
        version INTEGER NOT NULL DEFAULT 0, work_json TEXT NOT NULL, extra_json TEXT NOT NULL, PRIMARY KEY (project_path, id));
      CREATE TABLE entries (
        project_path TEXT NOT NULL, work_id TEXT NOT NULL, kind TEXT NOT NULL, key TEXT NOT NULL, ord INTEGER NOT NULL,
        json TEXT NOT NULL, PRIMARY KEY (project_path, work_id, kind, key),
        FOREIGN KEY (project_path, work_id) REFERENCES works(project_path, id) ON DELETE CASCADE);
      CREATE INDEX entries_order ON entries(project_path, work_id, kind, ord);`);
    const work = { id: 'w-0001', title: 'Work', goal: '', status: 'active', createdAt: '2026-10-24T00:00:00.000Z', updatedAt: '2026-10-24T00:00:00.000Z' };
    old
      .prepare(`INSERT INTO works (project_path, id, title, status, updated_at, version, work_json, extra_json) VALUES ('/p', 'w-0001', 'Work', 'active', ?, 3, ?, ?)`)
      .run(work.updatedAt, JSON.stringify(work), JSON.stringify({ schemaVersion: 2, present: [], foreign: {} }));
    old.prepare(`INSERT INTO entries (project_path, work_id, kind, key, ord, json) VALUES ('/p', 'w-0001', 'message', 'm-01', 0, ?)`).run(letter);
    old.exec('PRAGMA user_version = 1');
    old.close();
    return file;
  };
  const goodLetter = JSON.stringify({ id: 'm-01', roomId: null, from: 's-01', to: ['s-02'], at: '2026-10-24T00:00:00.000Z', text: 'hi', kind: 'note', readBy: {} });

  it('база версии 1 (письма в entries) поднимается до 2 при открытии: письмо в таблице с кандидатом, строки message ушли, версия работы прежняя', () => {
    writeV1(goodLetter);

    expect(pragma('user_version')).toBe(WORK_DB_SCHEMA_VERSION);

    const db = workDb();
    expect(db.prepare('SELECT seq, id, sender, recipients, body FROM messages').all()).toEqual([
      { seq: 1, id: 'm-01', sender: 's-01', recipients: '["s-02"]', body: '{"text":"hi"}' },
    ]);
    expect(db.prepare('SELECT reader, seq FROM message_unread').all()).toEqual([{ reader: 's-02', seq: 1 }]);
    expect(db.prepare(`SELECT COUNT(*) AS n FROM entries WHERE kind = 'message'`).get()).toEqual({ n: 0 });
    expect(db.prepare('SELECT version FROM works').get()).toEqual({ version: 3 });
  });

  it('апгрейд, который не сошёлся, откатывается: база остаётся схемы 1 без письменных таблиц, ошибка называет работу; открытие повторяется', () => {
    const file = writeV1('{ не json');

    expect(() => workDb()).toThrow(
      /parley\.db could not be upgraded from schema 1 to schema 2: workspace w-0001 \(\/p\): .*The database is unchanged and stays at schema 1/s,
    );
    expect(() => workDb()).toThrow('could not be upgraded from schema 1 to schema 2');

    const { DatabaseSync } = createRequire(import.meta.url)('node:sqlite') as typeof import('node:sqlite');
    const check = new DatabaseSync(file);
    expect((check.prepare('PRAGMA user_version').get() as { user_version: number }).user_version).toBe(1);
    expect(check.prepare(`SELECT name FROM sqlite_master WHERE name LIKE 'message%'`).all()).toEqual([]);
    expect(check.prepare(`SELECT json FROM entries WHERE kind = 'message'`).all()).toEqual([{ json: '{ не json' }]);
    check.prepare(`UPDATE entries SET json = ?`).run(goodLetter);
    check.close();

    expect(pragma('user_version')).toBe(WORK_DB_SCHEMA_VERSION);
  });

  it('отдаёт один и тот же дескриптор, пока PARLEY_HOME не меняется', () => {
    expect(workDb()).toBe(workDb());
  });

  it('при повторном открытии не пересоздаёт схему и сохраняет данные', () => {
    insertWork('w-0001');
    insertEntry('w-0001', 'a');
    closeWorkDb();

    expect(pragma('user_version')).toBe(WORK_DB_SCHEMA_VERSION);
    const works = workDb().prepare('SELECT id FROM works').all();
    expect(works).toEqual([{ id: 'w-0001' }]);
    expect(countEntries()).toBe(1);
  });

  it('closeWorkDb можно вызывать без открытой базы и несколько раз', () => {
    closeWorkDb();
    workDb();
    closeWorkDb();
    expect(() => closeWorkDb()).not.toThrow();
  });

  it('смена PARLEY_HOME открывает другую базу', () => {
    insertWork('w-0001');
    const first = workDb();

    const otherHome = path.join(root, 'other');
    vi.stubEnv('PARLEY_HOME', otherHome);
    const second = workDb();

    // Не `not.toBe`: при несовпадении vitest глубоко сравнивает объекты, а прежняя база уже закрыта.
    expect(Object.is(second, first)).toBe(false);
    expect(existsSync(path.join(otherHome, 'parley.db'))).toBe(true);
    expect(second.prepare('SELECT COUNT(*) AS n FROM works').get()).toEqual({ n: 0 });

    vi.stubEnv('PARLEY_HOME', home);
    expect(workDb().prepare('SELECT id FROM works').all()).toEqual([{ id: 'w-0001' }]);
  });

  it('удаление строки works каскадно удаляет её entries', () => {
    insertWork('w-0001');
    insertWork('w-0002');
    insertEntry('w-0001', 'a');
    insertEntry('w-0001', 'b');
    insertEntry('w-0002', 'a');

    workDb().prepare(`DELETE FROM works WHERE project_path = '/p' AND id = 'w-0001'`).run();

    expect(countEntries()).toBe(1);
    expect(workDb().prepare('SELECT work_id FROM entries').all()).toEqual([{ work_id: 'w-0002' }]);
  });

  it('не принимает запись без работы: внешний ключ включён', () => {
    expect(() => insertEntry('w-9999', 'a')).toThrow(/FOREIGN KEY/);
  });

  it('письма: удаление работы и письма каскадно уносит отметки и кандидатов; чужое письмо не трогает', () => {
    const db = workDb();
    const count = (table: string): number => Number((db.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get() as { n: number }).n);
    insertWork('w-0001');
    insertWork('w-0002');
    for (const [work, seq] of [['w-0001', 1], ['w-0001', 2], ['w-0002', 1]] as const) {
      db.prepare(
        `INSERT INTO messages (project_path, work_id, seq, id, room_id, sender, recipients, at, kind, body)
         VALUES ('/p', ?, ?, ?, NULL, 's-01', '[]', '2026-10-24T00:00:00.000Z', 'note', '{"text":"x"}')`,
      ).run(work, seq, `m-0${seq}`);
      db.prepare(`INSERT INTO message_reads (project_path, work_id, seq, reader, at) VALUES ('/p', ?, ?, 's-02', 't')`).run(work, seq);
      db.prepare(`INSERT INTO message_unread (project_path, work_id, reader, seq, room_id) VALUES ('/p', ?, 's-03', ?, NULL)`).run(work, seq);
    }

    db.prepare(`DELETE FROM messages WHERE work_id = 'w-0001' AND seq = 1`).run();
    expect([count('messages'), count('message_reads'), count('message_unread')]).toEqual([2, 2, 2]);

    db.prepare(`DELETE FROM works WHERE project_path = '/p' AND id = 'w-0001'`).run();
    expect([count('messages'), count('message_reads'), count('message_unread')]).toEqual([1, 1, 1]);
    expect(db.prepare('SELECT work_id FROM messages').all()).toEqual([{ work_id: 'w-0002' }]);
  });

  it('номер письма и id уникальны в работе: повтор отвергается', () => {
    const db = workDb();
    insertWork('w-0001');
    const insert = (seq: number, id: string): unknown =>
      db
        .prepare(
          `INSERT INTO messages (project_path, work_id, seq, id, room_id, sender, recipients, at, kind, body)
           VALUES ('/p', 'w-0001', ?, ?, NULL, 's-01', '[]', 't', 'note', '{}')`,
        )
        .run(seq, id);
    insert(1, 'm-01');

    expect(() => insert(1, 'm-02')).toThrow(/UNIQUE|PRIMARY/);
    expect(() => insert(2, 'm-01')).toThrow(/UNIQUE/);
  });
});


describe('durable work incarnations', () => {
  const incarnation = (id: string) => Number(workDb().prepare('SELECT incarnation FROM works WHERE id = ?').get(id)?.['incarnation']);
  it('allocates on all inserts independently of caller fields and RETURNING, survives deletion/reopen/two connections', () => {
    insertWork('w-0001'); const first = incarnation('w-0001');
    expect(Number.isSafeInteger(first)).toBe(true); expect(first).toBeGreaterThan(0);
    workDb().prepare('UPDATE works SET version = version + 1 WHERE id = ?').run('w-0001');
    expect(incarnation('w-0001')).toBe(first);
    workDb().exec('DELETE FROM works'); closeWorkDb();
    const { DatabaseSync } = createRequire(import.meta.url)('node:sqlite') as typeof import('node:sqlite');
    const foreign = new DatabaseSync(path.join(home, WORK_DB_FILE));
    try {
      foreign.prepare("INSERT INTO works(project_path,id,title,status,updated_at,work_json,extra_json,incarnation) VALUES('/p','w-0001','B','active','x','{}','{}',999999)").run();
    } finally { foreign.close(); }
    expect(incarnation('w-0001')).toBe(first + 1);
    const returned = workDb().prepare("INSERT INTO works(project_path,id,title,status,updated_at,work_json,extra_json) VALUES('/p','w-0002','C','active','x','{}','{}') RETURNING incarnation").get();
    expect(returned?.['incarnation']).toBe(0);
    expect(incarnation('w-0002')).toBe(first + 2);
  });

  it('backfills schema2 atomically and never reuses an allocation after committed deletion', () => {
    insertWork('w-0001'); insertWork('w-0002');
    workDb().exec('DROP TRIGGER works_assign_incarnation; ALTER TABLE works DROP COLUMN incarnation; DROP TABLE work_incarnation_clock; PRAGMA user_version = 2');
    closeWorkDb();
    expect(incarnation('w-0001')).toBe(1); expect(incarnation('w-0002')).toBe(2);
    workDb().exec('DELETE FROM works'); insertWork('w-0001'); expect(incarnation('w-0001')).toBe(3);
  });

  it('rolls schema and data back on migration failure, and bounds allocator exhaustion', () => {
    insertWork('w-0001');
    workDb().exec('DROP TRIGGER works_assign_incarnation; ALTER TABLE works DROP COLUMN incarnation; PRAGMA user_version = 2');
    closeWorkDb(); // existing clock intentionally makes migration fail before schema adoption
    expect(() => workDb()).toThrow('already exists');
    const { DatabaseSync } = createRequire(import.meta.url)('node:sqlite') as typeof import('node:sqlite');
    const check = new DatabaseSync(path.join(home, WORK_DB_FILE));
    try {
      expect(check.prepare('PRAGMA user_version').get()?.['user_version']).toBe(2);
      expect(check.prepare('PRAGMA table_info(works)').all().some(row => row['name'] === 'incarnation')).toBe(false);
      expect(check.prepare('SELECT id FROM works').all()).toEqual([{ id: 'w-0001' }]);
      check.exec('DROP TABLE work_incarnation_clock');
    } finally { check.close(); }
    expect(incarnation('w-0001')).toBe(1);
    workDb().exec('UPDATE work_incarnation_clock SET value = 9007199254740991');
    expect(() => insertWork('w-0002')).toThrow('exhausted');
    expect(workDb().prepare('SELECT id FROM works').all()).toEqual([{ id: 'w-0001' }]);
    expect(workDb().prepare('SELECT value FROM work_incarnation_clock').get()?.['value']).toBe(Number.MAX_SAFE_INTEGER);
  });
});

describe('реестр миграций', () => {
  type Db = import('node:sqlite').DatabaseSync;
  const open = (file: string): Db => {
    const { DatabaseSync } = createRequire(import.meta.url)('node:sqlite') as typeof import('node:sqlite');
    return new DatabaseSync(file);
  };
  const version = (db: Db): number => Number(db.prepare('PRAGMA user_version').get()?.['user_version']);
  const tables = (db: Db): string[] =>
    db
      .prepare(`SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name`)
      .all()
      .map((row) => String(row['name']));

  it('шаги идут по возрастанию без пропусков, версия схемы — номер последнего шага', () => {
    expect(MIGRATIONS.map((step) => step.version)).toEqual(MIGRATIONS.map((_, index) => index + 1));
    expect(WORK_DB_SCHEMA_VERSION).toBe(MIGRATIONS[MIGRATIONS.length - 1]!.version);
  });

  it('свежая база проходит все шаги до текущей версии', () => {
    mkdirSync(home, { recursive: true });
    const db = open(path.join(home, 'replay.db'));
    try {
      runMigrations(db);
      expect(version(db)).toBe(WORK_DB_SCHEMA_VERSION);
      expect(tables(db)).toEqual(
        expect.arrayContaining(['works', 'entries', 'messages', 'message_reads', 'message_unread', 'work_incarnation_clock']),
      );
    } finally {
      db.close();
    }
  });

  it('база текущей версии: повторный запуск ничего не меняет, данные целы', () => {
    insertWork('w-0001');
    const schema = (): unknown => workDb().prepare(`SELECT type, name, sql FROM sqlite_master ORDER BY name`).all();
    const before = schema();
    closeWorkDb();

    expect(pragma('user_version')).toBe(WORK_DB_SCHEMA_VERSION);
    runMigrations(workDb());
    expect(schema()).toEqual(before);
    expect(workDb().prepare('SELECT id FROM works').all()).toEqual([{ id: 'w-0001' }]);
  });

  it('база версии 4 поднимается до последней: уведомления, outbox и колонка delivered_inline', () => {
    mkdirSync(home, { recursive: true });
    const db = open(path.join(home, 'v4.db'));
    try {
      runMigrations(db, MIGRATIONS.slice(0, 4));
      expect(version(db)).toBe(4);
      expect(tables(db)).not.toContain('notifications');
      runMigrations(db);
      expect(version(db)).toBe(WORK_DB_SCHEMA_VERSION);
      expect(tables(db)).toEqual(expect.arrayContaining(['notifications', 'notification_outbox']));
      const columns = db.prepare('PRAGMA table_info(assistant_jobs)').all().map((row) => String(row['name']));
      expect(columns).toContain('delivered_inline');
      expect(columns).toContain('result_json');
    } finally {
      db.close();
    }
  });

  it('база версии 7 поднимается до последней: появляются разговоры, повтор хода не плодит строк', () => {
    mkdirSync(home, { recursive: true });
    const db = open(path.join(home, 'v7.db'));
    try {
      runMigrations(db, MIGRATIONS.slice(0, 7));
      expect(version(db)).toBe(7);
      expect(tables(db)).not.toContain('assistant_messages');
      runMigrations(db);
      expect(version(db)).toBe(WORK_DB_SCHEMA_VERSION);
      expect(tables(db)).toEqual(expect.arrayContaining(['assistant_conversations', 'assistant_messages']));
      db.prepare(`INSERT INTO assistant_conversations (id, created_at, updated_at) VALUES ('c1', 1, 1)`).run();
      const insert = db.prepare(`INSERT INTO assistant_messages (conversation_id, turn_key, role, channel, text, created_at) VALUES ('c1', 't1', ?, 'island', 'x', 1)`);
      insert.run('user');
      expect(() => insert.run('user')).toThrow(/UNIQUE/);
      expect(() => insert.run('bogus')).toThrow(/CHECK/);
    } finally {
      db.close();
    }
  });

  it('база версии 6 поднимается до последней: появляется voice_usage', () => {
    mkdirSync(home, { recursive: true });
    const db = open(path.join(home, 'v6.db'));
    try {
      runMigrations(db, MIGRATIONS.slice(0, 6));
      expect(version(db)).toBe(6);
      expect(tables(db)).not.toContain('voice_usage');
      runMigrations(db);
      expect(version(db)).toBe(WORK_DB_SCHEMA_VERSION);
      expect(tables(db)).toContain('voice_usage');
    } finally {
      db.close();
    }
  });

  it('шаг 12 создаёт voice_telemetry: строка сессии и Request уникальны по ключу, перечисления ограничены, текстовых полей нет', () => {
    const db = workDb();
    const insert = db.prepare(`INSERT INTO voice_telemetry (voice_session_id, request_id, at, ack_audible, speech_state) VALUES (?, ?, 1, ?, ?)`);
    insert.run('vs-1', '', null, null);
    insert.run('vs-1', 'req-1', 'unknown', 'played');
    expect(() => insert.run('vs-1', 'req-1', null, null)).toThrow(/UNIQUE/);
    expect(() => insert.run('vs-1', 'req-2', 'maybe', null)).toThrow(/CHECK/);
    expect(() => insert.run('vs-1', 'req-3', null, 'bogus')).toThrow(/CHECK/);
    const text = (db.prepare('PRAGMA table_info(voice_telemetry)').all() as Array<{ name: string; type: string }>).filter((column) => column.type === 'TEXT').map((column) => column.name);
    expect(text).toEqual(['voice_session_id', 'request_id', 'ack_audible', 'speech_state']);
  });

  it('шаг 13 добавляет числовые колонки Decisions в voice_telemetry; повтор на базе с колонками не падает; текстовых полей не прибавилось', () => {
    const db = workDb();
    const columns = (db.prepare('PRAGMA table_info(voice_telemetry)').all() as Array<{ name: string; type: string }>);
    const added = columns.filter((column) => column.name.startsWith('decisions_'));
    expect(added.map((column) => [column.name, column.type])).toEqual([
      ['decisions_received', 'INTEGER'],
      ['decisions_rejected', 'INTEGER'],
      ['decisions_input_tokens', 'INTEGER'],
      ['decisions_fallback', 'INTEGER'],
    ]);
    expect(columns.filter((column) => column.type === 'TEXT').map((column) => column.name)).toEqual(['voice_session_id', 'request_id', 'ack_audible', 'speech_state']);
    const step = MIGRATIONS[12]!;
    expect(step.version).toBe(13);
    expect(() => step.up(db)).not.toThrow();
  });

  it('шаг 14 добавляет nullable context_json в assistant_jobs; повтор на базе с колонкой не падает', () => {
    const db = workDb();
    const column = (db.prepare('PRAGMA table_info(assistant_jobs)').all() as Array<{ name: string; type: string; notnull: number }>).find((row) => row.name === 'context_json');
    expect(column).toMatchObject({ type: 'TEXT', notnull: 0 });
    const step = MIGRATIONS[13]!;
    expect(step.version).toBe(14);
    expect(() => step.up(db)).not.toThrow();
  });

  it('шаг 15 добавляет nullable progress_json и result_state в assistant_cards; повтор на базе с колонками не падает', () => {
    const db = workDb();
    const columns = db.prepare('PRAGMA table_info(assistant_cards)').all() as Array<{ name: string; type: string; notnull: number }>;
    expect(columns.find((row) => row.name === 'progress_json')).toMatchObject({ type: 'TEXT', notnull: 0 });
    expect(columns.find((row) => row.name === 'result_state')).toMatchObject({ type: 'TEXT', notnull: 0 });
    const step = MIGRATIONS[14]!;
    expect(step.version).toBe(15);
    expect(() => step.up(db)).not.toThrow();
  });

  it('шаг 16 добавляет nullable result_json в assistant_cards; повтор на базе с колонкой не падает', () => {
    const db = workDb();
    const columns = db.prepare('PRAGMA table_info(assistant_cards)').all() as Array<{ name: string; type: string; notnull: number }>;
    expect(columns.find((row) => row.name === 'result_json')).toMatchObject({ type: 'TEXT', notnull: 0 });
    const step = MIGRATIONS[15]!;
    expect(step.version).toBe(16);
    expect(() => step.up(db)).not.toThrow();
  });

  it('шаг 17 создаёт agent_runs, agent_schedules и индекс agent_runs_schedule; повтор шага на готовой базе не падает', () => {
    const only17 = open(':memory:');
    try {
      runMigrations(only17, MIGRATIONS.slice(0, 17));
      const names = only17
        .prepare(`SELECT name FROM sqlite_master WHERE name LIKE 'agent_%' ORDER BY name`)
        .all()
        .map((row) => String(row['name']));
      expect(names).toEqual(['agent_runs', 'agent_runs_schedule', 'agent_schedules']);
    } finally {
      only17.close();
    }
    const db = workDb();
    const index = db.prepare(`PRAGMA index_info('agent_runs_schedule')`).all().map((row) => String(row['name']));
    expect(index).toEqual(['schedule_id', 'created_at']);
    const step = MIGRATIONS[16]!;
    expect(step.version).toBe(17);
    expect(() => step.up(db)).not.toThrow();
  });

  it('шаг 17: у строк agent_runs и agent_schedules работают значения по умолчанию, обязательные поля проверяются', () => {
    const db = workDb();
    db.prepare(
      `INSERT INTO agent_runs (id, agent, agent_hash, project_path, task, provider, trigger, state, max_minutes, created_at) VALUES ('r1', 'a', 'h', '/p', 't', 'claude', 'manual', 'queued', 10, '2026-12-07T00:00:00.000Z')`,
    ).run();
    expect(db.prepare(`SELECT summary, tool_calls, schedule_id, model, result_json, pid FROM agent_runs WHERE id = 'r1'`).get()).toEqual({
      summary: '',
      tool_calls: 0,
      schedule_id: null,
      model: null,
      result_json: null,
      pid: null,
    });
    expect(() => db.prepare(`INSERT INTO agent_runs (id) VALUES ('r2')`).run()).toThrow(/NOT NULL/);
    db.prepare(
      `INSERT INTO agent_schedules (id, agent, agent_hash, project_path, task, provider, every_minutes, max_minutes, state, next_due_at, expires_at, created_at, updated_at) VALUES ('s1', 'a', 'h', '/p', 't', 'claude', 60, 10, 'active', 'x', 'y', 'z', 'z')`,
    ).run();
    expect(db.prepare(`SELECT failures, pause_reason, model FROM agent_schedules WHERE id = 's1'`).get()).toEqual({ failures: 0, pause_reason: null, model: null });
    expect(() => db.prepare(`INSERT INTO agent_schedules (id) VALUES ('s2')`).run()).toThrow(/NOT NULL/);
  });

  it('шаг 18 создаёт board_dispatch, board_dispatch_starts, board_dispatch_clock и их индексы', () => {
    const db = workDb();
    const names = db
      .prepare(`SELECT name FROM sqlite_master WHERE name LIKE 'board_dispatch%' ORDER BY name`)
      .all()
      .map((row) => String(row['name']));
    expect(names).toEqual([
      'board_dispatch',
      'board_dispatch_card',
      'board_dispatch_clock',
      'board_dispatch_schedule',
      'board_dispatch_starts',
      'board_dispatch_starts_work',
      'board_dispatch_state',
    ]);
    const step = MIGRATIONS[17]!;
    expect(step.version).toBe(18);
    expect(() => step.up(db)).not.toThrow();
  });

  it('база версии 17 поднимается на один шаг: таблицы доски появляются пустыми, старые данные целы', () => {
    mkdirSync(home, { recursive: true });
    const db = open(path.join(home, 'v17.db'));
    try {
      runMigrations(db, MIGRATIONS.slice(0, 17));
      expect(version(db)).toBe(17);
      expect(tables(db)).not.toContain('board_dispatch');
      db.prepare(
        `INSERT INTO works (project_path, id, title, status, updated_at, work_json, extra_json) VALUES ('/p', 'w-0001', 'Work', 'active', '2026-12-07T00:00:00.000Z', '{}', '{}')`,
      ).run();
      runMigrations(db, MIGRATIONS.slice(0, 18));
      expect(version(db)).toBe(18);
      expect(tables(db)).toEqual(expect.arrayContaining(['board_dispatch', 'board_dispatch_starts', 'board_dispatch_clock']));
      expect(db.prepare('SELECT id FROM works').all()).toEqual([{ id: 'w-0001' }]);
      expect(db.prepare('SELECT COUNT(*) AS n FROM board_dispatch').get()).toEqual({ n: 0 });
    } finally {
      db.close();
    }
  });

  it('база с user_version 18, но без таблиц доски, получает их от SCHEMA_BOARD_DISPATCH (страховка хранилища)', () => {
    mkdirSync(home, { recursive: true });
    const db = open(path.join(home, 'v18-gap.db'));
    try {
      runMigrations(db, MIGRATIONS.slice(0, 17));
      db.exec('PRAGMA user_version = 18');
      runMigrations(db, MIGRATIONS.slice(0, 18));
      expect(tables(db)).not.toContain('board_dispatch');
      db.exec(SCHEMA_BOARD_DISPATCH);
      expect(tables(db)).toEqual(expect.arrayContaining(['board_dispatch', 'board_dispatch_starts', 'board_dispatch_clock']));
      expect(() => db.exec(SCHEMA_BOARD_DISPATCH)).not.toThrow();
    } finally {
      db.close();
    }
  });

  it('шаг 19 добавляет nullable schedule_id на пустой базе', () => {
    const db = workDb();
    expect(db.prepare('PRAGMA table_info(board_dispatch)').all()).toContainEqual(
      expect.objectContaining({ name: 'schedule_id', type: 'TEXT', notnull: 0 }),
    );
  });

  it('шаг 22 оставляет старое расписание таймером без привязки к работе', () => {
    const db = open(':memory:');
    try {
      runMigrations(db, MIGRATIONS.slice(0, 21));
      db.prepare(`
        INSERT INTO agent_schedules (id, agent, agent_hash, project_path, task, provider, every_minutes, max_minutes, state, next_due_at, expires_at, created_at, updated_at)
        VALUES ('legacy', 'reviewer', 'hash', '/project', 'Check', 'claude', 45, 10, 'active', '', '', '', '')
      `).run();
      runMigrations(db, MIGRATIONS.slice(0, 22));
      expect(version(db)).toBe(22);
      expect(db.prepare('SELECT * FROM agent_schedules WHERE id = ?').get('legacy')).toMatchObject({
        when_json: null, name: null, kind: 'timer', column_key: null, work_id: null, expires_days: 7, start_without_me: 0,
        every_minutes: 45, state: 'active',
      });
    } finally {
      db.close();
    }
  });

  it('свежая база содержит agent_runs.draft_text', () => {
    expect(workDb().prepare('PRAGMA table_info(agent_runs)').all()).toContainEqual(
      expect.objectContaining({ name: 'draft_text', type: 'TEXT', notnull: 0 }),
    );
  });

  it('шаг 23 добавляет nullable столбцы копии own на пустой базе', () => {
    const columns = workDb().prepare('PRAGMA table_info(board_dispatch)').all();
    for (const [name, type] of [['copy_path', 'TEXT'], ['copy_base', 'TEXT'], ['capture_at', 'TEXT'], ['branch', 'TEXT'], ['files_changed', 'INTEGER']]) {
      expect(columns).toContainEqual(expect.objectContaining({ name, type, notnull: 0 }));
    }
  });

  it('шаг 23 повторяем: база с поднятой версией без столбцов получает их от ensureBoardDispatchSchema, второй прогон не падает', () => {
    const db = open(':memory:');
    try {
      runMigrations(db, MIGRATIONS.slice(0, 22));
      db.exec('PRAGMA user_version = 23');
      runMigrations(db);
      const names = () => db.prepare('PRAGMA table_info(board_dispatch)').all().map((column) => column['name']);
      expect(names()).not.toContain('copy_path');
      ensureBoardDispatchSchema(db);
      expect(names()).toEqual(expect.arrayContaining(['copy_path', 'copy_base', 'capture_at', 'branch', 'files_changed']));
      expect(() => ensureBoardDispatchSchema(db)).not.toThrow();
      expect(() => MIGRATIONS[22]!.up(db)).not.toThrow();
    } finally {
      db.close();
    }
  });

  it('шаг 24 не выдаёт согласие старому расписанию со start_without_me', () => {
    const db = open(':memory:');
    try {
      runMigrations(db, MIGRATIONS.slice(0, 23));
      db.exec(`
        INSERT INTO agent_schedules (id, agent, agent_hash, project_path, task, provider, every_minutes, max_minutes, state, next_due_at, expires_at, created_at, updated_at, start_without_me)
        VALUES ('legacy', 'reviewer', 'hash', '/project', 'Check', 'claude', 45, 10, 'active', '', '', '', '', 1)
      `);
      expect(db.prepare('PRAGMA table_info(agent_schedules)').all()).not.toContainEqual(expect.objectContaining({ name: 'session_access' }));
      runMigrations(db);
      expect(version(db)).toBe(WORK_DB_SCHEMA_VERSION);
      expect(db.prepare('SELECT start_without_me, session_access FROM agent_schedules').get())
        .toEqual({ start_without_me: 1, session_access: null });
    } finally {
      db.close();
    }
  });

  it('база 0.43 (схема 18) поднимается до последней: строки запусков, расписаний и доски целы; повтор шагов 19–24 не падает', () => {
    const db = open(':memory:');
    try {
      runMigrations(db, MIGRATIONS.slice(0, 18));
      expect(version(db)).toBe(18);
      expect(db.prepare('PRAGMA table_info(board_dispatch)').all().map((column) => column['name']))
        .not.toContain('schedule_id');
      db.exec(`INSERT INTO board_dispatch (
        id, card_project_path, work_project_path, card_id, work_id, trigger, target_json, provider,
        worktree, state, start_at, created_at, updated_at
      ) VALUES ('bd1', '/p', '/p', 'b-001', 'w-0001', 'delegate', '{}', 'claude', 0, 'waiting',
        '2026-12-08T00:00:00Z', '2026-12-08T00:00:00Z', '2026-12-08T00:00:00Z')`);
      db.exec(`INSERT INTO agent_runs (id, agent, agent_hash, project_path, task, provider, trigger, state, max_minutes, created_at)
        VALUES ('r1', 'reviewer', 'hash', '/p', 'task', 'claude', 'manual', 'done', 10, '2026-12-08T00:00:00Z')`);
      db.exec(`INSERT INTO agent_schedules (id, agent, agent_hash, project_path, task, provider, every_minutes, max_minutes, state, next_due_at, expires_at, created_at, updated_at)
        VALUES ('s1', 'reviewer', 'hash', '/p', 'Check', 'claude', 45, 10, 'active', '', '', '', '')`);
      runMigrations(db);
      expect(version(db)).toBe(WORK_DB_SCHEMA_VERSION);
      expect(db.prepare('SELECT id, trigger, schedule_id, copy_path, copy_base, capture_at, branch, files_changed FROM board_dispatch').all())
        .toEqual([{ id: 'bd1', trigger: 'delegate', schedule_id: null, copy_path: null, copy_base: null, capture_at: null, branch: null, files_changed: null }]);
      expect(db.prepare('SELECT id, task, state, draft_text FROM agent_runs').all())
        .toEqual([{ id: 'r1', task: 'task', state: 'done', draft_text: null }]);
      expect(db.prepare('SELECT id, task, kind, work_id, every_minutes FROM agent_schedules').all())
        .toEqual([{ id: 's1', task: 'Check', kind: 'timer', work_id: null, every_minutes: 45 }]);
      for (const step of MIGRATIONS.slice(18)) expect(() => step.up(db), `шаг ${step.version}`).not.toThrow();
    } finally {
      db.close();
    }
  });

  it('шаг 20 сохраняет прежние запуски и добавляет nullable draft_text', () => {
    const db = open(':memory:');
    try {
      runMigrations(db, MIGRATIONS.slice(0, 19));
      db.exec(`INSERT INTO agent_runs (id, agent, agent_hash, project_path, task, provider, trigger, state, max_minutes, created_at)
        VALUES ('r1', 'reviewer', '', '/p', 'task', 'claude', 'manual', 'done', 10, '2026-12-08T00:00:00Z')`);
      runMigrations(db, MIGRATIONS.slice(0, 20));
      expect(version(db)).toBe(20);
      expect(db.prepare('SELECT agent, draft_text FROM agent_runs WHERE id = ?').get('r1'))
        .toEqual({ agent: 'reviewer', draft_text: null });
      expect(() => MIGRATIONS[19]!.up(db)).not.toThrow();
    } finally {
      db.close();
    }
  });

  it.each([18, 19])('база с user_version %i, но без таблиц агентов, поднимается до последней: шаг 20 создаёт их сам', (from) => {
    const db = open(':memory:');
    try {
      runMigrations(db, MIGRATIONS.slice(0, from));
      db.exec('DROP TABLE agent_runs; DROP TABLE agent_schedules;');
      runMigrations(db);
      expect(version(db)).toBe(WORK_DB_SCHEMA_VERSION);
      const names = db.prepare(`SELECT name FROM sqlite_master WHERE name LIKE 'agent_%' ORDER BY name`).all().map((row) => row['name']);
      expect(names).toEqual(['agent_changes', 'agent_changes_state', 'agent_run_steps', 'agent_runs', 'agent_runs_schedule', 'agent_schedules']);
      expect(db.prepare('PRAGMA table_info(agent_runs)').all().map((column) => column['name'])).toContain('draft_text');
    } finally {
      db.close();
    }
  });

  describe('журнал шагов запуска', () => {
    const insertRun = (db: ReturnType<typeof workDb>, id: string): void => {
      db.prepare(`INSERT INTO agent_runs (id, agent, agent_hash, project_path, task, provider, trigger, state, max_minutes, created_at)
        VALUES (?, 'reviewer', '', '/p', 'task', 'claude', 'manual', 'running', 10, '2026-12-08T00:00:00Z')`).run(id);
    };

    it('обрезает вход, выход и заметку по байтам UTF-8, не разрывая символ', () => {
      const db = workDb();
      insertRun(db, 'r1');
      let now = 1000;
      const steps = createRunStepsStore(db, () => now);
      const input = 'a'.repeat(1014);
      const output = 'b'.repeat(2045);
      const note = 'c'.repeat(1020);
      const seq = steps.beginTool('r1', 'read_file', { path: input + '🙂' });
      expect(steps.listSteps('r1')).toEqual([{
        seq: 1, kind: 'tool', tool: 'read_file', ok: null, input: '{"path":"' + input,
        output: null, startedAt: 1000, durationMs: null,
      }]);
      now = 1035;
      steps.endTool('r1', seq, false, output + '🙂');
      steps.addNote('r1', note + '🙂x');
      const [tool, storedNote] = steps.listSteps('r1');
      expect(tool).toMatchObject({ seq: 1, ok: false, output, durationMs: 35 });
      expect(storedNote).toMatchObject({ seq: 2, kind: 'note', output: note + '🙂' });
      expect(Buffer.byteLength(storedNote!.output!, 'utf8')).toBe(1024);
    });

    it('выдаёт общий seq двум писателям и читает только шаги после курсора', () => {
      const db = workDb();
      insertRun(db, 'r1');
      insertRun(db, 'r2');
      const secondDb = open(path.join(home, WORK_DB_FILE));
      try {
        const first = createRunStepsStore(db);
        const second = createRunStepsStore(secondDb);
        expect(first.beginTool('r1', 'read_file', { path: 'one' })).toBe(1);
        expect(second.addNote('r1', 'two')).toBe(2);
        expect(first.beginTool('r1', 'list_files')).toBe(3);
        expect(second.beginTool('r2', 'read_file')).toBe(1);
        second.endTool('r1', 3, true, 'done');
        expect(first.listSteps('r1').map((step) => step.seq)).toEqual([1, 2, 3]);
        expect(second.listSteps('r1', 2)).toEqual([
          expect.objectContaining({ seq: 3, tool: 'list_files', input: null, ok: true, output: 'done' }),
        ]);
        expect(first.listSteps('r1', 3)).toEqual([]);
        expect(first.listSteps('r2').map((step) => step.seq)).toEqual([1]);
      } finally {
        secondDb.close();
      }
    });

    it('ограничивает только заметки и не пропускает номер при отказе', () => {
      const db = workDb();
      insertRun(db, 'r1');
      insertRun(db, 'r2');
      const steps = createRunStepsStore(db);
      for (let i = 1; i <= 50; i++) expect(steps.addNote('r1', String(i))).toBe(i);
      expect(steps.addNote('r1', 'лишняя')).toBeNull();
      expect(steps.beginTool('r1', 'list_files')).toBe(51);
      expect(steps.listSteps('r1').filter((step) => step.kind === 'note')).toHaveLength(50);
      expect(steps.addNote('r2', 'другой запуск')).toBe(1);
    });

    it('база с последней user_version без agent_run_steps: хранилище создаёт таблицу при открытии, шаг пишется', () => {
      workDb().exec('DROP TABLE agent_run_steps');
      closeWorkDb();
      const db = workDb();
      expect(pragma('user_version')).toBe(WORK_DB_SCHEMA_VERSION);
      insertRun(db, 'r1');
      const steps = createRunStepsStore(db);
      expect(steps.addNote('r1', 'written')).toBe(1);
      expect(steps.listSteps('r1')).toEqual([expect.objectContaining({ output: 'written' })]);
    });

    it('шаг 21 сохраняет запуски версии 20 и удаляет только шаги удалённого запуска', () => {
      const db = open(':memory:');
      try {
        db.exec('PRAGMA foreign_keys = ON');
        runMigrations(db, MIGRATIONS.slice(0, 20));
        insertRun(db, 'r1');
        insertRun(db, 'r2');
        expect(tables(db)).not.toContain('agent_run_steps');
        runMigrations(db);
        expect(version(db)).toBe(WORK_DB_SCHEMA_VERSION);
        const steps = createRunStepsStore(db);
        steps.beginTool('r1', 'read_file');
        steps.addNote('r1', 'note');
        steps.addNote('r2', 'keep');
        expect(steps.listSteps('r1')).toHaveLength(2);
        db.prepare('DELETE FROM agent_runs WHERE id = ?').run('r1');
        expect(steps.listSteps('r1')).toEqual([]);
        expect(steps.listSteps('r2')).toEqual([expect.objectContaining({ output: 'keep' })]);
        expect(() => steps.addNote('r1', 'orphan')).toThrow(/FOREIGN KEY/);
      } finally {
        db.close();
      }
    });
  });

  it('база версии 16 поднимается до последней: старые данные целы, таблицы запусков пусты', () => {
    mkdirSync(home, { recursive: true });
    const db = open(path.join(home, 'v16.db'));
    try {
      runMigrations(db, MIGRATIONS.slice(0, 16));
      expect(version(db)).toBe(16);
      expect(tables(db)).not.toContain('agent_runs');
      db.prepare(
        `INSERT INTO works (project_path, id, title, status, updated_at, work_json, extra_json) VALUES ('/p', 'w-0001', 'Work', 'active', '2026-12-07T00:00:00.000Z', '{}', '{}')`,
      ).run();
      runMigrations(db);
      expect(version(db)).toBe(WORK_DB_SCHEMA_VERSION);
      expect(tables(db)).toEqual(expect.arrayContaining(['agent_runs', 'agent_schedules']));
      expect(db.prepare('SELECT id FROM works').all()).toEqual([{ id: 'w-0001' }]);
      expect(db.prepare('SELECT COUNT(*) AS n FROM agent_runs').get()).toEqual({ n: 0 });
    } finally {
      db.close();
    }
  });

  it('база версии 14 поднимается до последней: строки карточек целы, новые столбцы пусты', () => {
    mkdirSync(home, { recursive: true });
    const db = open(path.join(home, 'v14.db'));
    try {
      runMigrations(db, MIGRATIONS.slice(0, 14));
      db.prepare(
        `INSERT INTO assistant_cards (proposal_id, kind, view_json, payload_json, source, state, revision, expires_at, created_at, decided_at, decided_via, outcome) VALUES ('p1', 'message', '{}', '{}', 'island', 'decided', 2, 100, 1, 5, 'island', 'sent')`,
      ).run();
      runMigrations(db);
      expect(version(db)).toBe(WORK_DB_SCHEMA_VERSION);
      expect(db.prepare("SELECT state, outcome, progress_json, result_json, result_state FROM assistant_cards WHERE proposal_id = 'p1'").get()).toEqual({ state: 'decided', outcome: 'sent', progress_json: null, result_json: null, result_state: null });
    } finally {
      db.close();
    }
  });

  it('база версии 15 (её уже открывал прежний код) поднимается до последней через runMigrations: обычные и автономные строки целы, повторное открытие ничего не меняет', () => {
    mkdirSync(home, { recursive: true });
    const file = path.join(home, 'v15.db');
    const db = open(file);
    runMigrations(db, MIGRATIONS.slice(0, 15));
    expect(version(db)).toBe(15);
    expect(db.prepare('PRAGMA table_info(assistant_cards)').all().some((column) => column['name'] === 'result_json')).toBe(false);
    const insert = db.prepare(
      `INSERT INTO assistant_cards (proposal_id, kind, view_json, payload_json, source, state, revision, expires_at, created_at, decided_at, decided_via, outcome, progress_json, result_state) VALUES (?, 'message', '{}', '{}', 'island', 'decided', 2, 100, 1, 5, ?, ?, ?, ?)`,
    );
    insert.run('p1', 'island', 'sent', null, null);
    insert.run('p2', 'auto', 'done', '{"steps":1,"started":[1],"confirmed":[1]}', 'pending');
    runMigrations(db);
    expect(version(db)).toBe(WORK_DB_SCHEMA_VERSION);
    const select = 'SELECT proposal_id, decided_via, outcome, progress_json, result_json, result_state FROM assistant_cards ORDER BY proposal_id';
    const after = db.prepare(select).all();
    expect(after).toEqual([
      { proposal_id: 'p1', decided_via: 'island', outcome: 'sent', progress_json: null, result_json: null, result_state: null },
      { proposal_id: 'p2', decided_via: 'auto', outcome: 'done', progress_json: '{"steps":1,"started":[1],"confirmed":[1]}', result_json: null, result_state: 'pending' },
    ]);
    db.close();
    const again = open(file);
    try {
      runMigrations(again);
      expect(version(again)).toBe(WORK_DB_SCHEMA_VERSION);
      expect(again.prepare(select).all()).toEqual(after);
    } finally {
      again.close();
    }
  });

  it('база версии 12 поднимается до 13 с сохранением строк voice_telemetry', () => {
    mkdirSync(home, { recursive: true });
    const db = open(path.join(home, 'v12.db'));
    try {
      runMigrations(db, MIGRATIONS.slice(0, 12));
      db.prepare("INSERT INTO voice_telemetry (voice_session_id, request_id, at, interrupts) VALUES ('vs-1', '', 5, 2)").run();
      runMigrations(db);
      expect(version(db)).toBe(WORK_DB_SCHEMA_VERSION);
      expect(db.prepare("SELECT interrupts, decisions_received, decisions_fallback FROM voice_telemetry WHERE voice_session_id = 'vs-1'").get()).toEqual({ interrupts: 2, decisions_received: null, decisions_fallback: null });
    } finally {
      db.close();
    }
  });

  it('база версии 11 поднимается до последней: появляется voice_telemetry', () => {
    mkdirSync(home, { recursive: true });
    const db = open(path.join(home, 'v11.db'));
    try {
      runMigrations(db, MIGRATIONS.slice(0, 11));
      expect(tables(db)).not.toContain('voice_telemetry');
      runMigrations(db);
      expect(version(db)).toBe(WORK_DB_SCHEMA_VERSION);
      expect(tables(db)).toContain('voice_telemetry');
    } finally {
      db.close();
    }
  });

  it('сбой внутри шага не меняет user_version и не оставляет частичного состояния', () => {
    mkdirSync(home, { recursive: true });
    const db = open(path.join(home, 'failing.db'));
    try {
      runMigrations(db, MIGRATIONS.slice(0, 2));
      const before = tables(db);
      const failing = {
        version: 3,
        up: (handle: Db): void => {
          handle.exec('CREATE TABLE half_done (id INTEGER)');
          throw new Error('boom');
        },
      };

      expect(() => runMigrations(db, [...MIGRATIONS.slice(0, 2), failing])).toThrow('boom');

      expect(version(db)).toBe(2);
      expect(tables(db)).toEqual(before);
      // Транзакция закрыта: следующий шаг проходит с этой же базой.
      runMigrations(db);
      expect(version(db)).toBe(WORK_DB_SCHEMA_VERSION);
    } finally {
      db.close();
    }
  });

  it('база новее кода: открытие не пишет в схему (ни индекс, ни версию)', () => {
    insertWork('w-0001');
    workDb().exec('DROP INDEX messages_sender');
    closeWorkDb();
    const raw = open(path.join(home, WORK_DB_FILE));
    raw.exec(`PRAGMA user_version = ${WORK_DB_SCHEMA_VERSION + 5}`);
    raw.close();

    const db = workDb();
    expect(pragma('user_version')).toBe(WORK_DB_SCHEMA_VERSION + 5);
    expect(db.prepare(`SELECT name FROM sqlite_master WHERE name = 'messages_sender'`).all()).toEqual([]);
    expect(db.prepare('SELECT id FROM works').all()).toEqual([{ id: 'w-0001' }]);
  });

  it('второй handle при записи ждёт замок в пределах BUSY_TIMEOUT_MS и не портит данные', async () => {
    insertWork('w-0001');
    closeWorkDb();
    const file = path.join(home, WORK_DB_FILE);
    // Версия на шаг ниже текущей: у базы текущей версии быстрый путь замок записи не берёт и ждать было бы нечего.
    const old = open(file);
    old.exec(`PRAGMA user_version = ${WORK_DB_SCHEMA_VERSION - 1}`);
    old.close();
    const holdMs = 600;
    // Замок держит отдельный процесс: node:sqlite синхронный, в одном потоке ожидание не отпустило бы замок.
    const child = spawn(
      process.execPath,
      [
        '-e',
        `const {DatabaseSync}=require('node:sqlite');const db=new DatabaseSync(process.argv[1]);
         db.exec('BEGIN IMMEDIATE');db.exec("UPDATE works SET title='Held'");
         process.stdout.write('ready\\n');
         setTimeout(()=>{db.exec('COMMIT');db.close();},${holdMs});`,
        file,
      ],
      { stdio: ['ignore', 'pipe', 'inherit'] },
    );
    try {
      await new Promise<void>((resolve, reject) => {
        child.once('error', reject);
        child.once('exit', (code) => reject(new Error(`holder exited early: ${code}`)));
        child.stdout.once('data', () => resolve());
      });
      const started = Date.now();
      const db = workDb(); // BEGIN IMMEDIATE в шаге упирается в BUSY и ждёт до busy_timeout
      const waited = Date.now() - started;

      expect(waited).toBeGreaterThanOrEqual(holdMs / 6);
      expect(waited).toBeLessThan(BUSY_TIMEOUT_MS);
      expect(pragma('user_version')).toBe(WORK_DB_SCHEMA_VERSION);
      expect(db.prepare('SELECT id, title FROM works').all()).toEqual([{ id: 'w-0001', title: 'Held' }]);
      expect(db.prepare('PRAGMA integrity_check').get()).toEqual({ integrity_check: 'ok' });
    } finally {
      child.kill();
    }
  });
});

it('шаг 25 обновляет настоящую схему 24 без потери карт и связывает гостя с entries/session', () => {
  const { DatabaseSync } = createRequire(import.meta.url)('node:sqlite') as typeof import('node:sqlite');
  const db = new DatabaseSync(':memory:');
  try {
    db.exec('PRAGMA foreign_keys = ON');
    runMigrations(db, MIGRATIONS.filter(step => step.version <= 24));
    db.exec(`INSERT INTO works(project_path,id,title,status,updated_at,work_json,extra_json) VALUES('/synthetic','w-01','Test','active','','{}','{}');
      INSERT INTO entries VALUES('/synthetic','w-01','session','s-01',0,'{}');`);
    runMigrations(db);
    db.exec(`INSERT INTO guest_sessions(instance_id,project_path,work_id,session_id) VALUES('instance','/synthetic','w-01','s-01');`);
    expect(db.prepare('SELECT json FROM entries').get()!['json']).toBe('{"guest":{"state":"prepared"}}');
    expect(db.prepare('SELECT title FROM works').get()!['title']).toBe('Test');
    db.exec(`UPDATE entries SET ord = 1 WHERE key = 's-01'`);
    expect(db.prepare('SELECT count(*) n FROM guest_sessions').get()!['n']).toBe(1);
    db.exec(`DELETE FROM entries WHERE key = 's-01'`);
    expect(db.prepare('SELECT count(*) n FROM guest_sessions').get()!['n']).toBe(0);
    runMigrations(db);
    expect(db.prepare('PRAGMA user_version').get()!['user_version']).toBe(WORK_DB_SCHEMA_VERSION);
  } finally { db.close(); }
});

it('шаг 26 сохраняет сообщения схемы 25 и восстанавливает их видимость по границам', () => {
  const { DatabaseSync } = createRequire(import.meta.url)('node:sqlite') as typeof import('node:sqlite');
  const db = new DatabaseSync(':memory:');
  try {
    runMigrations(db, MIGRATIONS.filter(step => step.version <= 25));
    db.exec(`INSERT INTO works(project_path,id,title,status,updated_at,work_json,extra_json) VALUES('/synthetic','w-01','Test','active','','{}','{}');
      INSERT INTO entries VALUES('/synthetic','w-01','session','s-01',0,'{}');
      INSERT INTO guest_sessions(instance_id,project_path,work_id,session_id,state,shared_seq,closed_seq,next_seq) VALUES('instance','/synthetic','w-01','s-01','revoked',2,4,5);`);
    for (let seq = 1; seq <= 4; seq++) db.prepare(`INSERT INTO guest_messages VALUES('instance',?,?,'owner',?,'{"kind":"owner","name":"Owner"}','text','[]',NULL,'none')`).run(seq, `id-${seq}`, `client-${seq}`);
    runMigrations(db);
    expect(db.prepare('SELECT seq,is_public FROM guest_messages ORDER BY seq').all()).toEqual([
      { seq: 1, is_public: 0 }, { seq: 2, is_public: 1 }, { seq: 3, is_public: 1 }, { seq: 4, is_public: 0 },
    ]);
    expect(db.prepare('SELECT * FROM guest_turns').all()).toEqual([]);
    runMigrations(db);
    expect(db.prepare('PRAGMA user_version').get()!['user_version']).toBe(WORK_DB_SCHEMA_VERSION);
  } finally { db.close(); }
});

it('шаг 31 ставит признак общего браузера живым ссылкам, созданным раньше, и триггеры, что у новой базы', () => {
  const { DatabaseSync } = createRequire(import.meta.url)('node:sqlite') as typeof import('node:sqlite');
  const db = new DatabaseSync(':memory:');
  const fresh = new DatabaseSync(':memory:');
  try {
    runMigrations(db, MIGRATIONS.filter(step => step.version <= 30));
    db.exec(`INSERT INTO works(project_path,id,title,status,updated_at,work_json,extra_json) VALUES('/synthetic','w-01','Test','active','','{}','{}');
      INSERT INTO works(project_path,id,title,status,updated_at,work_json,extra_json) VALUES('/synthetic','w-02','Test','active','','{}','{}');
      INSERT INTO entries VALUES('/synthetic','w-01','session','s-01',0,'{}');
      INSERT INTO entries VALUES('/synthetic','w-01','session','s-02',1,'{}');
      INSERT INTO entries VALUES('/synthetic','w-02','session','s-01',0,'{}');`);
    const link = db.prepare(`INSERT INTO session_links(link_id, route_id, project_path, work_id, session_id, rights, max_people, expires_at, browser, web_origin, access_epoch, state)
      VALUES (?, ?, '/synthetic', ?, ?, 'write', 1, 1, ?, '', '', ?)`);
    link.run('shared', 'r1', 'w-01', 's-01', '{}', 'on');
    link.run('plain', 'r2', 'w-01', 's-02', null, 'on');
    link.run('ended', 'r3', 'w-02', 's-01', '{}', 'off');
    const versions = () => db.prepare('SELECT version FROM works ORDER BY id').all().map(row => Number(row['version']));
    const before = versions();
    runMigrations(db);
    const marks = () => db.prepare(`SELECT json_extract(json, '$.sharedBrowser') AS mark FROM entries ORDER BY work_id, key`).all().map(row => row['mark']);
    expect(marks()).toEqual(['shared', null, null]);
    expect(versions()).toEqual([before[0]! + 1, before[1]]);
    db.exec(`UPDATE session_links SET state = 'off' WHERE link_id = 'shared'`);
    expect(marks()).toEqual([null, null, null]);

    runMigrations(fresh);
    const triggers = (of: typeof db) => of.prepare(`SELECT name, sql FROM sqlite_master WHERE type = 'trigger' AND tbl_name = 'session_links' ORDER BY name`).all();
    expect(triggers(db)).toEqual(triggers(fresh));
    expect(triggers(db).map(row => row['name'])).toContain('session_link_browser_change');
  } finally { db.close(); fresh.close(); }
});

it('шаги 33–35 с версии 31 и 32: таблицы задач совпадают с новой базой, проекты остаются в файлах, повтор шагов безопасен', () => {
  const { DatabaseSync } = createRequire(import.meta.url)('node:sqlite') as typeof import('node:sqlite');
  const schema = (db: InstanceType<typeof DatabaseSync>) => db.prepare("SELECT name, sql FROM sqlite_master WHERE name LIKE 'task%' ORDER BY name").all();
  const fresh = new DatabaseSync(':memory:');
  try {
    runMigrations(fresh);
    for (const from of [31, 32]) {
      const db = new DatabaseSync(':memory:');
      try {
        runMigrations(db, MIGRATIONS.filter(step => step.version <= from));
        db.exec(`INSERT INTO works(project_path,id,title,status,updated_at,work_json,extra_json) VALUES('/synthetic','w-01','Test','active','','{}','{}')`);
        if (from === 32) db.exec(`INSERT INTO task_projects(id,path,created_at,journal_seq) VALUES('p-1','/synthetic','',4);
          INSERT INTO task_numbers(project_id,number,task_id) VALUES('p-1','b-007','t-7');`);
        runMigrations(db);
        db.exec('PRAGMA user_version = 32');
        runMigrations(db);

        expect(schema(db)).toEqual(schema(fresh));
        expect(db.prepare('PRAGMA user_version').get()!['user_version']).toBe(WORK_DB_SCHEMA_VERSION);
        expect(db.prepare('SELECT title FROM works').all()).toEqual([{ title: 'Test' }]);
        expect(db.prepare('SELECT id, mode, kind, generation, journal_seq FROM task_projects').all())
          .toEqual(from === 32 ? [{ id: 'p-1', mode: 'files', kind: 'project', generation: 0, journal_seq: 4 }] : []);
        expect(db.prepare('SELECT number, task_id, moved_to FROM task_numbers').all())
          .toEqual(from === 32 ? [{ number: 'b-007', task_id: 't-7', moved_to: null }] : []);
      } finally { db.close(); }
    }
  } finally { fresh.close(); }
});

it('шаг 39 с версии 36: версии порядка целы, лимитов и видов нет; повтор шага безопасен', () => {
  const { DatabaseSync } = createRequire(import.meta.url)('node:sqlite') as typeof import('node:sqlite');
  const db = new DatabaseSync(':memory:');
  try {
    runMigrations(db, MIGRATIONS.filter((step) => step.version <= 36));
    db.exec(`INSERT INTO task_projects(id,path,created_at,journal_seq) VALUES('p-1','/synthetic','',4);
      INSERT INTO task_columns(project_id,board_column,order_version) VALUES('p-1','done',7);`);
    runMigrations(db);
    db.exec('PRAGMA user_version = 38');
    runMigrations(db);
    expect(db.prepare('SELECT * FROM task_columns').all()).toEqual([{ project_id: 'p-1', board_column: 'done', order_version: 7, soft_limit: null }]);
    expect(db.prepare('SELECT * FROM task_views').all()).toEqual([]);
  } finally { db.close(); }
});

it('шаг 40 с версии 39 и повтор: пояс компьютера и порог у прежних проектов, документы целы, один идущий цикл', () => {
  const { DatabaseSync } = createRequire(import.meta.url)('node:sqlite') as typeof import('node:sqlite');
  const schema = (db: InstanceType<typeof DatabaseSync>) => db.prepare(`SELECT name, sql FROM sqlite_master
    WHERE name LIKE 'task%' OR name LIKE 'goal%' OR name LIKE 'cycle%' OR name LIKE 'document%' ORDER BY name`).all();
  const [db, fresh] = [new DatabaseSync(':memory:'), new DatabaseSync(':memory:')];
  try {
    runMigrations(fresh);
    runMigrations(db, MIGRATIONS.filter((step) => step.version <= 39));
    db.exec(`INSERT INTO task_projects(id,path,created_at) VALUES('p-1','/synthetic','');
      INSERT INTO task_numbers(project_id,number,task_id) VALUES('p-1','b-001','t-1');
      INSERT INTO tasks(id,project_id,number,title,description,priority,board_column,position,criteria_version,version,updated_at)
        VALUES('t-1','p-1','b-001','T','','none','backlog',1,1,1,'');
      INSERT INTO document_links(id,project_id,task_id,position,kind,path,created_at) VALUES('d-1','p-1','t-1',1,'project','a.md','');`);
    runMigrations(db);
    db.exec("UPDATE task_projects SET time_zone = 'Asia/Tokyo', stall_hours = 24; PRAGMA user_version = 39");
    runMigrations(db);
    expect(schema(db)).toEqual(schema(fresh));
    expect(db.prepare('SELECT time_zone, stall_hours FROM task_projects').all()).toEqual([{ time_zone: 'Asia/Tokyo', stall_hours: 24 }]);
    expect(db.prepare('SELECT id, task_id, goal_id FROM document_links').all()).toEqual([{ id: 'd-1', task_id: 't-1', goal_id: null }]);
    expect(() => db.exec('UPDATE task_projects SET stall_hours = 721')).toThrow('CHECK');

    const cycle = (id: string, state: string, end = '2026-12-27') => db.prepare(`INSERT INTO cycles(id,project_id,name,purpose,start_date,end_date,state,version,created_at,updated_at)
      VALUES(?,'p-1','C','','2026-12-21',?,?,1,'','')`).run(id, end, state);
    cycle('c-1', 'active');
    cycle('c-2', 'planned');
    expect(() => cycle('c-3', 'active')).toThrow('UNIQUE');
    expect(() => cycle('c-4', 'planned', '2026-12-20')).toThrow('CHECK');
  } finally { db.close(); fresh.close(); }
});

it('шаг 40 записывает пояс компьютера проектам, у которых его нет', () => {
  const { DatabaseSync } = createRequire(import.meta.url)('node:sqlite') as typeof import('node:sqlite');
  const db = new DatabaseSync(':memory:');
  try {
    runMigrations(db, MIGRATIONS.filter((step) => step.version <= 39));
    db.exec("INSERT INTO task_projects(id,path,created_at) VALUES('p-1','/synthetic','')");
    runMigrations(db);
    expect(db.prepare('SELECT time_zone, stall_hours FROM task_projects').all())
      .toEqual([{ time_zone: Intl.DateTimeFormat().resolvedOptions().timeZone, stall_hours: 72 }]);
  } finally { db.close(); }
});

it('непонятный `TZ` не мешает открыть базу: пояс проекта — UTC', () => {
  const { DatabaseSync } = createRequire(import.meta.url)('node:sqlite') as typeof import('node:sqlite');
  const db = new DatabaseSync(':memory:');
  vi.stubEnv('TZ', 'nowhere');
  try {
    runMigrations(db, MIGRATIONS.filter((step) => step.version <= 39));
    db.exec("INSERT INTO task_projects(id,path,created_at) VALUES('p-1','/synthetic','')");
    runMigrations(db);
    expect(db.prepare('SELECT time_zone FROM task_projects').get()).toEqual({ time_zone: 'UTC' });
  } finally { vi.unstubAllEnvs(); db.close(); }
});

describe('флоу (шаг 36)', () => {
  type Db = import('node:sqlite').DatabaseSync;
  const memory = (): Db => {
    const { DatabaseSync } = createRequire(import.meta.url)('node:sqlite') as typeof import('node:sqlite');
    return new DatabaseSync(':memory:');
  };
  const AT = '2026-12-25T10:00:00.000Z';
  /** Строка по именам столбцов. */
  const insert = (db: Db, table: string, row: Record<string, string | number | null>): void => {
    const names = Object.keys(row);
    db.prepare(`INSERT INTO ${table} (${names.join(', ')}) VALUES (${names.map(() => '?').join(', ')})`).run(...Object.values(row));
  };
  const card = (db: Db, id: string, number: string): void => {
    insert(db, 'task_numbers', { project_id: 'p', number, task_id: id });
    insert(db, 'tasks', { id, project_id: 'p', number, title: id, description: '', priority: 'none', board_column: 'in-progress', position: 1, criteria_version: 1, version: 1, updated_at: AT });
  };
  const run = { project_id: 'p', initiator: 'human', round: 1, generation: 1, created_at: AT };
  /** База этапа 5: карточка у сессии, карточка в очереди и ждущая доставка. */
  const stage5 = (): Db => {
    const db = memory();
    runMigrations(db, MIGRATIONS.slice(0, 35));
    insert(db, 'task_projects', { id: 'p', path: '/p', created_at: AT, mode: 'db' });
    for (const [id, number] of [['t1', 'b-001'], ['t2', 'b-002'], ['t3', 'b-003']] as const) card(db, id, number);
    insert(db, 'task_runs', { ...run, id: 'r1', task_id: 't1', kind: 'session', work_project_path: '/p', owner: 'w-01/s-01', state: 'working' });
    insert(db, 'task_runs', { ...run, id: 'r2', task_id: 't2', kind: 'room', state: 'queued' });
    insert(db, 'task_commands', { id: 'c1', project_id: 'p', caller: 'human', command_id: 'c1', fingerprint: 'f', result_json: '{}', at: AT });
    insert(db, 'task_outbox', { project_id: 'p', effect_key: 'e1', command_id: 'c1', target: 'w-01/s-01', payload_json: '{}', created_at: AT });
    return db;
  };
  const attempt = { project_id: 'p', task_id: 't3', round: 1, number: 1, brief: 'Do it', criteria_version: 1, agent: 'developer',
    provider: 'any', permission_mode: 'ask', created_at: AT, updated_at: AT };
  /** База с флоу на третьей карточке: разбор сдан, разработка идёт. */
  const flow = (): Db => {
    const db = stage5();
    runMigrations(db);
    insert(db, 'task_runs', { ...run, id: 'f1', task_id: 't3', kind: 'flow', state: 'working' });
    insert(db, 'task_attempts', { ...attempt, id: 'parse1', stage: 'parse', start_key: 'k0', state: 'finished', ended_at: AT });
    insert(db, 'task_attempts', { ...attempt, id: 'dev1', run_id: 'f1', stage: 'develop', start_key: 'k1', state: 'running' });
    return db;
  };

  it('база этапа 5 с данными: назначения и доставка целы, новые столбцы пусты, повтор шага ничего не меняет', () => {
    const db = stage5();
    const rows = (table: string): Record<string, unknown>[] => db.prepare(`SELECT * FROM ${table} ORDER BY rowid`).all().map((row) => ({ ...row }));
    const before = { runs: rows('task_runs'), outbox: rows('task_outbox'), tasks: rows('tasks') };
    runMigrations(db);

    const empty = { route: null, wait_reason: null, wait_json: null, queue_seq: null, head_sha: null, branch: null, branch_sha: null, stages_json: null, previous_run_id: null };
    expect(rows('task_runs')).toEqual(before.runs.map((row) => ({ ...row, ...empty })));
    expect(rows('task_outbox')).toEqual(before.outbox.map((row) => ({ ...row, receipt_json: null })));
    expect(rows('tasks')).toEqual(before.tasks);

    const schema = (): unknown => db.prepare('SELECT type, name, sql FROM sqlite_master ORDER BY name').all();
    const once = schema();
    MIGRATIONS[35]!.up(db);
    expect(schema()).toEqual(once);
    expect(rows('task_runs')).toHaveLength(2);
    db.close();
  });

  it('у запуска одна активная попытка, у задачи один идущий разбор; недоказанный исход место не отдаёт', () => {
    const db = flow();
    const dev2 = { ...attempt, id: 'dev2', run_id: 'f1', stage: 'develop', number: 2, start_key: 'k2', state: 'reserved' };
    expect(() => insert(db, 'task_attempts', dev2)).toThrow(/UNIQUE.*run_id/);
    for (const state of ['unknown', 'interrupted', 'not-submitted']) {
      db.prepare("UPDATE task_attempts SET state = ? WHERE id = 'dev1'").run(state);
      expect(() => insert(db, 'task_attempts', dev2), state).toThrow(/UNIQUE.*run_id/);
    }
    // Закрыть можно только доказанный исход, а завершённая попытка обязана быть закрыта.
    expect(() => db.prepare("UPDATE task_attempts SET state = 'unknown', ended_at = ? WHERE id = 'dev1'").run(AT)).toThrow(/CHECK/);
    expect(() => db.exec("UPDATE task_attempts SET state = 'finished' WHERE id = 'dev1'")).toThrow(/CHECK/);
    expect(() => db.exec("UPDATE task_attempts SET state = 'bogus' WHERE id = 'dev1'")).toThrow(/CHECK/);
    db.prepare("UPDATE task_attempts SET state = 'interrupted', ended_at = ? WHERE id = 'dev1'").run(AT);
    insert(db, 'task_attempts', dev2);

    const parse = { ...attempt, stage: 'parse', state: 'running' };
    insert(db, 'task_attempts', { ...parse, id: 'parse2', number: 2, start_key: 'k3' });
    expect(() => insert(db, 'task_attempts', { ...parse, id: 'parse3', number: 3, start_key: 'k4' })).toThrow(/UNIQUE.*task_id/);
    db.close();
  });

  it('повтор старта не создаёт попытку: ключ старта, номер и сессия единственны; разбор не привязан к запуску', () => {
    const db = flow();
    db.prepare("UPDATE task_attempts SET state = 'finished', ended_at = ?, work_id = 'w-09', session_id = 's-01' WHERE id = 'dev1'").run(AT);
    const next = { ...attempt, id: 'dev2', run_id: 'f1', stage: 'develop', number: 2, start_key: 'k2', state: 'reserved' };
    expect(() => insert(db, 'task_attempts', { ...next, start_key: 'k1' })).toThrow(/UNIQUE.*start_key/);
    expect(() => insert(db, 'task_attempts', { ...next, number: 1 })).toThrow(/UNIQUE.*number/);
    expect(() => insert(db, 'task_attempts', { ...next, work_id: 'w-09', session_id: 's-01' })).toThrow(/UNIQUE.*session_id/);
    expect(() => insert(db, 'task_attempts', { ...next, stage: 'parse' })).toThrow(/CHECK/);
    expect(() => insert(db, 'task_attempts', { ...next, run_id: null })).toThrow(/CHECK/);
    expect(() => insert(db, 'task_attempts', { ...next, run_id: 'r1' }), 'запуск другой задачи').toThrow(/FOREIGN KEY/);
    db.close();
  });

  it('у задачи одно предложение и один действующий разбор, у попытки одна сдача и один вердикт на критерий', () => {
    const db = flow();
    const proposal = { task_id: 't3', project_id: 'p', version: 1, state: 'parsing', created_at: AT, updated_at: AT };
    expect(() => insert(db, 'flow_proposals', proposal)).toThrow(/CHECK/);
    insert(db, 'flow_proposals', { ...proposal, attempt_id: 'parse1' });
    expect(() => insert(db, 'flow_proposals', { ...proposal, attempt_id: 'parse1' })).toThrow(/UNIQUE/);
    expect(() => insert(db, 'flow_proposals', { ...proposal, task_id: 't1', attempt_id: 'parse1' }), 'разбор другой задачи').toThrow(/FOREIGN KEY/);

    const result = { attempt_id: 'dev1', project_id: 'p', task_id: 't3', artifacts_json: '[]', source: 'task_submit', submitted_at: AT };
    insert(db, 'task_criteria', { id: 'cr1', project_id: 'p', task_id: 't3', position: 1, text: 'Works', author: 'human', since_version: 1, created_at: AT, updated_at: AT });
    const check = { attempt_id: 'dev1', criterion_id: 'cr1', project_id: 'p', task_id: 't3', stage: 'develop', code_sha: 'abc', criteria_version: 1, verdict: 'pass', at: AT };
    expect(() => insert(db, 'task_checks', check), 'вердикт без сдачи').toThrow(/FOREIGN KEY/);
    insert(db, 'task_results', result);
    expect(() => insert(db, 'task_results', result)).toThrow(/UNIQUE/);
    insert(db, 'task_checks', check);
    expect(() => insert(db, 'task_checks', { ...check, verdict: 'fail' })).toThrow(/UNIQUE/);

    const question = { project_id: 'p', task_id: 't3', attempt_id: 'dev1', recipient: 'w-09/s-01', question_key: 'q', text: '?', state: 'open', created_at: AT };
    insert(db, 'task_questions', { ...question, id: 'q1' });
    expect(() => insert(db, 'task_questions', { ...question, id: 'q2' })).toThrow(/UNIQUE/);
    db.close();
  });
});
