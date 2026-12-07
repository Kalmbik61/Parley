import { describe, expect, it } from 'vitest';
import { addSession } from '../work/map.js';
import { addRoom } from '../work/rooms.js';
import type { NewSession } from '../work/map.js';
import type { SessionRole, WorkMap } from '../work/types.js';
import {
  checkRecipeCaller,
  checkRecipeMode,
  checkRecipeStartRate,
  recipeStartKey,
  recipeToolHidden,
  roleMayStartRecipe,
  roomByStartKey,
  sessionsByStartKey,
  RECIPE_REFUSED_BUILTIN_ROLES,
} from './start-rules.js';

const NOW = Date.parse('2026-12-07T12:00:00.000Z');
const ago = (minutes: number): string => new Date(NOW - minutes * 60_000).toISOString();

const emptyMap = (): WorkMap => ({
  schemaVersion: 2,
  work: { id: 'w-0001', title: 'w', goal: '', status: 'active', createdAt: ago(600), updatedAt: ago(600) },
  sessions: [],
  rooms: [],
});

const withSession = (extra: Partial<NewSession> = {}) => {
  const map = emptyMap();
  const session = addSession(map, { provider: 'claude', label: 'a', task: 'x', ...extra });
  return { map, id: session.id };
};
const role = (source: SessionRole['source'], name: string): SessionRole => ({ source, name });
const archive = (map: WorkMap, id: string): void => {
  map.rooms.find((room) => room.id === id)!.archivedAt = ago(1);
};

describe('допуск вызывающего', () => {
  it('сессия человека без роли, с parley:helper и builtin:planner — допуск', () => {
    expect(checkRecipeCaller(withSession().map, 's-01')).toBeNull();
    expect(checkRecipeCaller(withSession({ role: role('parley', 'helper') }).map, 's-01')).toBeNull();
    expect(checkRecipeCaller(withSession({ role: role('builtin', 'planner') }).map, 's-01')).toBeNull();
  });

  it('шесть запрещённых встроенных ролей у сессии человека — role', () => {
    expect(RECIPE_REFUSED_BUILTIN_ROLES).toHaveLength(6);
    for (const name of RECIPE_REFUSED_BUILTIN_ROLES) {
      const { map, id } = withSession({ role: role('builtin', name) });
      expect(checkRecipeCaller(map, id)).toEqual({
        code: 'role',
        message: `role: start_recipe is not for the built-in ${name} role; ask the human or a session that leads or plans.`,
      });
    }
  });

  it('origin agent с builtin:feature-lead — origin', () => {
    const { map, id } = withSession({ origin: 'agent', role: role('builtin', 'feature-lead') });
    expect(checkRecipeCaller(map, id)).toEqual({
      code: 'origin',
      message: `origin: ${id} was created by another session; only a session the human started may start a recipe. Ask the human.`,
    });
  });

  it('origin assistant, engine, swarm, board — свои тексты; незнакомое значение — как есть', () => {
    const texts: Record<string, string> = {
      assistant: 'the assistant',
      engine: 'the autonomous engine',
      swarm: 'a swarm',
      board: 'the board',
      'new-path': 'new-path',
    };
    for (const [origin, text] of Object.entries(texts)) {
      const { map, id } = withSession({ origin });
      expect(checkRecipeCaller(map, id)).toEqual({
        code: 'origin',
        message: `origin: ${id} was created by ${text}; only a session the human started may start a recipe. Ask the human.`,
      });
    }
  });

  it('старая сессия без origin, но с createdBy — origin с id создателя', () => {
    const { map, id } = withSession({ createdBy: 's-09' });
    expect(checkRecipeCaller(map, id)).toEqual({
      code: 'origin',
      message: `origin: ${id} was created by s-09; only a session the human started may start a recipe. Ask the human.`,
    });
  });

  it('нет сессии или closed — caller-unavailable; архив работы — workspace-archived', () => {
    expect(checkRecipeCaller(emptyMap(), 's-99')).toEqual({
      code: 'caller-unavailable',
      message: 'caller-unavailable: this session is no longer available.',
    });
    const closed = withSession();
    closed.map.sessions[0]!.lifecycle = 'closed';
    expect(checkRecipeCaller(closed.map, closed.id)?.code).toBe('caller-unavailable');
    const archived = withSession();
    archived.map.work.status = 'archived';
    expect(checkRecipeCaller(archived.map, archived.id)).toEqual({
      code: 'workspace-archived',
      message: 'workspace-archived: the workspace is archived.',
    });
  });

  it('recipeStart — recipe-session', () => {
    const { map, id } = withSession({ recipeStart: { key: 's:a', row: 0, at: ago(1) } });
    expect(checkRecipeCaller(map, id)).toEqual({
      code: 'recipe-session',
      message: `recipe-session: ${id} was created by a recipe start; it cannot start another recipe. Ask the room owner or the human.`,
    });
  });

  it('участник комнаты с рецептом — recipe-room; королева роя без origin — swarm', () => {
    const { map, id } = withSession();
    const room = addRoom(map, {
      title: 'r',
      creator: 'human',
      members: [id],
      recipe: { id: 'builtin:debug', name: 'Debug', playbook: '' } as never,
    });
    expect(checkRecipeCaller(map, id)).toEqual({
      code: 'recipe-room',
      message: `recipe-room: ${id} is a member of recipe room ${room.id}; a recipe room cannot start another recipe. Ask the human.`,
    });
    const swarmed = withSession();
    swarmed.map.swarms = [{ members: [{ sessionId: swarmed.id, role: 'queen' }] } as never];
    expect(checkRecipeCaller(swarmed.map, swarmed.id)).toEqual({
      code: 'swarm',
      message: 'swarm: swarm members cannot start recipes.',
    });
  });
});

describe('роль и скрытие инструмента', () => {
  it('roleMayStartRecipe', () => {
    expect(roleMayStartRecipe(null)).toBe(true);
    expect(roleMayStartRecipe(undefined)).toBe(true);
    expect(roleMayStartRecipe(role('builtin', 'architect'))).toBe(true);
    expect(roleMayStartRecipe(role('claude', 'executor'))).toBe(true);
    expect(roleMayStartRecipe(role('builtin', 'executor'))).toBe(false);
  });

  it('recipeToolHidden: ложно для человека и planner, истинно для executor, origin, createdBy, recipeStart', () => {
    expect(recipeToolHidden({ role: null })).toBe(false);
    expect(recipeToolHidden({ role: role('builtin', 'planner') })).toBe(false);
    expect(recipeToolHidden({ createdBy: null })).toBe(false);
    expect(recipeToolHidden({ role: role('builtin', 'executor') })).toBe(true);
    expect(recipeToolHidden({ origin: 'agent' })).toBe(true);
    expect(recipeToolHidden({ createdBy: 's-02' })).toBe(true);
    expect(recipeToolHidden({ recipeStart: { key: 'k', row: 0, at: ago(1) } })).toBe(true);
  });
});

describe('режим рецепта', () => {
  it('free и discussion — mode, остальные — null', () => {
    for (const mode of ['free', 'discussion'] as const) {
      expect(checkRecipeMode({ id: 'builtin:review', mode })).toEqual({
        code: 'mode',
        message: `mode: recipe builtin:review runs in ${mode} mode, where work starts without a plan the human accepts; ask the human to start it from the New session or room dialog.`,
      });
    }
    for (const mode of ['checklist', 'verified', 'autonomous'] as const) {
      expect(checkRecipeMode({ id: 'x', mode })).toBeNull();
    }
  });
});

const startedRoom = (map: WorkMap, key: string, minutesAgo: number) => {
  const room = addRoom(map, { title: 'r', creator: 'human', members: [] }, ago(minutesAgo));
  room.start = { by: 's-01', key };
  return room;
};
const failedStart = (map: WorkMap, key: string, row: number, minutesAgo: number) =>
  addSession(map, { provider: 'claude', label: 'a', task: 'x', recipeStart: { key, row, at: ago(minutesAgo) } });

describe('число запусков', () => {
  it('две комнаты за 59 минут и упавшая попытка — recipe-limit; сессии одного ключа — один запуск', () => {
    const map = emptyMap();
    startedRoom(map, 'k1', 59);
    startedRoom(map, 'k2', 10);
    failedStart(map, 'k3', 0, 5);
    failedStart(map, 'k3', 1, 5);
    expect(checkRecipeStartRate(map, new Set(), NOW)).toEqual({
      code: 'recipe-limit',
      message: 'recipe-limit: 3 recipe starts in this workspace in the last hour (limit 3). Wait, use a room you own, or ask the human.',
    });
  });

  it('комната старше часа не считается; идущий запуск считается, если его нет среди прочих', () => {
    const map = emptyMap();
    startedRoom(map, 'k1', 61);
    startedRoom(map, 'k2', 10);
    failedStart(map, 'k3', 0, 5);
    expect(checkRecipeStartRate(map, new Set(), NOW)).toBeNull();
    expect(checkRecipeStartRate(map, new Set(['k3']), NOW)).toBeNull();
    expect(checkRecipeStartRate(map, new Set(['k4']), NOW)?.code).toBe('recipe-limit');
  });

  it('три цикла «запуск и архив» одной цели за час — четвёртый recipe-limit', () => {
    const map = emptyMap();
    const rooms = [50, 30, 10].map((minutes) => startedRoom(map, 'same', minutes));
    archive(map, rooms[0]!.id);
    archive(map, rooms[1]!.id);
    expect(checkRecipeStartRate(map, new Set(), NOW)?.code).toBe('recipe-limit');
  });
});

describe('продолжение незаконченного запуска', () => {
  it('две комнаты и упавший запуск K: с continuing K — допуск, без него — recipe-limit', () => {
    const map = emptyMap();
    startedRoom(map, 'k1', 40);
    startedRoom(map, 'k2', 20);
    failedStart(map, 'K', 0, 5);
    expect(checkRecipeStartRate(map, new Set(), NOW)?.code).toBe('recipe-limit');
    expect(checkRecipeStartRate(map, new Set(), NOW, 'K')).toBeNull();
  });

  it('три комнаты в окне и сессии K старше окна — recipe-limit и с continuing K', () => {
    const map = emptyMap();
    for (const minutes of [50, 30, 10]) startedRoom(map, `k${minutes}`, minutes);
    failedStart(map, 'K', 0, 90);
    expect(checkRecipeStartRate(map, new Set(), NOW, 'K')?.code).toBe('recipe-limit');
  });

  it('комната с ключом K считается и при continuing K; другой упавший ключ J считается', () => {
    const map = emptyMap();
    startedRoom(map, 'K', 30);
    startedRoom(map, 'k2', 20);
    failedStart(map, 'J', 0, 5);
    expect(checkRecipeStartRate(map, new Set(), NOW, 'K')?.code).toBe('recipe-limit');
    const other = emptyMap();
    startedRoom(other, 'k1', 30);
    failedStart(other, 'J', 0, 10);
    failedStart(other, 'K', 0, 5);
    expect(checkRecipeStartRate(other, new Set(), NOW, 'K')).toBeNull();
    expect(checkRecipeStartRate(other, new Set(['k4']), NOW, 'K')?.code).toBe('recipe-limit');
  });
});

describe('поиск по ключу', () => {
  it('roomByStartKey не находит комнату в архиве', () => {
    const map = emptyMap();
    const room = startedRoom(map, 'k', 5);
    expect(roomByStartKey(map, 'k')?.id).toBe(room.id);
    archive(map, room.id);
    expect(roomByStartKey(map, 'k')).toBeNull();
  });

  it('sessionsByStartKey пропускает закрытые и состоящие в комнате (в том числе архивной)', () => {
    const map = emptyMap();
    const free = failedStart(map, 'k', 0, 1);
    const closed = failedStart(map, 'k', 1, 1);
    const roomed = failedStart(map, 'k', 2, 1);
    failedStart(map, 'other', 3, 1);
    closed.lifecycle = 'closed';
    const room = addRoom(map, { title: 'r', creator: 'human', members: [roomed.id] });
    archive(map, room.id);
    expect([...sessionsByStartKey(map, 'k')]).toEqual([[0, free.id]]);
  });
});

describe('recipeStartKey', () => {
  it('не зависит от пробелов по краям цели и различается по вызывающему', () => {
    const key = recipeStartKey('s-01', 'builtin:debug', 'fix it');
    expect(key).toMatch(/^s:[0-9a-f]{32}$/);
    expect(recipeStartKey('s-01', 'builtin:debug', '  fix it\n')).toBe(key);
    expect(recipeStartKey('s-02', 'builtin:debug', 'fix it')).not.toBe(key);
    expect(recipeStartKey('s-01', 'builtin:review', 'fix it')).not.toBe(key);
  });
});
