import { describe, expect, it } from 'vitest';
import { openMemoryDb } from '@parley/core';
import type { DispatchRow } from '@parley/core';
import { createDispatchStore } from './dispatch-store.js';

type New = Omit<DispatchRow, 'id' | 'createdAt' | 'updatedAt'>;
const base = (over: Partial<New> = {}): New => ({
  cardProjectPath: '/p', workProjectPath: '/p', cardId: 'b-001', workId: 'w-1', trigger: 'delegate',
  target: { kind: 'role', role: 'builtin:executor' }, provider: 'claude', model: null, worktree: false, prompt: '',
  state: 'waiting', reason: null, detail: '', startAt: '2026-12-08T10:00:00.000Z', attempts: 0, retries: 0, returnTo: null,
  returnTries: 0, seenResult: null, seenSummaryHash: null, label: null, runRef: null, lastSeenAt: null, ackAt: null, doneAt: null,
  ...over,
});
const clock = () => Date.parse('2026-12-08T12:00:00.000Z');

describe('dispatch store', () => {
  it('начало ожидания пишется при остановке один раз; новая остановка получает своё', () => {
    const db = openMemoryDb();
    const store = createDispatchStore(db, clock);
    const { id } = store.insert(base({ state: 'running' }));
    const since = () => db.prepare('SELECT waiting_since FROM board_dispatch WHERE id = ?').get(id)!['waiting_since'];
    store.update(id, { state: 'needs-you', reason: 'silent', updatedAt: '2026-12-08T13:00:00.000Z' });
    store.update(id, { state: 'needs-you', reason: 'silent', updatedAt: '2026-12-08T14:00:00.000Z' });
    store.update(id, { lastSeenAt: '2026-12-08T14:30:00.000Z' });
    expect(since()).toBe('2026-12-08T13:00:00.000Z');
    store.update(id, { state: 'running' });
    store.update(id, { state: 'needs-you', reason: 'silent', updatedAt: '2026-12-08T15:00:00.000Z' });
    expect(since()).toBe('2026-12-08T15:00:00.000Z');
    db.close();
  });

  it('opens a db with a high user_version but no tables, and writes', () => {
    const db = openMemoryDb();
    db.exec('DROP TABLE board_dispatch; DROP TABLE board_dispatch_starts; DROP TABLE board_dispatch_clock; PRAGMA user_version = 99');
    const store = createDispatchStore(db, clock);
    const row = store.insert(base());
    expect(row.id).toBe('bd1');
    expect(store.get('bd1')?.cardId).toBe('b-001');
  });

  it('repairs an existing board table without schedule_id without losing rows', () => {
    const db = openMemoryDb();
    const legacy = createDispatchStore(db, clock).insert(base());
    // Индекс шага 22 держит столбец: база до шага 7.1 его не имела.
    db.exec('DROP INDEX board_dispatch_schedule; ALTER TABLE board_dispatch DROP COLUMN schedule_id; PRAGMA user_version = 99');
    const store = createDispatchStore(db, clock);
    expect(store.get(legacy.id)).toMatchObject({ trigger: 'delegate', scheduleId: null });
    const scheduled = store.insert(base({ trigger: 'schedule', scheduleId: 'sc-1' }));
    expect(store.get(scheduled.id)).toMatchObject({ trigger: 'schedule', scheduleId: 'sc-1' });
    expect(db.prepare('PRAGMA user_version').get()).toEqual({ user_version: 99 });
    db.close();
  });

  it('ключ причины хранится рядом с ней, новая причина без ключа его стирает, старая база получает столбец (12.10)', () => {
    const db = openMemoryDb();
    const legacy = createDispatchStore(db, clock).insert(base());
    db.exec('ALTER TABLE board_dispatch DROP COLUMN detail_text');
    const store = createDispatchStore(db, clock);
    expect(store.get(legacy.id)?.detailText ?? null).toBeNull();
    const detailText = { key: 'ownCliExited', values: { code: 3 } };
    expect(store.update(legacy.id, { detail: 'x', detailText })?.detailText).toEqual(detailText);
    expect(store.update(legacy.id, { state: 'returning' })?.detailText).toEqual(detailText);
    expect(store.update(legacy.id, { detail: 'y' })?.detailText ?? null).toBeNull();
    db.close();
  });

  it('never reuses an id after prune', () => {
    const store = createDispatchStore(openMemoryDb(), clock);
    store.insert(base({ state: 'done' }));
    const second = store.insert(base({ state: 'done' }));
    store.prune(0);
    expect(store.get(second.id)).not.toBeNull();
    expect(store.insert(base()).id).toBe('bd3');
  });

  it('conditional update with a foreign state returns null and writes nothing', () => {
    const store = createDispatchStore(openMemoryDb(), clock);
    const row = store.insert(base());
    expect(store.update(row.id, { state: 'running' }, { state: 'starting' })).toBeNull();
    expect(store.get(row.id)?.state).toBe('waiting');
    expect(store.update(row.id, { state: 'starting', returnTo: { state: 'waiting', reason: null } }, { state: 'waiting' })?.state).toBe('starting');
    expect(store.get(row.id)?.returnTo).toEqual({ state: 'waiting', reason: null });
  });

  it('startsSince counts attempts, not rows', () => {
    const store = createDispatchStore(openMemoryDb(), clock);
    const row = store.insert(base());
    for (const n of [1, 2, 3]) store.noteStart(row.id, 'w-1', n, `2026-12-08T11:0${n}:00.000Z`);
    store.noteStart(row.id, 'w-2', 1, '2026-12-08T11:30:00.000Z');
    expect(store.startsSince('w-1', '2026-12-08T11:00:00.000Z')).toBe(3);
    expect(store.startsSince('w-1', '2026-12-08T11:02:00.000Z')).toBe(2);
    expect(store.lastStartAt()).toBe('2026-12-08T11:30:00.000Z');
  });

  it('lastStartAt skips handed-in runs only', () => {
    const store = createDispatchStore(openMemoryDb(), clock);
    const [first, second] = [store.insert(base({ cardId: 'a' })), store.insert(base({ cardId: 'b' }))];
    store.noteStart(first.id, 'w-1', 1, '2026-12-08T11:01:00.000Z');
    store.noteStart(second.id, 'w-1', 1, '2026-12-08T11:02:00.000Z');
    store.update(second.id, { state: 'failed' });
    expect(store.lastStartAt()).toBe('2026-12-08T11:02:00.000Z');
    store.update(second.id, { state: 'done' });
    expect(store.lastStartAt()).toBe('2026-12-08T11:01:00.000Z');
    store.update(first.id, { state: 'done' });
    expect(store.lastStartAt()).toBeNull();
  });

  it('aliveRuns and waiting are per work', () => {
    const store = createDispatchStore(openMemoryDb(), clock);
    store.insert(base({ cardId: 'a', state: 'running' }));
    store.insert(base({ cardId: 'b', state: 'needs-you' }));
    store.insert(base({ cardId: 'c', state: 'waiting' }));
    store.insert(base({ cardId: 'd', state: 'done' }));
    store.insert(base({ cardId: 'e', workId: 'w-2', state: 'starting' }));
    expect(store.aliveRuns('w-1')).toEqual([{ cardId: 'a', needsYou: false }, { cardId: 'b', needsYou: true }]);
    expect(store.aliveRuns('w-2')).toEqual([{ cardId: 'e', needsYou: false }]);
    expect(store.waiting('w-1')).toBe(1);
    expect(store.waiting('w-2')).toBe(0);
  });

  it('reads a broken row as cancelled: start-failed', () => {
    const db = openMemoryDb();
    const store = createDispatchStore(db, clock);
    const a = store.insert(base());
    const b = store.insert(base({ cardId: 'b-002' }));
    db.prepare("UPDATE board_dispatch SET target_json = '{oops' WHERE id = ?").run(a.id);
    db.prepare("UPDATE board_dispatch SET state = 'weird' WHERE id = ?").run(b.id);
    for (const id of [a.id, b.id]) expect(store.get(id)).toMatchObject({ state: 'cancelled', reason: 'start-failed' });
  });

  it('lists only Parley role records across projects, ignoring malformed targets', () => {
    const db = openMemoryDb();
    const store = createDispatchStore(db, clock);
    const target = { kind: 'role', role: 'parley:reviewer' } as const;
    const first = store.insert(base({ target }));
    const second = store.insert(base({ target, cardProjectPath: '/other', state: 'done' }));
    store.insert(base({ target: { kind: 'recipe', recipeId: 'parley:reviewer' } }));
    store.insert(base({ target: { kind: 'role', role: 'Parley:reviewer' } }));
    const malformed = store.insert(base({ target }));
    db.prepare("UPDATE board_dispatch SET target_json = '{oops' WHERE id = ?").run(malformed.id);

    expect(store.listAgentActivity().map(row => row.id)).toEqual([second.id, first.id]);
    db.close();
  });

  it('prune keeps alive rows and the newest finished per card', () => {
    const db = openMemoryDb();
    const store = createDispatchStore(db, clock);
    const alive = store.insert(base({ state: 'running' }));
    for (let i = 0; i < 4; i += 1) store.insert(base({ state: 'failed', cardId: 'x' }));
    store.noteStart(alive.id, 'w-1', 1, '2026-12-06T00:00:00.000Z');
    store.noteStart(alive.id, 'w-1', 2, '2026-12-08T11:00:00.000Z');
    store.prune(2);
    expect(store.get(alive.id)).not.toBeNull();
    expect(store.listByState(['failed']).map((r) => r.id)).toEqual(['bd4', 'bd5']);
    expect(store.startsSince('w-1', '2026-01-01T00:00:00.000Z')).toBe(1);
  });

  it('aliveFor, tick clock and listProject', () => {
    const store = createDispatchStore(openMemoryDb(), clock);
    expect(store.tickedAt()).toBeNull();
    store.markTick('2026-12-08T11:59:00.000Z');
    store.markTick('2026-12-08T12:00:00.000Z');
    expect(store.tickedAt()).toBe('2026-12-08T12:00:00.000Z');
    store.insert(base({ state: 'done' }));
    const live = store.insert(base({ state: 'running' }));
    expect(store.aliveFor('/p', 'b-001', 'delegate')?.id).toBe(live.id);
    expect(store.aliveFor('/p', 'b-001', 'rule:review')).toBeNull();
    expect(store.listProject('/p')).toHaveLength(2);
  });
});
