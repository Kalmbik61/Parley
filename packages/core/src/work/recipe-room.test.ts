import { describe, expect, it } from 'vitest';
import { addSession, transitionSession } from './map.js';
import { mapLetterTx } from './letter-store.js';
import { addRecipeRoom } from './recipe-room.js';
import { addRoom, addRoomStartMessage } from './rooms.js';
import { HUMAN, type WorkMap } from './types.js';

const emptyMap = (): WorkMap => ({
  schemaVersion: 2,
  work: { id: 'w-0001', title: 'рецепты', goal: '', status: 'active', createdAt: '2026-10-04T10:00:00.000Z', updatedAt: '2026-10-04T10:00:00.000Z' },
  sessions: [],
  messages: [],
  rooms: [],
});
const recipe = { id: 'project:pay', name: 'Payments', playbook: 'Step one.' };
const withSessions = (): WorkMap => {
  const map = emptyMap();
  for (const label of ['a', 'b']) addSession(map, { provider: 'claude', label, task: 'x' });
  return map;
};
const init = { title: 'R', creator: HUMAN, ownerId: null, members: ['s-01', 's-02'], lead: 's-01', recipe };

describe('комната с рецептом одной функцией', () => {
  it('ставит recipeLeadNotified только ещё не запущенному ведущему', () => {
    const pending = withSessions();
    expect(addRecipeRoom(pending, mapLetterTx(pending).letters, init).recipeLeadNotified).toBe('s-01');
    const started = withSessions();
    transitionSession(started, 's-01', 'active');
    expect(addRecipeRoom(started, mapLetterTx(started).letters, init).recipeLeadNotified).toBeUndefined();
  });

  it('участник другой комнаты после создания из неё вышел', () => {
    const map = withSessions();
    const old = addRoom(map, { title: 'Old', creator: HUMAN, members: ['s-01', 's-02'], lead: 's-01' });
    const room = addRecipeRoom(map, mapLetterTx(map).letters, { ...init, members: ['s-02', 's-01'] });
    expect(room.id).not.toBe(old.id);
    expect(map.rooms.find((r) => r.id === old.id)?.members).not.toContain('@s02');
  });

  it('start пишется только если передан', () => {
    const a = withSessions();
    expect('start' in addRecipeRoom(a, mapLetterTx(a).letters, init)).toBe(false);
    const b = withSessions();
    const start = { by: 's-09', key: 'k1' };
    expect(addRecipeRoom(b, mapLetterTx(b).letters, { ...init, start }).start).toEqual(start);
  });

  it('системная строка о запуске упоминает сессию и рецепт', () => {
    const map = withSessions();
    const tx = mapLetterTx(map).letters;
    const room = addRecipeRoom(map, tx, init);
    const message = addRoomStartMessage(map, tx, room.id, { by: 's-02', recipeName: 'Payments' });
    expect(message.text).toContain('Started by');
    expect(message.text).toContain('@s02');
    expect(message.text).toContain('from recipe Payments');
  });
});
