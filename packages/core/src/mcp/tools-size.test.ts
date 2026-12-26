import { describe, expect, it } from 'vitest';
import { TOOLS } from './tools.js';
import { CREATE_SESSION_TOOL } from './session-tools.js';
import { CREATE_SWARM_TOOL, SWARM_ADD_TOOL } from './swarm-tools.js';
import { FLOW_TOOLS } from './flow-tools.js';
import { START_RECIPE_TOOL } from './recipe-tools.js';

/**
 * Описания инструментов уходят модели на каждом ходу каждого агента, поэтому их размер держит тест (план
 * 2026-10-27, решение 2). Потолки — от замера на 5f4dd71a: все строки `description` весили 10 226 байт,
 * JSON схем целиком — 25 742. Цель: описания не больше 5 600 байт (−45 %), JSON не больше 21 000 (−18 %).
 * Правила и исключения живут в `read_guide`, а не в описаниях.
 * Потолки подняты ровно на `get_capacity` (план 3, спека 4.3): описание 232 байта, схема целиком 386 с запятой —
 * прежний запас остался прежним.
 * Ещё подняты ровно на `plan_progress` и `plan_tasks` (задания комнаты): строки description — 357 байт, JSON обоих
 * инструментов с запятыми — 1421; запас прежний. Нужны они, чтобы агент не терял позицию на пункте плана и видел
 * свои задания, когда письмо уже прочитано.
 * Ещё подняты ровно на `backlog_take` и поле `backlog` в схеме `report` (доска задач, план 1, задача 4): строки description —
 * 147 байт (88 + 59), JSON инструмента с запятой и свойства с ключом и запятой — 539; запас прежний. Нужны они, чтобы
 * агент брал карточку по просьбе человека и сдавал её в Review отчётом.
 * Ещё подняты ровно на поле `coverage` в схеме `report` (спека «видимые дыры», 3.4): строка description — 96 байт, JSON
 * свойства с ключом и запятой — 171; запас прежний. Нужно оно, чтобы участник роя называл покрытие среза, а хост — дыры.
 * Четыре инструмента реестра MCP (T2.5) добавляют ровно 211 байт описаний и 1309 байт схем с запятыми.
 * Ещё подняты ровно на параметр `recipes` у `list_roles` (спека «рецепт по просьбе сессии», 4.2): описания — 67 байт
 * (40 в фразе инструмента и 27 в свойстве), JSON схем — 158 (118 схема свойства и запрет лишних ключей, 40 фраза); запас прежний.
 * Ещё подняты ровно на `propose_agent` (агенты Parley, этап 5, задача 5.1; решение П8): строка description — 131 байт, JSON
 * инструмента с запятой — 756; запас прежний. Нужен он, чтобы сессия, которой Codex не даёт писать вне рабочей папки, предлагала агента человеку.
 * Ещё подняты ровно на `give_to_team` (движок Flow, 7.10б.1): строка description — 138 байт, JSON инструмента с запятой — 488; запас
 * прежний. Нужен он, чтобы агент по просьбе человека отдал задачу команде.
 * Ещё подняты ровно на фразу того же `give_to_team` про ход команды (7.10б.2): 58 байт; запас прежний. Нужна она, чтобы
 * агент знал, что id занятой задачи отвечает её состоянием.
 * Ещё подняты ровно на `agents_list` и `agents_change` (план агентов, этап 4, задача 4.2г): строки description — 485 байт,
 * JSON обоих инструментов с запятыми — 1238; запас прежний. Нужны они, чтобы человек менял Agents словами.
 */
const DESCRIPTIONS_MAX_BYTES = 5600 + 232 + 357 + 147 + 96 + 211 + 67 + 131 + 138 + 58 + 485;
const SCHEMAS_MAX_BYTES = 21000 + 386 + 1421 + 539 + 171 + 1309 + 158 + 756 + 488 + 58 + 1238;

/** Сумма байт всех строк `description` на любой глубине схемы (описания свойств включены). */
function descriptionBytes(node: unknown): number {
  if (Array.isArray(node)) return node.reduce<number>((sum, item) => sum + descriptionBytes(item), 0);
  if (node === null || typeof node !== 'object') return 0;
  let sum = 0;
  for (const [key, value] of Object.entries(node)) {
    sum += key === 'description' && typeof value === 'string' ? Buffer.byteLength(value) : descriptionBytes(value);
  }
  return sum;
}

const ALL_TOOLS = [...TOOLS, CREATE_SESSION_TOOL];

describe('размер описаний инструментов MCP', () => {
  it('report и wait_for объясняют доставку нового отчёта письмом', () => {
    expect(TOOLS.find((tool) => tool.name === 'report')?.description).toContain(
      'Done/failed mails your room lead, room owner or task giver; the answer names them.',
    );
    expect(TOOLS.find((tool) => tool.name === 'wait_for')?.description).toContain(
      'via "inbox": its next report arrives there as a letter.',
    );
  });

  it(`все строки description в TOOLS и create_session — не больше ${DESCRIPTIONS_MAX_BYTES} байт`, () => {
    expect(descriptionBytes(ALL_TOOLS)).toBeLessThanOrEqual(DESCRIPTIONS_MAX_BYTES);
  });

  it(`JSON схем TOOLS и create_session целиком — не больше ${SCHEMAS_MAX_BYTES} байт`, () => {
    expect(Buffer.byteLength(JSON.stringify(ALL_TOOLS))).toBeLessThanOrEqual(SCHEMAS_MAX_BYTES);
  });
});

/**
 * Инструменты роя (спека роя v1, 4) уходят модели вместе с `create_session`, но их потолок отдельный: общие потолки выше
 * держат прежний набор и не раздвинуты.
 * Потолки подняты ровно на параметр `slice` у `swarm_add` (спека «видимые дыры», 3.3): строка description — 60 байт, JSON
 * свойства с ключом и запятой — 132; запас прежний.
 */
const SWARM_DESCRIPTIONS_MAX_BYTES = 700 + 60;
const SWARM_SCHEMAS_MAX_BYTES = 2200 + 132;
const SWARM_TOOLS = [CREATE_SWARM_TOOL, SWARM_ADD_TOOL];

describe('размер описаний инструментов роя', () => {
  it(`строки description create_swarm и swarm_add — не больше ${SWARM_DESCRIPTIONS_MAX_BYTES} байт`, () => {
    expect(descriptionBytes(SWARM_TOOLS)).toBeLessThanOrEqual(SWARM_DESCRIPTIONS_MAX_BYTES);
  });

  it(`JSON схем create_swarm и swarm_add целиком — не больше ${SWARM_SCHEMAS_MAX_BYTES} байт`, () => {
    expect(Buffer.byteLength(JSON.stringify(SWARM_TOOLS))).toBeLessThanOrEqual(SWARM_SCHEMAS_MAX_BYTES);
  });
});

/**
 * `start_recipe` (спека «рецепт по просьбе сессии», 4.1) уходит модели вместе с `create_session`, но его потолок отдельный:
 * общие потолки выше держат прежний набор. Замер: строки description — 544 байта, JSON инструмента — 1064 (1065 с запятой).
 */
const RECIPE_DESCRIPTIONS_MAX_BYTES = 544;
const RECIPE_SCHEMAS_MAX_BYTES = 1064;

describe('размер описаний инструмента start_recipe', () => {
  it(`строки description start_recipe — не больше ${RECIPE_DESCRIPTIONS_MAX_BYTES} байт`, () => {
    expect(descriptionBytes(START_RECIPE_TOOL)).toBeLessThanOrEqual(RECIPE_DESCRIPTIONS_MAX_BYTES);
  });

  it(`JSON start_recipe целиком — не больше ${RECIPE_SCHEMAS_MAX_BYTES} байт`, () => {
    expect(Buffer.byteLength(JSON.stringify(START_RECIPE_TOOL))).toBeLessThanOrEqual(RECIPE_SCHEMAS_MAX_BYTES);
  });
});

/** Инструменты этапа флоу видит только его сессия, поэтому общие потолки ради них не подняты. */
describe('размер описаний инструментов этапа флоу', () => {
  it('описания — не больше 480 байт, JSON схем — не больше 2050', () => {
    expect(descriptionBytes(FLOW_TOOLS)).toBeLessThanOrEqual(480);
    expect(Buffer.byteLength(JSON.stringify(FLOW_TOOLS))).toBeLessThanOrEqual(2050);
    expect(TOOLS.filter(({ name }) => name.startsWith('task_'))).toEqual([]);
  });
});
