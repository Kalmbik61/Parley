import { describe, expect, it } from 'vitest';
import { openMemoryDb } from '@parley/core';
import { createHash } from 'node:crypto';
import { createScheduleStore } from './schedules.js';
import { RUN_MINUTES_MAX } from './runs.js';
import { SCHEDULE_EVERY_MAX, SCHEDULE_EVERY_MIN, scheduleRevision } from './schedule-rules.js';
import type { AgentSchedule } from './schedule-rules.js';
import { scheduleFingerprint } from './schedule-fingerprint.js';

const T0 = Date.UTC(2026, 11, 7, 10, 0, 0);
const iso = (ms: number): string => new Date(ms).toISOString();

const schedule = (patch: Partial<AgentSchedule> = {}): AgentSchedule => ({
  id: 'sch-1',
  agent: 'watcher',
  agentHash: 'hash-1',
  projectPath: '/work/project',
  task: 'Check the build',
  provider: 'claude',
  model: 'haiku',
  everyMinutes: 60,
  when: { every: patch.everyMinutes ?? 60 },
  name: null,
  kind: 'timer',
  columnKey: null,
  workId: null,
  expiresDays: 7,
  startWithoutMe: false,
  maxMinutes: 10,
  state: 'active',
  pauseReason: null,
  nextDueAt: iso(T0 + 60 * 60_000),
  expiresAt: iso(T0 + 7 * 24 * 60 * 60_000),
  failures: 0,
  createdAt: iso(T0),
  updatedAt: iso(T0),
  ...patch,
});

function setup() {
  const db = openMemoryDb();
  const clock = { at: T0 + 5 * 60_000 };
  const store = createScheduleStore(db, () => clock.at);
  return { db, store, clock };
}

describe('createScheduleStore', () => {
  it('вставка и чтение возвращают то же, что записано, с теми же типами', () => {
    const { store } = setup();
    const written = schedule({ model: null, state: 'paused', pauseReason: 'expired', failures: 2 });
    store.insert(written);
    const read = store.get('sch-1');
    expect(read).toEqual(written);
    expect(typeof read?.everyMinutes).toBe('number');
    expect(typeof read?.failures).toBe('number');
    expect(read?.model).toBeNull();
  });

  it('читает старую строку как таймер с интервалом и без работы', () => {
    const { db, store } = setup();
    db.prepare(`
      INSERT INTO agent_schedules (id, agent, agent_hash, project_path, task, provider, every_minutes, max_minutes, state, next_due_at, expires_at, created_at, updated_at)
      VALUES ('old', 'watcher', 'hash', '/work/project', 'Check', 'claude', 60, 10, 'active', ?, ?, ?, ?)
    `).run(iso(T0), iso(T0), iso(T0), iso(T0));
    const old = store.get('old');
    expect(old).toMatchObject({
      everyMinutes: 60, when: { every: 60 }, workId: null, kind: 'timer', name: null, expiresDays: 7, startWithoutMe: false,
    });
    expect(old).not.toHaveProperty('sessionAccess');
  });

  it('открытие досоздаёт столбцы расписания в базе, где версия поднята без них', () => {
    const db = openMemoryDb();
    const added = ['when_json', 'name', 'kind', 'column_key', 'work_id', 'expires_days', 'start_without_me', 'session_access'];
    for (const column of added) db.exec(`ALTER TABLE agent_schedules DROP COLUMN ${column}`);
    db.prepare(`
      INSERT INTO agent_schedules (id, agent, agent_hash, project_path, task, provider, every_minutes, max_minutes, state, next_due_at, expires_at, created_at, updated_at)
      VALUES ('old', 'watcher', 'hash', '/work/project', 'Check', 'claude', 60, 10, 'active', ?, ?, ?, ?)
    `).run(iso(T0), iso(T0), iso(T0), iso(T0));

    const store = createScheduleStore(db);

    expect(store.get('old')).toMatchObject({ state: 'active', kind: 'timer', workId: null, everyMinutes: 60 });
    store.insert(schedule({ name: 'Nightly', sessionAccess: 'full' }));
    expect(store.get('sch-1')).toMatchObject({ name: 'Nightly', sessionAccess: 'full' });
    expect(() => createScheduleStore(db)).not.toThrow();
  });

  it('не запускает таймер с битым when_json вместо подмены расписания на интервал', () => {
    const { db, store } = setup();
    store.insert(schedule());
    db.prepare("UPDATE agent_schedules SET when_json = '{' WHERE id = 'sch-1'").run();
    expect(store.get('sch-1')).toMatchObject({ state: 'paused', when: null });
  });

  it('get без расписания даёт null', () => {
    expect(setup().store.get('nope')).toBeNull();
  });

  it('list отдаёт расписания по порядку создания', () => {
    const { store } = setup();
    store.insert(schedule({ id: 'b', createdAt: iso(T0 + 2) }));
    store.insert(schedule({ id: 'a', createdAt: iso(T0 + 1) }));
    expect(store.list().map((item) => item.id)).toEqual(['a', 'b']);
  });

  it('вставка с занятым id бросает и не меняет прежнее', () => {
    const { store } = setup();
    store.insert(schedule());
    expect(() => store.insert(schedule({ task: 'Other' }))).toThrow();
    expect(store.get('sch-1')?.task).toBe('Check the build');
  });

  it('update меняет названные поля, остальные не трогает, updatedAt берёт из часов хранилища', () => {
    const { store, clock } = setup();
    store.insert(schedule());
    store.update('sch-1', { state: 'paused', pauseReason: 'failures', failures: 3, nextDueAt: iso(T0 + 1000) });
    expect(store.get('sch-1')).toEqual(
      schedule({ state: 'paused', pauseReason: 'failures', failures: 3, nextDueAt: iso(T0 + 1000), updatedAt: iso(clock.at) }),
    );
  });

  it('update снимает значения в null и принимает явный updatedAt', () => {
    const { store } = setup();
    store.insert(schedule({ state: 'paused', pauseReason: 'human' }));
    store.update('sch-1', { state: 'active', pauseReason: null, model: null, updatedAt: iso(T0 + 42) });
    expect(store.get('sch-1')).toEqual(schedule({ state: 'active', pauseReason: null, model: null, updatedAt: iso(T0 + 42) }));
  });

  it('явное согласие переживает паузу и сбрасывается полной перезаписью', () => {
    const { db, store } = setup();
    const before = schedule({ startWithoutMe: true });
    store.insert(before);
    expect(store.get(before.id)).not.toHaveProperty('sessionAccess');

    const saved = { ...before, sessionAccess: 'full' } as const;
    store.update(before.id, saved);
    expect(store.get(before.id)).toStrictEqual(saved);
    store.update(before.id, { state: 'paused', pauseReason: 'human' });
    expect(store.get(before.id)).toMatchObject({ state: 'paused', pauseReason: 'human', sessionAccess: 'full' });

    store.update(before.id, { ...before, sessionAccess: null });
    expect(store.get(before.id)).toStrictEqual(before);
    expect(db.prepare('SELECT session_access FROM agent_schedules').get()).toEqual({ session_access: null });
    store.update(before.id, { state: 'paused', pauseReason: 'resave-required' });
    expect(store.get(before.id)?.pauseReason).toBe('resave-required');
  });

  it('сохраняет прежний отпечаток и меняет его вместе с явным согласием', () => {
    const before = schedule();
    const { agentHash, agent, task, projectPath, provider, model, workId, expiresAt, when } = before;
    const legacy = createHash('sha256')
      .update(JSON.stringify([agentHash, agent, task, projectPath, provider, model, workId, expiresAt, when]))
      .digest('hex');
    expect(scheduleFingerprint(before)).toBe(legacy);
    expect(scheduleFingerprint({ ...before, name: 'Renamed' })).toBe(legacy);

    const saved = schedule({ sessionAccess: 'full' });
    expect(scheduleFingerprint(saved)).not.toBe(legacy);
    expect(scheduleFingerprint({ ...saved, name: 'Renamed' })).not.toBe(scheduleFingerprint(saved));
    expect(scheduleRevision(saved)).toHaveProperty('sessionAccess', 'full');
  });

  it('update не меняет id и не создаёт расписание, которого нет', () => {
    const { store } = setup();
    store.insert(schedule());
    store.update('sch-1', { id: 'other' });
    expect(store.list().map((item) => item.id)).toEqual(['sch-1']);
    store.update('missing', { failures: 1 });
    expect(store.get('missing')).toBeNull();
  });

  it('delete удаляет расписание и не трогает строки его запусков', () => {
    const { db, store } = setup();
    store.insert(schedule());
    db.prepare(
      `INSERT INTO agent_runs (id, schedule_id, agent, agent_hash, project_path, task, provider, "trigger", state, max_minutes, created_at) VALUES ('run-1', 'sch-1', 'watcher', 'hash-1', '/work/project', 'Check', 'claude', 'schedule', 'done', 10, ?)`,
    ).run(iso(T0));
    store.delete('sch-1');
    expect(store.get('sch-1')).toBeNull();
    expect(store.list()).toEqual([]);
    expect(db.prepare('SELECT COUNT(*) AS n FROM agent_runs').get()).toEqual({ n: 1 });
    expect(() => store.delete('sch-1')).not.toThrow();
  });

  it('строка с неизвестным состоянием читается как пауза и не роняет хост', () => {
    const { db, store } = setup();
    store.insert(schedule());
    db.prepare(`UPDATE agent_schedules SET state = 'running-wild' WHERE id = 'sch-1'`).run();
    expect(store.get('sch-1')).toMatchObject({ state: 'paused', pauseReason: null });
    expect(store.list()).toHaveLength(1);
  });

  it('строка с неизвестной причиной паузы читается как пауза без причины', () => {
    const { db, store } = setup();
    store.insert(schedule({ state: 'paused', pauseReason: 'human' }));
    db.prepare(`UPDATE agent_schedules SET pause_reason = 'from-the-future' WHERE id = 'sch-1'`).run();
    expect(store.get('sch-1')).toMatchObject({ state: 'paused', pauseReason: null });
    // и активное расписание с неизвестной причиной не запустится
    store.update('sch-1', { state: 'active' });
    db.prepare(`UPDATE agent_schedules SET pause_reason = 'from-the-future' WHERE id = 'sch-1'`).run();
    expect(store.get('sch-1')?.state).toBe('paused');
  });

  it('строка с негодным интервалом или пределом минут читается как пауза, значения отдаются как записаны; граничные значения читаются как есть', () => {
    const { db, store } = setup();
    store.insert(schedule({ when: null }));
    const set = (column: 'every_minutes' | 'max_minutes', value: number | string): void => {
      db.prepare(`UPDATE agent_schedules SET ${column} = ? WHERE id = 'sch-1'`).run(value);
    };
    const bad: Array<['every_minutes' | 'max_minutes', number | string]> = [
      ['every_minutes', 0], ['every_minutes', 1], ['every_minutes', SCHEDULE_EVERY_MIN - 1], ['every_minutes', SCHEDULE_EVERY_MAX + 1],
      ['every_minutes', 15.5], ['every_minutes', 'soon'], ['every_minutes', -30],
      ['max_minutes', 0], ['max_minutes', RUN_MINUTES_MAX + 1], ['max_minutes', 2.5], ['max_minutes', 'long'], ['max_minutes', -1],
    ];
    for (const [column, value] of bad) {
      store.update('sch-1', { state: 'active' });
      set(column, value);
      const read = store.get('sch-1');
      expect(read?.state, `${column}=${String(value)}`).toBe('paused');
      expect(column === 'every_minutes' ? read?.everyMinutes : read?.maxMinutes).toBe(value);
      expect(store.list()[0]?.state).toBe('paused');
      db.prepare(`UPDATE agent_schedules SET every_minutes = 15, max_minutes = 10 WHERE id = 'sch-1'`).run();
    }
    // границы допустимого не трогаются
    for (const [column, value] of [['every_minutes', SCHEDULE_EVERY_MIN], ['every_minutes', SCHEDULE_EVERY_MAX], ['max_minutes', 1], ['max_minutes', RUN_MINUTES_MAX]] as const) {
      store.update('sch-1', { state: 'active' });
      set(column, value);
      expect(store.get('sch-1')?.state, `${column}=${value}`).toBe('active');
      db.prepare(`UPDATE agent_schedules SET every_minutes = 15, max_minutes = 10 WHERE id = 'sch-1'`).run();
    }
  });

  it('возобновление через update не делает активной строку с негодными числами: после чтения она снова на паузе', () => {
    const { db, store } = setup();
    store.insert(schedule({ state: 'paused', pauseReason: 'human' }));
    db.prepare(`UPDATE agent_schedules SET every_minutes = 1 WHERE id = 'sch-1'`).run();
    store.update('sch-1', { state: 'active', pauseReason: null, failures: 0 });
    expect(store.get('sch-1')).toMatchObject({ state: 'paused', everyMinutes: 1 });
    // правка, которая проверяет числа, чинит строку
    store.update('sch-1', { everyMinutes: 30, when: { every: 30 } });
    expect(store.get('sch-1')).toMatchObject({ state: 'active', everyMinutes: 30 });
  });

  it('человек возобновляет расписание с битой строкой: update перезаписывает оба поля', () => {
    const { db, store } = setup();
    store.insert(schedule());
    db.prepare(`UPDATE agent_schedules SET state = 'x', pause_reason = 'y' WHERE id = 'sch-1'`).run();
    store.update('sch-1', { state: 'active', pauseReason: null });
    expect(store.get('sch-1')).toMatchObject({ state: 'active', pauseReason: null });
  });
});
