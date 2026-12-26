/**
 * Запуск рецепта комнаты с хоста (спека запуска рецепта, 3, 5, 6): сессия-вызывающий (`start_recipe`) — а позже доска —
 * получает сессии рецепта и комнату, которой вызывающий владеет. Порядок шагов и отказов — контракт спеки:
 * разбор → ключ → замок на ключ → свежая карта (готовая комната, допуск, лимит в час) → каталог и режим → строки →
 * бюджет до первой сессии → сессии по очереди → одна запись карты с комнатой, системной строкой и письмом ведущему.
 *
 * Восстановление: каждая созданная сессия несёт `recipeStart {key, row, at}`. Повтор с тем же ключом (после частичного
 * сбоя или перезапуска хоста) берёт живые сессии ключа вне комнат на их строки и создаёт только недостающие. Замок на
 * ключ — в памяти процесса: два одновременных одинаковых вызова дают одну комнату.
 */

import {
  addRecipeRoom,
  addRoomStartMessage,
  addSystemMessage,
  assertMessageBudget,
  checkRecipeCaller,
  checkRecipeMode,
  checkRecipeStartRate,
  deniedForAgent,
  isGitRepo,
  limitsFromConfig,
  listRecipeCatalog,
  loadConfig,
  RATE_WINDOW_MS,
  readMap,
  recentCreations,
  recipeLaunchRows,
  launchEffort,
  launchModel,
  recipeStartKey,
  resourceStatus,
  ResourceDeniedError,
  roleFromId,
  roomByStartKey,
  roomOfSession,
  sessionsByStartKey,
  snapshotRecipe,
  teamStartFits,
  updateMap,
} from '@parley/core';
import type { LetterTx, ProviderRow, RecipeDefinition, RecipeLaunchRow, ResourceLimits, RoleCatalog, Room, WorkMap } from '@parley/core';
import { HostError } from '../errors.js';
import type { CreatedSession, CreateSessionInput } from '../sessions/sessions-service.js';

/** Зависимости собирает host.ts рядом с маршрутами агента. */
export interface RecipeStarterDeps {
  /** `sessionsService.create` — тот же путь, что у create_session и диалога. */
  createSession(input: CreateSessionInput): Promise<CreatedSession>;
  /** Общий кэш каталога ролей хоста. */
  roleCatalog(cwd: string): Promise<RoleCatalog>;
  /** Строки провайдеров, как у `/agent/providers`. */
  providers(): Promise<ProviderRow[]>;
  now(): number;
}

/** Объединение открыто для расширения: ветку `board` строит план доски. */
export type RecipeStarterKind =
  | { kind: 'session'; sessionId: string }
  | { kind: 'board'; cardId: string };

export interface StartRecipeInput {
  projectPath: string;
  workId: string;
  /** `builtin:plan-build` или `project:<имя>`. */
  recipeId: string;
  /** 1..4096 знаков; уходит ведущему письмом. */
  goal: string;
  starter: RecipeStarterKind;
  /** План доски. Ключ повтора; сессия его не передаёт — хост считает его сам (спека 5.6). */
  key?: string;
  /** План доски. Текст, который дописывается в задачу каждого участника. */
  brief?: string;
  /** До 120 знаков; по умолчанию `${имя рецепта}: ${первые 60 знаков цели}`. */
  title?: string;
  /** Провайдер строк, где рецепт его не задал. Нет — провайдер вызывающей сессии. */
  provider?: string;
}

export interface StartRecipeResult {
  workId: string;
  roomId: string;
  leadSessionId: string;
  /** В порядке строк рецепта (count раскрыт). */
  sessionIds: string[];
  recipeId: string;
  mode: 'discussion' | 'free' | 'checklist' | 'verified' | 'autonomous';
  /** true — комната с этим ключом уже была; ничего не создано. */
  existing: boolean;
  /** Есть, только если непусто: сессии, чей запуск встал в очередь машины. */
  queued?: Record<string, 'machine-limit' | 'memory-critical'>;
  /** Есть, только если непусто: сессии, ждущие согласия человека. */
  held?: Record<string, 'folder-trust' | 'project-mcp'>;
}

export interface RecipeStarter {
  start(input: StartRecipeInput): Promise<StartRecipeResult>;
}

/** Сколько второй такой же вызов ждёт первый (спека 5.6). */
export const RECIPE_START_WAIT_MS = 300_000;
const GOAL_MAX = 4096;
const TITLE_MAX = 120;
const RECIPE_ID_MAX = 200;
const KEY_MAX = 200;
const BRIEF_MAX = 4096;
/** Ключ доски (спека диспетчера, «Интерфейс с sg-98»): `board:<cardId>:<id записи>-<попытка>`. */
const BOARD_KEY = /^board:([A-Za-z0-9_-]+):[A-Za-z0-9_]+-[0-9]+$/;
const TITLE_GOAL_CHARS = 60;

/** Отказ с кодом из таблицы спеки: текст уже начинается с `<code>: `. */
const refusal = (code: string, message: string, extra: Record<string, unknown> = {}, wire: 'bad_request' | 'conflict' | 'internal' = 'bad_request'): HostError =>
  new HostError(wire, message, { code, ...extra });

const badRequest = (text: string): HostError => refusal('bad_request', `bad_request: ${text}`);

/** Тот же текст, что у `checkRecipeCaller` (core, start-rules.ts). */
const ARCHIVED = 'workspace-archived: the workspace is archived.';

/** Бюджет работы или комнаты — код `ResourceDeniedCode` и текст `deniedForAgent`. */
const budgetRefusal = (error: ResourceDeniedError): HostError =>
  refusal(error.code, `${error.code}: ${deniedForAgent(error)}`, { scope: error.scope, used: error.used, limit: error.limit });

/** Служебное исключение проверки бюджета писем: запись карты, которая ничего не пишет (образец `NothingToDeliver`). */
class BudgetProbeDone extends Error {}

/**
 * Личный потолок писем сессии — то же правило и тот же текст, что `assertRate` канала агента (`send_message`,
 * `create_room`): письмо с целью идёт от вызывающего и тратит его час.
 */
function assertCallerRate(letters: LetterTx, sessionId: string, limit: number, now: number): void {
  const recent = letters.count({ from: sessionId, sinceAt: new Date(now - RATE_WINDOW_MS).toISOString() });
  if (recent + 1 > limit) {
    throw refusal(
      'messages',
      `messages: too many messages: ${recent} from this session in the last hour (limit ${limit}); call report and turn to the human`,
      { scope: 'session', used: recent, limit },
    );
  }
}

/** Проверка входа (шаг 1): `goal` 1..4096, `title` до 120, `recipeId` и `provider` — непустые строки. */
function parseInput(input: StartRecipeInput): void {
  if (typeof input.recipeId !== 'string' || input.recipeId.trim() === '' || input.recipeId.length > RECIPE_ID_MAX) {
    throw badRequest(`recipe must be a nonempty string of at most ${RECIPE_ID_MAX} characters.`);
  }
  if (typeof input.goal !== 'string' || input.goal.trim() === '' || input.goal.length > GOAL_MAX) {
    throw badRequest(`goal must be a nonempty string of at most ${GOAL_MAX} characters.`);
  }
  if (input.title !== undefined && (typeof input.title !== 'string' || input.title.trim() === '' || input.title.length > TITLE_MAX)) {
    throw badRequest(`title must be a nonempty string of at most ${TITLE_MAX} characters.`);
  }
  if (input.provider !== undefined && (typeof input.provider !== 'string' || input.provider.trim() === '')) {
    throw badRequest('provider must be a nonempty string.');
  }
}

/** Вход доски: ключ по форме и той же карточки, `brief` до 4096, провайдер обязателен (вызывающей сессии нет). */
function parseBoardInput(input: StartRecipeInput, cardId: string): string {
  const key = input.key;
  if (typeof key !== 'string' || key.length > KEY_MAX || BOARD_KEY.exec(key)?.[1] !== cardId) {
    throw badRequest(`key must have the form board:${cardId}:<record>-<attempt>.`);
  }
  if (input.brief !== undefined && (typeof input.brief !== 'string' || input.brief.length > BRIEF_MAX)) {
    throw badRequest(`brief must be a string of at most ${BRIEF_MAX} characters.`);
  }
  if (input.provider === undefined) throw badRequest('provider is required for a board start.');
  return key;
}

/** Ответ по готовой комнате ключа: сессии — участники в порядке строк запуска. */
function existingResult(map: WorkMap, room: Room, key: string, recipeId: string): StartRecipeResult {
  const rowOf = (id: string): number => {
    const start = map.sessions.find((session) => session.id === id)?.recipeStart;
    return start?.key === key ? start.row : Number.MAX_SAFE_INTEGER;
  };
  const sessionIds = [...room.members].sort((a, b) => rowOf(a) - rowOf(b));
  return {
    workId: map.work.id,
    roomId: room.id,
    leadSessionId: room.lead ?? sessionIds[0] ?? '',
    sessionIds,
    recipeId: room.recipe?.id ?? recipeId,
    mode: room.mode ?? 'free',
    existing: true,
  };
}

const rowName = (index: number): string => `row ${index + 1}`;

/** Задача сессии (спека 5.5): агентской сессии она обязательна, хост пишет её сам. */
function memberTask(recipe: RecipeDefinition, lead: boolean, starter: string, brief?: string): string {
  const task = lead
    ? `You lead a Parley room started from the recipe "${recipe.name}" by ${starter}. Its goal arrives as a letter in a moment; the playbook is in your Parley context or arrives as a letter. Wait with wait_for("inbox", 1500), then plan with the human.`
    : `You are a participant of a Parley room started from the recipe "${recipe.name}". Your part arrives from the room lead as a letter: wait for it with wait_for("inbox", 1500).`;
  // Доска дописывает текст карточки в задачу каждого участника (спека 3, поле `brief`).
  return brief === undefined || brief.trim() === '' ? task : `${task}\n\n${brief}`;
}

/**
 * Модель и усилие строки — только тронутые рецептом (спека 5.5): модель, если она есть в списке провайдера (или qwen
 * без списка); усилие, если оно есть среди уровней модели. Явный `null` рецепта — «по умолчанию» и уходит как есть.
 * Значение вне списка не уходит вовсе: строка запускается без него, а не падает `bad_request`.
 */
function modelChoice(row: RecipeLaunchRow, info: ProviderRow | undefined): Pick<CreateSessionInput, 'model' | 'effort'> {
  const choice: Pick<CreateSessionInput, 'model' | 'effort'> = {};
  if (row.modelTouched) {
    const model = row.model === null ? null : launchModel(row.model, info);
    if (row.model === null || model !== null) choice.model = model;
  }
  if (row.effortTouched) {
    const effort = row.effort === null ? null : launchEffort(row.model, row.effort, info);
    if (row.effort === null || effort !== null) choice.effort = effort;
  }
  return choice;
}

/** Бюджет до первой сессии (спека 5.4): команда из `count` новых сессий и одно письмо вызывающего. */
function assertTeamBudget(map: WorkMap, callerId: string | null, count: number, limits: ResourceLimits, now: number): void {
  if (count === 0) return;
  // `teamStartFits` читает только слоты и запуски; письма проверяет `assertMessageBudget` по хранилищу писем.
  const status = resourceStatus({ ...map, messages: [] }, limits, now);
  const fit = teamStartFits(status, count, limits.roomConcurrent);
  if (!fit.fits && fit.reason !== null) {
    const scope = fit.scope ?? 'work';
    const limit = scope === 'room' ? limits.roomConcurrent : fit.reason === 'launches' ? limits.workLaunches : limits.workConcurrent;
    throw new ResourceDeniedError(fit.reason, scope, scope === 'room' ? count : limit - fit.remaining, limit);
  }
  const used = recentCreations(map, 'session', now);
  if (used + count > limits.workNewSessions) throw new ResourceDeniedError('new-sessions', 'work', used, limits.workNewSessions);
  const room = callerId === null ? null : roomOfSession(map, callerId);
  if (room !== null) {
    const roomUsed = recentCreations(map, 'session', now, room);
    if (roomUsed + count > limits.roomNewSessions) throw new ResourceDeniedError('new-sessions', 'room', roomUsed, limits.roomNewSessions);
  }
}

export function createRecipeStarter(deps: RecipeStarterDeps): RecipeStarter {
  /** Запуски, идущие в этом процессе: ключ → его исход. Запись снимается в `finally` того же запуска. */
  const inFlight = new Map<string, Promise<StartRecipeResult>>();

  async function waitForSame(running: Promise<StartRecipeResult>): Promise<StartRecipeResult> {
    let timer: NodeJS.Timeout | undefined;
    const timeout = new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(refusal(
        'starting',
        'starting: a start with the same recipe and goal is still in progress; call start_recipe again in a minute.',
        {},
        'conflict',
      )), RECIPE_START_WAIT_MS);
    });
    try {
      return await Promise.race([running, timeout]);
    } finally {
      clearTimeout(timer);
    }
  }

  /**
   * `callerId` — сессия-вызывающий; `null` — доска (спека 3, «Для доски»): без допуска вызывающего, режима и бюджета писем;
   * работа в архиве и бюджет всей команды — до первой сессии; сессии `launchBy: 'board'`; комната человека; цель — от `human`.
   */
  async function run(input: StartRecipeInput, callerId: string | null, key: string): Promise<StartRecipeResult> {
    const { projectPath, workId } = input;
    const goal = input.goal.trim();
    const now = deps.now();
    const board = input.starter.kind === 'board' ? input.starter.cardId : null;

    // Шаг 4: свежая карта — готовая комната ключа, допуск вызывающего, лимит запусков в час.
    const map = await readMap(projectPath, workId);
    const ready = roomByStartKey(map, key);
    if (ready !== null) return existingResult(map, ready, key, input.recipeId);
    if (callerId === null) {
      if (map.work.status === 'archived') throw refusal('workspace-archived', ARCHIVED);
    } else {
      const callerRefusal = checkRecipeCaller(map, callerId);
      if (callerRefusal !== null) throw refusal(callerRefusal.code, callerRefusal.message);
    }
    // Повтор незаконченного запуска не отказывается из-за своего же места: его упавшая попытка уже посчитана.
    const others = new Set([...inFlight.keys()].filter((other) => other !== key));
    const rate = checkRecipeStartRate(map, others, now, key);
    if (rate !== null) throw refusal(rate.code, rate.message);
    const caller = callerId === null ? undefined : map.sessions.find((session) => session.id === callerId)!;

    // Шаг 5: каталог (роли — по рабочему каталогу вызывающего, как `list_roles`) и режим рецепта.
    const roles = await deps.roleCatalog(caller?.worktree?.path ?? projectPath);
    const catalog = await listRecipeCatalog({ projectPath, roles });
    const entry = catalog.entries.find((candidate) => candidate.status === 'valid' && candidate.recipe.id === input.recipeId);
    if (catalog.entries.some((candidate) => candidate.status === 'invalid' && candidate.id === input.recipeId && candidate.diagnostic.code === 'retired-mode')) {
      throw refusal('mode', `mode: recipe ${input.recipeId} uses the Autonomous mode, which was removed; ask the human to set another mode in its file.`);
    }
    if (entry === undefined || entry.status !== 'valid') {
      throw refusal('recipe-missing', `recipe-missing: there is no valid recipe ${input.recipeId}; find one with list_roles {recipes: ""}.`);
    }
    const { recipe } = entry;
    // Режим проверяется только для сессии: Delegate человека и есть его «Go» (доска запускает и free, и discussion).
    const modeRefusal = callerId === null ? null : checkRecipeMode(recipe);
    if (modeRefusal !== null) throw refusal(modeRefusal.code, modeRefusal.message);
    const notReady = (index: number, role: string, status: string): HostError =>
      refusal('recipe-not-ready', `recipe-not-ready: ${rowName(index)} (${role}) is ${status}; fix the recipe or ask the human.`, { row: index + 1 });
    entry.agents.forEach((agent, index) => {
      if (agent.status !== 'ready') throw notReady(index, agent.choice.role, agent.status);
    });

    // Шаг 6: строки запуска — общие правила окна и хоста; провайдер строки должен быть доступен на машине.
    const providers = await deps.providers();
    const rows = recipeLaunchRows(
      { agents: entry.agents.map(({ choice, status, resolved }) => ({ choice, status, resolved: resolved === null ? null : { provider: resolved.provider, model: resolved.model, effort: resolved.effort, readOnly: resolved.readOnly } })) },
      { providers, fallbackProvider: input.provider ?? caller!.provider },
    );
    rows.forEach((row, index) => {
      if (row.status !== 'ready') throw notReady(index, row.role ?? row.roleMissing ?? '', row.status);
      const info = row.provider === null ? undefined : providers.find((provider) => provider.id === row.provider);
      if (row.provider === null || info?.available !== true) {
        throw refusal('provider', `provider: provider "${row.provider ?? ''}" for ${rowName(index)} is not available on this machine; pick another with provider.`, { row: index + 1 });
      }
    });

    // Шаг 7: бюджет до первой сессии — по свежей карте; письмо с целью проверяется пробной записью, которая ничего не пишет.
    const { config } = await loadConfig();
    const limits = limitsFromConfig(config);
    const reused = sessionsByStartKey(map, key);
    const missing = rows.length - rows.filter((_, index) => reused.has(index)).length;
    try {
      assertTeamBudget(map, callerId, missing, limits, now);
      // Доска бюджет писем не проверяет: цель идёт от `human`, такие письма бюджет не считает и не блокирует.
      if (callerId !== null) await updateMap(projectPath, workId, (current, letters) => {
        assertCallerRate(letters, callerId, config.messageRate, now);
        assertMessageBudget(current, letters, { actor: callerId, room: null, messages: 1, recipients: 1, limits, now });
        throw new BudgetProbeDone();
      });
    } catch (error) {
      if (error instanceof BudgetProbeDone) {
        // Бюджет писем есть: проба ничего не записала.
      } else if (error instanceof ResourceDeniedError) {
        throw budgetRefusal(error);
      } else {
        throw error;
      }
    }

    // Шаг 8: сессии по строкам по очереди; строка с живой сессией этого ключа пропускается.
    const git = rows.some((row) => row.worktree) ? await isGitRepo(projectPath) : false;
    const sessionIds = new Map(reused);
    const queued: Record<string, 'machine-limit' | 'memory-critical'> = {};
    const held: Record<string, 'folder-trust' | 'project-mcp'> = {};
    for (const [index, row] of rows.entries()) {
      if (sessionIds.has(index)) continue;
      const provider = row.provider!;
      const info = providers.find((candidate) => candidate.id === provider);
      try {
        const created = await deps.createSession({
          projectPath,
          workId,
          provider,
          label: '',
          task: callerId === null
            ? memberTask(recipe, row.lead, `the board from card ${board!}`, input.brief)
            : memberTask(recipe, row.lead, callerId),
          parent: null,
          // Доска: без `requestedBy` и `createdBy`, `origin: 'board'` пишет сам `create` (спека диспетчера, Р11).
          ...(callerId === null ? { launchBy: 'board' as const } : { requestedBy: callerId }),
          recipeStart: { key, row: index, at: new Date(deps.now()).toISOString() },
          ...(row.role === null ? {} : { role: roleFromId(row.role) }),
          worktree: row.worktree && git,
          lean: config.leanAgents,
          ...modelChoice(row, info),
        });
        sessionIds.set(index, created.sessionId);
        if (created.queued !== undefined) queued[created.sessionId] = created.queued;
        if (created.held !== undefined) held[created.sessionId] = created.held;
      } catch (error) {
        throw await partialFailure(input, key, index, row.role ?? '', error);
      }
    }

    // Шаг 9: одна запись карты — комната, системная строка первой, письмо с целью ведущему. Приглашений нет.
    const leadIndex = Math.max(0, rows.findIndex((row) => row.lead));
    let result: StartRecipeResult | undefined;
    try {
      await updateMap(projectPath, workId, (current, letters) => {
        const other = roomByStartKey(current, key);
        if (other !== null) {
          result = existingResult(current, other, key, recipe.id);
          return;
        }
        // Человек закрыл вызывающего (или убрал работу в архив), пока шёл запуск: запуск остановлен, комнаты нет, ведущий
        // планировать не начнёт. Созданные сессии остаются под вызывающим, ответ — `partial` с причиной отказа.
        const callerGone = callerId === null
          ? (current.work.status === 'archived' ? { code: 'workspace-archived', message: ARCHIVED } : null)
          : checkRecipeCaller(current, callerId);
        if (callerGone !== null) throw refusal(callerGone.code, callerGone.message);
        // Сессию могли закрыть или включить в комнату, пока создавались следующие: её строку создаст повтор.
        const alive = sessionsByStartKey(current, key);
        const lost = rows.findIndex((_, index) => alive.get(index) !== sessionIds.get(index));
        if (lost !== -1) throw new Error(`session ${sessionIds.get(lost) ?? '?'} of ${rowName(lost)} was closed or joined another room before the room was created`);
        const members = rows.map((_, index) => sessionIds.get(index)!);
        const lead = members[leadIndex]!;
        const at = new Date(deps.now()).toISOString();
        const sendAt = deps.now();
        if (callerId !== null) {
          assertCallerRate(letters, callerId, config.messageRate, sendAt);
          assertMessageBudget(current, letters, { actor: callerId, room: null, messages: 1, recipients: 1, limits, now: sendAt });
        }
        // Комнату доски ведёт человек: `creator: 'human'`, владельца нет, отчёт ведущего уходит человеку.
        const owner = callerId ?? 'human';
        const room = addRecipeRoom(current, letters, {
          title: input.title?.trim() ?? `${recipe.name}: ${goal.slice(0, TITLE_GOAL_CHARS)}`,
          creator: owner,
          ownerId: callerId,
          members,
          lead,
          mode: recipe.mode,
          recipe: snapshotRecipe(recipe),
          start: { by: callerId ?? 'board', key },
        }, at);
        if (callerId === null) addSystemMessage(current, letters, room.id, `Started from board card ${board!} with recipe ${recipe.name}`, at);
        else addRoomStartMessage(current, letters, room.id, { by: callerId, recipeName: recipe.name }, at);
        letters.add({ from: owner, to: [lead], roomId: room.id, kind: 'note', text: goal });
        result = {
          workId,
          roomId: room.id,
          leadSessionId: lead,
          sessionIds: members,
          recipeId: recipe.id,
          mode: recipe.mode,
          existing: false,
          ...(Object.keys(queued).length === 0 ? {} : { queued }),
          ...(Object.keys(held).length === 0 ? {} : { held }),
        };
      });
    } catch (error) {
      throw await partialFailure(input, key, null, null, error);
    }
    return result!;
  }

  /**
   * Частичный сбой (спека 5.7): созданные сессии не закрываются, повтор с тем же ключом продолжит. Список созданных —
   * по карте после сбоя: сессия, чей запуск упал после записи, в ней уже есть и повтор её подхватит. Ни одной сессии
   * ключа — не частичный сбой, а отказ своей причиной.
   */
  async function partialFailure(input: StartRecipeInput, key: string, row: number | null, role: string | null, error: unknown): Promise<HostError> {
    const reason = error instanceof ResourceDeniedError ? deniedForAgent(error) : error instanceof Error ? error.message : String(error);
    let created: string[] = [];
    try {
      created = [...sessionsByStartKey(await readMap(input.projectPath, input.workId), key).entries()]
        .sort(([a], [b]) => a - b)
        .map(([, id]) => id);
    } catch {
      // Карта не читается: список созданных неизвестен, повтор всё равно продолжит по отметкам сессий.
    }
    if (created.length === 0) {
      if (error instanceof ResourceDeniedError) return budgetRefusal(error);
      if (error instanceof HostError) return error;
    }
    const what = row === null ? 'the room was not created' : `${rowName(row)} (${role}) failed`;
    return refusal(
      'partial',
      `partial: created ${created.length === 0 ? 'none' : created.join(', ')}; ${what}: ${reason}. Call start_recipe again with the same recipe and goal to continue; nothing is duplicated. Do not put these sessions in a room yourself.`,
      { sessionIds: created, failed: { row: row === null ? null : row + 1, role, message: reason } },
      'internal',
    );
  }

  return {
    async start(input: StartRecipeInput): Promise<StartRecipeResult> {
      parseInput(input);
      const callerId = input.starter.kind === 'session' ? input.starter.sessionId : null;
      const key = input.starter.kind === 'board'
        ? parseBoardInput(input, input.starter.cardId)
        : recipeStartKey(input.starter.sessionId, input.recipeId, input.goal);
      // Шаг 3: замок на ключ. Проверка и запись — без `await` между ними: второй такой же вызов ждёт первый.
      const running = inFlight.get(key);
      if (running !== undefined) return waitForSame(running);
      const started = run(input, callerId, key);
      inFlight.set(key, started);
      try {
        return await started;
      } finally {
        inFlight.delete(key);
      }
    },
  };
}
