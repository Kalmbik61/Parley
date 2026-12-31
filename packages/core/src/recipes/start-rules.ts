import { createHash } from 'node:crypto';
import { RESOURCE_WINDOW_MS } from '../work/resource-policy.js';
import { isRoomArchived } from '../work/rooms.js';
import { swarmOfSession } from '../work/swarms.js';
import type { Room, RoomMode, SessionRole, WorkMap, WorkSession } from '../work/types.js';

/** Запусков рецепта на работу за скользящий час (спека 5.3). */
export const RECIPE_STARTS_PER_HOUR = 3;
/** Режимы, где работа назначается только после приёмки плана человеком (спека 5.2). */
export const RECIPE_STARTABLE_MODES: readonly RoomMode[] = ['checklist', 'verified'];
/** Встроенные роли, которым запуск рецепта закрыт даже в сессии человека (спека 5.1). */
export const RECIPE_REFUSED_BUILTIN_ROLES: readonly string[] = ['executor', 'verifier', 'researcher', 'reviewer', 'critic', 'debugger'];

export type RecipeStartRefusal = {
  code: 'caller-unavailable' | 'workspace-archived' | 'recipe-session' | 'origin' | 'swarm' | 'recipe-room' | 'role' | 'mode' | 'recipe-limit';
  message: string;
};

const refuse = (code: RecipeStartRefusal['code'], message: string): RecipeStartRefusal => ({ code, message });

/** Ключ повтора: вызывающий, рецепт и цель без пробелов по краям. */
export function recipeStartKey(callerId: string, recipeId: string, goal: string): string {
  const hash = createHash('sha256').update(`${callerId}\n${recipeId}\n${goal.trim()}`).digest('hex');
  return `s:${hash.slice(0, 32)}`;
}

/** Может ли роль запускать рецепт: без роли, `parley`/`claude`/`codex` и встроенные кроме шести закрытых. */
export function roleMayStartRecipe(role: SessionRole | null | undefined): boolean {
  if (role == null) return true;
  if (role.source !== 'builtin') return true;
  return !RECIPE_REFUSED_BUILTIN_ROLES.includes(role.name);
}

/** Для скрытия инструмента: хост этой сессии всегда откажет (роль или происхождение). */
export function recipeToolHidden(session: Pick<WorkSession, 'role' | 'origin' | 'createdBy' | 'recipeStart' | 'planStep'>): boolean {
  return (
    !roleMayStartRecipe(session.role) ||
    session.origin !== undefined ||
    (typeof session.createdBy === 'string' && session.createdBy !== '') ||
    session.recipeStart !== undefined ||
    session.planStep !== undefined
  );
}

/**
 * План с заданиями — только сессии, которую начал человек (не агент, не рецепт, не рой). Роль не проверяется: исполнителей
 * раздаёт верхний уровень, кем бы он ни был. `planStep` — отдельно от `createdBy`: тот обнуляется с удалением хозяина.
 */
export function mayPublishTaskPlan(map: WorkMap, sessionId: string): boolean {
  const session = map.sessions.find((candidate) => candidate.id === sessionId);
  return (
    session !== undefined &&
    session.origin === undefined &&
    !session.createdBy &&
    session.recipeStart === undefined &&
    session.planStep === undefined &&
    swarmOfSession(map, sessionId) === null
  );
}

const ORIGIN_TEXT: Record<string, string> = {
  agent: 'another session',
  swarm: 'a swarm',
  engine: 'the autonomous engine',
  assistant: 'the assistant',
  board: 'the board',
};

/** Допуск вызывающего: происхождение, затем роль (спека 5.1); порядок отказов закреплён. */
export function checkRecipeCaller(map: WorkMap, callerId: string): RecipeStartRefusal | null {
  const session = map.sessions.find((candidate) => candidate.id === callerId);
  if (session === undefined || session.lifecycle === 'closed') {
    return refuse('caller-unavailable', 'caller-unavailable: this session is no longer available.');
  }
  if (map.work.status === 'archived') return refuse('workspace-archived', 'workspace-archived: the workspace is archived.');
  if (session.recipeStart !== undefined) {
    return refuse(
      'recipe-session',
      `recipe-session: ${callerId} was created by a recipe start; it cannot start another recipe. Ask the room owner or the human.`,
    );
  }
  if (session.origin !== undefined) {
    const by = ORIGIN_TEXT[session.origin] ?? session.origin;
    return refuse('origin', `origin: ${callerId} was created by ${by}; only a session the human started may start a recipe. Ask the human.`);
  }
  if (typeof session.createdBy === 'string' && session.createdBy !== '') {
    return refuse(
      'origin',
      `origin: ${callerId} was created by ${session.createdBy}; only a session the human started may start a recipe. Ask the human.`,
    );
  }
  if (session.planStep !== undefined) {
    return refuse(
      'origin',
      `origin: ${callerId} was created for a step of another session's plan; only a session the human started may start a recipe. Ask the human.`,
    );
  }
  if (swarmOfSession(map, callerId) !== null) return refuse('swarm', 'swarm: swarm members cannot start recipes.');
  const recipeRoom = map.rooms.find((room) => room.recipe != null && room.members.includes(callerId));
  if (recipeRoom !== undefined) {
    return refuse(
      'recipe-room',
      `recipe-room: ${callerId} is a member of recipe room ${recipeRoom.id}; a recipe room cannot start another recipe. Ask the human.`,
    );
  }
  if (!roleMayStartRecipe(session.role)) {
    const name = session.role?.name ?? '';
    return refuse('role', `role: start_recipe is not for the built-in ${name} role; ask the human or a session that leads or plans.`);
  }
  return null;
}

/** Режим рецепта: только с приёмкой плана (спека 5.2). */
export function checkRecipeMode(recipe: { id: string; mode: RoomMode }): RecipeStartRefusal | null {
  if (RECIPE_STARTABLE_MODES.includes(recipe.mode)) return null;
  return refuse(
    'mode',
    `mode: recipe ${recipe.id} runs in ${recipe.mode} mode, where work starts without a plan the human accepts; ask the human to start it from the New session or room dialog.`,
  );
}

const inWindow = (iso: string, now: number): boolean => {
  const at = Date.parse(iso);
  return Number.isFinite(at) && now - at < RESOURCE_WINDOW_MS;
};

/**
 * Число запусков за час: комнаты со `start`, упавшие попытки без комнаты и идущие в этом процессе (спека 5.3).
 * `continuing` — ключ, чей незаконченный запуск продолжает этот вызов: его упавшая попытка уже занимает место, и повтор
 * не отказывается из-за своего же места. Комнаты со `start` считаются все, с этим ключом тоже.
 */
export function checkRecipeStartRate(
  map: WorkMap,
  inFlight: ReadonlySet<string>,
  now: number,
  continuing?: string,
): RecipeStartRefusal | null {
  const counted = new Set<string>();
  let count = 0;
  for (const room of map.rooms) {
    if (room.start === undefined || !inWindow(room.createdAt, now)) continue;
    count += 1;
    counted.add(room.start.key);
  }
  const failed = new Set<string>();
  for (const session of map.sessions) {
    const start = session.recipeStart;
    if (start === undefined || !inWindow(start.at, now) || counted.has(start.key) || start.key === continuing) continue;
    failed.add(start.key);
  }
  count += failed.size;
  for (const key of inFlight) if (!counted.has(key) && !failed.has(key)) count += 1;
  if (count < RECIPE_STARTS_PER_HOUR) return null;
  return refuse(
    'recipe-limit',
    `recipe-limit: ${count} recipe starts in this workspace in the last hour (limit ${RECIPE_STARTS_PER_HOUR}). Wait, use a room you own, or ask the human.`,
  );
}

/** Комната этого запуска, если она не в архиве. */
export function roomByStartKey(map: WorkMap, key: string): Room | null {
  return map.rooms.find((room) => room.start?.key === key && !isRoomArchived(room)) ?? null;
}

/** Строка запуска → id живой сессии этого ключа вне комнат (для повтора после падения). */
export function sessionsByStartKey(map: WorkMap, key: string): Map<number, string> {
  const result = new Map<number, string>();
  for (const session of map.sessions) {
    if (session.recipeStart?.key !== key || session.lifecycle === 'closed') continue;
    if (map.rooms.some((room) => room.members.includes(session.id))) continue;
    result.set(session.recipeStart.row, session.id);
  }
  return result;
}
