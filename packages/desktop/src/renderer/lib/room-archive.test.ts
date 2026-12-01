/**
 * Preview архивации набора комнат (план 2026-11-30, §2.2, T9): union правила `agentsLeftWithoutRoom` —
 * общая для выбранных комнат сессия считается один раз и только когда другой открытой комнаты вне
 * набора у неё не остаётся.
 */

import { describe, expect, it } from 'vitest';
import { makeRoom, makeSession, makeWork } from '../test-utils/work-fixtures.js';
import { agentsLeftWithoutRoom, agentsLeftWithoutRooms } from './room-archive.js';

const ARCHIVED = '2026-10-18T10:00:00.000Z';

/**
 * a общая для r-01 и r-02; b — только r-01; c — r-02 и открытой r-03 вне набора; d — только r-02;
 * e нигде не участник.
 */
function fixture() {
  const entry = makeWork('w-01', {
    sessions: [
      makeSession('s-a', 'a'),
      makeSession('s-b', 'b'),
      makeSession('s-c', 'c'),
      makeSession('s-d', 'd'),
      makeSession('s-e', 'e'),
    ],
    rooms: [
      { ...makeRoom('r-01', 'First'), members: ['human', 's-a', 's-b'] },
      { ...makeRoom('r-02', 'Second'), members: ['s-a', 's-c', 's-d'] },
      { ...makeRoom('r-03', 'Third'), members: ['s-c'] },
    ],
  });
  return entry.map;
}

describe('agentsLeftWithoutRooms — union по набору комнат', () => {
  it('общая сессия считается один раз; сессия с открытой комнатой вне набора не входит', () => {
    const map = fixture();
    const [first, second] = map.rooms as [typeof map.rooms[number], typeof map.rooms[number]];
    const left = agentsLeftWithoutRooms(map, [first, second]);
    expect(left.map((session) => session.id)).toEqual(['s-a', 's-b', 's-d']);
  });

  it('архивная комната вне набора не защищает сессию', () => {
    const map = fixture();
    map.rooms[2] = { ...map.rooms[2]!, archivedAt: ARCHIVED };
    const [first, second] = map.rooms as [typeof map.rooms[number], typeof map.rooms[number]];
    const left = agentsLeftWithoutRooms(map, [first, second]);
    expect(left.map((session) => session.id)).toEqual(['s-a', 's-b', 's-c', 's-d']);
  });

  it('для одной комнаты совпадает с одиночным agentsLeftWithoutRoom', () => {
    const map = fixture();
    const first = map.rooms[0]!;
    expect(agentsLeftWithoutRooms(map, [first]).map((session) => session.id)).toEqual(
      agentsLeftWithoutRoom(map, first).map((session) => session.id),
    );
    expect(agentsLeftWithoutRooms(map, [first]).map((session) => session.id)).toEqual(['s-b']);
  });

  it('человек и сессии, которых нет в карте, пропускаются', () => {
    const map = fixture();
    const ghost = { ...map.rooms[0]!, id: 'r-09', members: ['human', 's-99'] };
    expect(agentsLeftWithoutRooms(map, [ghost])).toEqual([]);
  });

  it('пустой набор — пустой ответ', () => {
    expect(agentsLeftWithoutRooms(fixture(), [])).toEqual([]);
  });
});
