/**
 * Чистая часть массовых Sleep/Close и Archive (план 2026-11-30, §2.2–2.3, T8–T9): отбор целей из
 * набора, eligibility, последовательное исполнение без повторов и итог с отказами; сводка
 * подтверждения Archive — решения, живые планы и union останавливаемых сессий.
 */

import { describe, expect, it } from 'vitest';
import type { RoomPlan } from '@parley/core';
import { makeRoom, makeSession, makeWork } from '../test-utils/work-fixtures.js';
import { archivePreview, batchRoomTargets, batchTargets, eligibleTargets, runBatch, type BatchTarget } from './batch-actions.js';
import { selectionId, type SelectionItem } from './selection.js';

const KEY = '/tmp/proj w-01';

/** Набор из строк сессий работы w-01: `ids` — в порядке «кликов», порядок списка — отдельно. */
function fixture() {
  const entry = makeWork('w-01', {
    sessions: [
      makeSession('s-01', 'one'),
      makeSession('s-02', 'two', { lifecycle: 'pending' }),
      makeSession('s-03', 'three', { lifecycle: 'sleeping' }),
      makeSession('s-04', 'four', { lifecycle: 'closed' }),
    ],
  });
  const order: SelectionItem[] = entry.map.sessions.map((session) => ({ workKey: KEY, kind: 'session', id: session.id }));
  return { entry, order };
}

describe('batchTargets — цели из набора в видимом порядке', () => {
  it('только выбранные сессии, порядок — видимый, а не порядок кликов', () => {
    const { entry, order } = fixture();
    // «Клики» в обратном порядке: s-03, потом s-01.
    const ids = [selectionId({ workKey: KEY, kind: 'session', id: 's-03' }), selectionId({ workKey: KEY, kind: 'session', id: 's-01' })];
    const targets = batchTargets(ids, order, [entry]);
    expect(targets.map((target) => target.ref.sessionId)).toEqual(['s-01', 's-03']);
    expect(targets[0]?.ref).toEqual({ projectPath: '/tmp/proj', workId: 'w-01', sessionId: 's-01' });
    expect(targets[0]?.label).toBe('S01 one');
  });

  it('строки-комнаты и ключи без живой сессии целей не дают', () => {
    const { entry, order } = fixture();
    const roomItem: SelectionItem = { workKey: KEY, kind: 'room', id: 'r-01' };
    const ids = [
      selectionId(roomItem),
      selectionId({ workKey: KEY, kind: 'session', id: 's-02' }),
      selectionId({ workKey: KEY, kind: 'session', id: 's-99' }),
    ];
    const targets = batchTargets(ids, [...order, roomItem], [entry]);
    expect(targets.map((target) => target.ref.sessionId)).toEqual(['s-02']);
  });

  it('пустой набор — пустые цели', () => {
    const { entry, order } = fixture();
    expect(batchTargets([], order, [entry])).toEqual([]);
  });
});

describe('eligibleTargets — подходящие по lifecycle', () => {
  it('Sleep — только active/pending, как одиночный Stop', () => {
    const { entry, order } = fixture();
    const ids = order.map(selectionId);
    const targets = batchTargets(ids, order, [entry]);
    expect(eligibleTargets('sleep', targets).map((target) => target.ref.sessionId)).toEqual(['s-01', 's-02']);
  });

  it('Close — все, кроме закрытых', () => {
    const { entry, order } = fixture();
    const ids = order.map(selectionId);
    const targets = batchTargets(ids, order, [entry]);
    expect(eligibleTargets('close', targets).map((target) => target.ref.sessionId)).toEqual(['s-01', 's-02', 's-03']);
  });
});

describe('runBatch — последовательное исполнение', () => {
  function targetsOf(ids: string[]): BatchTarget[] {
    const { entry, order } = fixture();
    return batchTargets(ids.map((id) => selectionId({ workKey: KEY, kind: 'session', id })), order, [entry]);
  }

  it('один вызов за раз, в порядке списка; следующий — только после ответа предыдущего', async () => {
    const targets = targetsOf(['s-01', 's-02', 's-03']);
    const calls: string[] = [];
    let release: (() => void) | null = null;
    const call = (target: BatchTarget): Promise<unknown> => {
      calls.push(target.ref.sessionId);
      return new Promise((resolve) => {
        release = () => resolve({ ok: true });
      });
    };
    const done = runBatch(targets, call);
    // Первый вызван, второй ждёт его ответа.
    expect(calls).toEqual(['s-01']);
    (release as unknown as () => void)();
    await Promise.resolve();
    expect(calls).toEqual(['s-01', 's-02']);
    (release as unknown as () => void)();
    await Promise.resolve();
    expect(calls).toEqual(['s-01', 's-02', 's-03']);
    (release as unknown as () => void)();
    const outcome = await done;
    expect(outcome.succeeded.map((target) => target.ref.sessionId)).toEqual(['s-01', 's-02', 's-03']);
    expect(outcome.failed).toEqual([]);
  });

  it('отказ второго из трёх не мешает третьему; успешные не повторяются; итог 2/1', async () => {
    const targets = targetsOf(['s-01', 's-02', 's-03']);
    const calls: string[] = [];
    const failure = new Error('host refused');
    const outcome = await runBatch(targets, (target) => {
      calls.push(target.ref.sessionId);
      return target.ref.sessionId === 's-02' ? Promise.reject(failure) : Promise.resolve({ ok: true });
    });
    expect(calls).toEqual(['s-01', 's-02', 's-03']);
    expect(outcome.succeeded.map((target) => target.ref.sessionId)).toEqual(['s-01', 's-03']);
    expect(outcome.failed).toEqual([{ target: targets[1], error: failure }]);
  });

  it('пустой список — пустой исход, вызовов нет', async () => {
    let called = 0;
    const outcome = await runBatch([], () => {
      called += 1;
      return Promise.resolve();
    });
    expect(called).toBe(0);
    expect(outcome).toEqual({ succeeded: [], failed: [] });
  });
});

/** Живой план комнаты для сводки Archive: только `active`/`completing` считаются. */
function makePlan(roomId: string, status: RoomPlan['status']): RoomPlan {
  return {
    id: `pl-${roomId}`,
    roomId,
    mode: 'checklist',
    status,
    rev: 1,
    goal: '',
    items: [],
    backlog: [],
    acceptedAt: null,
    completedAt: null,
    cancelledAt: null,
    completionSummary: null,
  };
}

/**
 * Работа с комнатами для Archive: a общая для r-01 и r-02, b только в r-01, c — в r-02 и в открытой
 * r-03 вне набора, d спит в r-02. У r-01 ждущее решение и живой план, у r-02 завершённый план.
 */
function roomsFixture() {
  const entry = makeWork('w-01', {
    sessions: [
      makeSession('s-a', 'a'),
      makeSession('s-b', 'b'),
      makeSession('s-c', 'c'),
      makeSession('s-d', 'd', { lifecycle: 'sleeping' }),
    ],
    rooms: [
      {
        ...makeRoom('r-01', 'First'),
        members: ['s-a', 's-b'],
        proposal: { id: 'p-01', from: 's-a', text: 'так делаем?', rev: 0, at: '2026-09-27T09:00:00.000Z' },
      },
      { ...makeRoom('r-02', 'Second'), members: ['s-a', 's-c', 's-d'] },
      { ...makeRoom('r-03', 'Third'), members: ['s-c'] },
      { ...makeRoom('r-04', 'Old'), members: ['s-b'], archivedAt: '2026-10-18T10:00:00.000Z' },
    ],
  });
  entry.map.plans = [makePlan('r-01', 'active'), makePlan('r-02', 'completed')];
  const key = '/tmp/proj w-01';
  const order: SelectionItem[] = entry.map.rooms.map((room) => ({ workKey: key, kind: 'room', id: room.id }));
  return { entry, order };
}

describe('batchRoomTargets — комнаты набора для Archive', () => {
  it('только неархивные комнаты, в видимом порядке; строки-сессии пропускаются', () => {
    const { entry, order } = roomsFixture();
    const key = '/tmp/proj w-01';
    const sessionItem: SelectionItem = { workKey: key, kind: 'session', id: 's-a' };
    // «Клики» в обратном порядке и с архивной комнатой: r-02, r-04, r-01.
    const ids = ['r-02', 'r-04', 'r-01'].map((id) => selectionId({ workKey: key, kind: 'room', id }));
    const targets = batchRoomTargets([...ids, selectionId(sessionItem)], [sessionItem, ...order], [entry]);
    expect(targets.map((target) => target.ref.roomId)).toEqual(['r-01', 'r-02']);
    expect(targets[0]?.ref).toEqual({ projectPath: '/tmp/proj', workId: 'w-01', roomId: 'r-01' });
    expect(targets.map((target) => target.label)).toEqual(['First', 'Second']);
  });

  it('комната без названия получает запасную подпись', () => {
    const entry = makeWork('w-01', { rooms: [makeRoom('r-01', '')] });
    const key = '/tmp/proj w-01';
    const item: SelectionItem = { workKey: key, kind: 'room', id: 'r-01' };
    const targets = batchRoomTargets([selectionId(item)], [item], [entry]);
    expect(targets[0]?.label).toBe('Room');
  });
});

describe('archivePreview — сводка подтверждения Archive', () => {
  it('решения и живые планы выбранных комнат; завершённый план не считается', () => {
    const { entry, order } = roomsFixture();
    const key = '/tmp/proj w-01';
    const ids = ['r-01', 'r-02'].map((id) => selectionId({ workKey: key, kind: 'room', id }));
    const preview = archivePreview([entry], batchRoomTargets(ids, order, [entry]));
    expect(preview.decisions).toBe(1);
    expect(preview.plans).toBe(1);
  });

  it('общая сессия двух комнат считается один раз; с комнатой вне набора и спящая — не входят', () => {
    const { entry, order } = roomsFixture();
    const key = '/tmp/proj w-01';
    const ids = ['r-01', 'r-02'].map((id) => selectionId({ workKey: key, kind: 'room', id }));
    const preview = archivePreview([entry], batchRoomTargets(ids, order, [entry]));
    // a — без открытой комнаты после архивации обеих, один раз; b — только r-01; c защищена r-03; d спит.
    expect(preview.stops.map((session) => session.id)).toEqual(['s-a', 's-b']);
  });

  it('одна комната из пары: общая сессия защищена второй открытой комнатой', () => {
    const { entry, order } = roomsFixture();
    const key = '/tmp/proj w-01';
    const ids = [selectionId({ workKey: key, kind: 'room', id: 'r-01' })];
    const preview = archivePreview([entry], batchRoomTargets(ids, order, [entry]));
    expect(preview.stops.map((session) => session.id)).toEqual(['s-b']);
  });
});
