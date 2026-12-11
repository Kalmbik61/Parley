import { describe, expect, it } from 'vitest';
import { sessionCircle } from './circle.js';
import { addSession } from './map.js';
import { addRoom } from './rooms.js';
import type { WorkSwarm } from './swarms.js';
import { HUMAN, PARLEY, SYSTEM, type WindowWorkMap } from './types.js';

/** Карта из `count` сессий s-01…; `parent` нет ни у одной, `createdBy` задаётся по номеру сессии. */
const mapOf = (count: number, createdBy: Record<number, string> = {}): WindowWorkMap => {
  const map: WindowWorkMap = {
    schemaVersion: 3,
    work: { id: 'w-0001', title: '', goal: '', status: 'active', createdAt: '', updatedAt: '' },
    sessions: [], rooms: [], messages: [],
  };
  for (let n = 1; n <= count; n += 1) {
    addSession(map, { provider: 'claude', label: `s${n}`, task: '', ...(createdBy[n] === undefined ? {} : { createdBy: createdBy[n] }) });
  }
  return map;
};

const close = (map: WindowWorkMap, id: string): void => {
  map.sessions.find((session) => session.id === id)!.lifecycle = 'closed';
};

/** Рой: королева s-01, трутень s-02, проверяющий s-03. */
const swarm = (patch: Partial<WorkSwarm> = {}): WorkSwarm => ({
  id: 'sw-01',
  tag: 'Research',
  creator: { kind: 'session', sessionId: 's-04' },
  objective: 'Look around',
  queen: 's-01',
  members: [
    { sessionId: 's-01', role: 'queen', n: 1, addedAt: '', handedAt: null },
    { sessionId: 's-02', role: 'drone', n: 1, addedAt: '', handedAt: null },
    { sessionId: 's-03', role: 'verifier', n: 1, addedAt: '', handedAt: null },
  ],
  status: 'running',
  createdAt: '',
  endedAt: null,
  result: null,
  failure: null,
  seenAt: null,
  expiredAt: null,
  ...patch,
});

describe('sessionCircle', () => {
  it('у одиночки без связей и комнат круг пуст, даже рядом с 900 посторонними сессиями', () => {
    const map = mapOf(901);
    expect(sessionCircle(map, 's-01')).toEqual([]);
    expect(sessionCircle(map, 's-901')).toEqual([]);
  });

  it('у неизвестного id круг пуст, даже если на него ссылается карта', () => {
    const map = mapOf(2, { 2: 's-99' });
    addRoom(map, { title: 'Room', creator: HUMAN, members: ['s-99', 's-01'], lead: 's-99' });
    expect(sessionCircle(map, 's-99')).toEqual([]);
    expect(sessionCircle(map, HUMAN)).toEqual([]);
  });

  it('creator: тот, кто завёл сессию', () => {
    const map = mapOf(2, { 2: 's-01' });
    expect(sessionCircle(map, 's-02')).toEqual([{ id: 's-01', ties: ['creator'] }]);
  });

  it('created: сессии, заведённые ею, без внуков', () => {
    const map = mapOf(4, { 2: 's-01', 3: 's-01', 4: 's-02' });
    expect(sessionCircle(map, 's-01')).toEqual([
      { id: 's-03', ties: ['created'] },
      { id: 's-02', ties: ['created'] },
    ]);
  });

  it('swarm: королева видит участников и создателя-сессию', () => {
    const map = mapOf(4);
    map.swarms = [swarm()];
    expect(sessionCircle(map, 's-01')).toEqual([
      { id: 's-04', ties: ['swarm'] },
      { id: 's-03', ties: ['swarm'] },
      { id: 's-02', ties: ['swarm'] },
    ]);
  });

  it('swarm: создатель — комната или человек — связи королеве не даёт', () => {
    const map = mapOf(4);
    for (const creator of [{ kind: 'human' }, { kind: 'room', roomId: 'r-01' }] as const) {
      map.swarms = [swarm({ creator })];
      expect(sessionCircle(map, 's-01').map((member) => member.id)).toEqual(['s-03', 's-02']);
    }
  });

  it('swarm: трутень и проверяющий видят только королеву', () => {
    const map = mapOf(4);
    map.swarms = [swarm()];
    expect(sessionCircle(map, 's-02')).toEqual([{ id: 's-01', ties: ['swarm'] }]);
    expect(sessionCircle(map, 's-03')).toEqual([{ id: 's-01', ties: ['swarm'] }]);
  });

  it('swarm: у закончившегося роя связей нет', () => {
    const map = mapOf(4);
    map.swarms = [swarm({ status: 'done', endedAt: '2026-12-11T00:00:00.000Z' })];
    expect(sessionCircle(map, 's-01')).toEqual([]);
    expect(sessionCircle(map, 's-02')).toEqual([]);
  });

  it('lead и member: живой ведущий и остальные участники комнаты', () => {
    const map = mapOf(4);
    addRoom(map, { title: 'Room', creator: HUMAN, members: ['s-01', 's-02', 's-03'], lead: 's-02' });
    expect(sessionCircle(map, 's-01')).toEqual([
      { id: 's-02', ties: ['lead'] },
      { id: 's-03', ties: ['member'] },
    ]);
  });

  it('lead: вместо закрытого ведущего — первый живой участник, закрытый остаётся участником', () => {
    const map = mapOf(3);
    addRoom(map, { title: 'Room', creator: HUMAN, members: ['s-01', 's-02', 's-03'], lead: 's-02' });
    close(map, 's-02');
    expect(sessionCircle(map, 's-03')).toEqual([
      { id: 's-01', ties: ['lead'] },
      { id: 's-02', ties: ['member'] },
    ]);
  });

  it('owner: владелец виден только живому ведущему', () => {
    const map = mapOf(3);
    addRoom(map, { title: 'Room', creator: 's-03', ownerId: 's-03', members: ['s-01', 's-02'], lead: 's-01' });
    expect(sessionCircle(map, 's-01')).toEqual([
      { id: 's-02', ties: ['member'] },
      { id: 's-03', ties: ['owner'] },
    ]);
    expect(sessionCircle(map, 's-02')).toEqual([{ id: 's-01', ties: ['lead'] }]);
  });

  it('owned-lead: владелец вне комнаты видит только живого ведущего', () => {
    const map = mapOf(3);
    addRoom(map, { title: 'Room', creator: 's-03', ownerId: 's-03', members: ['s-01', 's-02'], lead: 's-02' });
    expect(sessionCircle(map, 's-03')).toEqual([{ id: 's-02', ties: ['owned-lead'] }]);
  });

  it('порядок: по первой связи в порядке таблицы, внутри — id по убыванию номера', () => {
    // s-05 — сама сессия; 99, 100 и 101 проверяют, что id сравниваются числом.
    const map = mapOf(101, { 5: 's-01', 99: 's-05', 100: 's-05' });
    map.swarms = [swarm({ queen: 's-05', creator: { kind: 'human' }, members: [
      { sessionId: 's-05', role: 'queen', n: 1, addedAt: '', handedAt: null },
      { sessionId: 's-02', role: 'drone', n: 1, addedAt: '', handedAt: null },
    ] })];
    addRoom(map, { title: 'Member', creator: HUMAN, members: ['s-03', 's-05', 's-04', 's-101'], lead: 's-03' });
    addRoom(map, { title: 'Lead', creator: 's-06', ownerId: 's-06', members: ['s-05'], lead: 's-05' });
    addRoom(map, { title: 'Owned', creator: 's-05', ownerId: 's-05', members: ['s-07'], lead: 's-07' });
    expect(sessionCircle(map, 's-05')).toEqual([
      { id: 's-01', ties: ['creator'] },
      { id: 's-100', ties: ['created'] },
      { id: 's-99', ties: ['created'] },
      { id: 's-02', ties: ['swarm'] },
      { id: 's-03', ties: ['lead'] },
      { id: 's-101', ties: ['member'] },
      { id: 's-04', ties: ['member'] },
      { id: 's-06', ties: ['owner'] },
      { id: 's-07', ties: ['owned-lead'] },
    ]);
  });

  it('закрытая связанная сессия остаётся в круге', () => {
    const map = mapOf(3, { 2: 's-01', 3: 's-02' });
    close(map, 's-01');
    close(map, 's-03');
    expect(sessionCircle(map, 's-02')).toEqual([
      { id: 's-01', ties: ['creator'] },
      { id: 's-03', ties: ['created'] },
    ]);
  });

  it('human, служебные отправители и id не из карты связей не дают', () => {
    for (const stranger of [HUMAN, SYSTEM, PARLEY, 's-99']) {
      const map = mapOf(2, { 1: stranger });
      addRoom(map, { title: 'Member', creator: HUMAN, members: ['s-01', stranger] });
      const owned = addRoom(map, { title: 'Lead', creator: HUMAN, members: ['s-01'], lead: 's-01' });
      owned.ownerId = stranger;
      map.swarms = [swarm({ creator: { kind: 'session', sessionId: stranger }, members: [
        { sessionId: 's-01', role: 'queen', n: 1, addedAt: '', handedAt: null },
        { sessionId: stranger, role: 'drone', n: 1, addedAt: '', handedAt: null },
      ] })];
      expect(sessionCircle(map, 's-01')).toEqual([]);
    }
  });

  it('архивная комната связей не даёт ни участнику, ни ведущему, ни владельцу', () => {
    const map = mapOf(3);
    const room = addRoom(map, { title: 'Room', creator: 's-03', ownerId: 's-03', members: ['s-01', 's-02'], lead: 's-01' });
    room.archivedAt = '2026-12-11T00:00:00.000Z';
    for (const id of ['s-01', 's-02', 's-03']) expect(sessionCircle(map, id)).toEqual([]);
  });

  it('сессия с двумя связями — одна строка, обе связи в порядке таблицы', () => {
    const map = mapOf(2, { 2: 's-01' });
    // Комнаты идут в порядке, обратном таблице: порядок `ties` не зависит от порядка обхода.
    addRoom(map, { title: 'Owned', creator: 's-01', ownerId: 's-01', members: ['s-02'], lead: 's-02' });
    addRoom(map, { title: 'Member', creator: HUMAN, members: ['s-02', 's-01'], lead: 's-02' });
    expect(sessionCircle(map, 's-01')).toEqual([{ id: 's-02', ties: ['created', 'lead', 'owned-lead'] }]);
  });
});
