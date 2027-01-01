import { z } from 'zod';
import type { SessionProcessesSnapshot } from './processes.js';
import { browserAgentResultParams } from './browser-agent.js';
import { capabilitySkillMethodSchemas } from './capability-skill-actions.js';
import type { CapabilitySkillMethodResults } from './capability-skill-actions.js';
import type {
  FeedCardState,
  FeedItem,
  ParleyConfig,
  MergeCheck,
  MergeResult,
  ProjectChanges,
  RemoveCopyResult,
  RoomUsage,
  WorktreeDiff,
  WorktreeLeftover,
} from '@parley/core';
import type { CapabilitySnapshot } from './capability-snapshot.js';
import { capabilityPluginMethodSchemas } from './capability-plugin-actions.js';
import type { CapabilityPluginMethodResults } from './capability-plugin-actions.js';
import { capabilityMcpAdd, capabilityMcpTarget } from './capability-actions.js';
import type { CapabilityActionResult } from './capability-actions.js';
import { mcpDiscoverRequest } from './mcp-discover.js';
import type { McpDiscoverResult } from './mcp-discover.js';
import { mcpImportRequest, mcpMoveRequest, mcpProbeRequest, mcpReturnRequest, mcpRecordIdRequest, mcpSaveRequest, mcpSetEnabledRequest, mcpSignInRequest } from './mcp-probe.js';
import type { McpRegistryEntry, McpImportResult, McpMoveResult, McpProbeResult, McpReturnResult } from './mcp-probe.js';
import { planMethodSchemas } from './plan-actions.js';
import type { PlanMethodResults } from './plan-actions.js';
import { assistantMethodSchemas } from './assistant.js';
import { cardsMethodSchemas } from './remote/cards.js';
import type { CardsMethodResults } from './remote/cards.js';
import { voiceMethodSchemas } from './remote/voice.js';
import type { VoiceMethodResults } from './remote/voice.js';
import { customProviderMethodSchemas } from './custom-providers.js';
import type { CustomProviderInfo, CustomProviderMethodResults } from './custom-providers.js';
import type { QwenAuthHints } from './qwen-auth.js';
import { kimiConfigValue, kimiPermissionMode, type KimiMethodResults } from './kimi.js';
import { grokChoiceId, grokGeneration, grokModeId, grokOwner, type GrokMethodResults } from './grok.js';
import type { AssistantMethodResults } from './assistant.js';
import { telegramMethodSchemas } from './telegram.js';
import { parleyAgentsMethodSchemas } from './parley-agents.js';
import { voiceProviderMethodSchemas } from './voice-provider.js';
import type { VoiceProviderMethodResults } from './voice-provider.js';
import type { TelegramMethodResults } from './telegram.js';
import type { ParleyAgentsMethodResults } from './parley-agents.js';
import { consentMethodSchemas, roleChangeAck } from './consents.js';
import type { ConsentMethodResults, RoleChange } from './consents.js';
import { journalMethodSchemas } from './journal.js';
import type { JournalMethodResults } from './journal.js';
import { memoryMethodSchemas } from './memory.js';
import type { MemoryMethodResults } from './memory.js';
import { historyMethodSchemas } from './history.js';
import type { HistoryMethodResults } from './history.js';
import { contextPageMethodSchemas } from './context-pages.js';
import type { ContextPageMethodResults } from './context-pages.js';
import { backlogMethodSchemas } from './backlog.js';
import { boardDispatchMethodSchemas } from './board-dispatch.js';
import type { BoardDispatchMethodResults } from './board-dispatch.js';
import type { BacklogMethodResults } from './backlog.js';
import { taskMethodSchemas } from './tasks.js';
import type { TaskMethodResults } from './tasks.js';
import { taskFlowMethodSchemas } from './task-flow.js';
import type { TaskFlowMethodResults } from './task-flow.js';
import { taskTransitionMethodSchemas } from './task-transition.js';
import type { TaskTransitionMethodResults } from './task-transition.js';
import { worksSyncRequest } from './works-sync.js';
import type { WorksSyncResult } from './works-sync.js';
import { worksMailStateRequest } from './works-mail-state.js';
import type { WorksMailStateResult } from './works-mail-state.js';
import { feedDecision } from './feed.js';
import type { FeedConversation, FeedDecisions, FeedHistorySegment } from './feed.js';
import type { ProgressResult } from './feed-progress.js';
import type { Capabilities, CapacitySnapshot, CliStatus, CliUpdate, CompactResult, HostDiagnostics, ModelOption, ProfileStatus, ProviderCheck, ProviderLimits, SendResult, SessionRef, WorksSnapshot } from './types.js';

/** Снимок рецепта комнаты: границы те же, что у карты (`parseMap`). */
const recipeSnapshot = z
  .object({
    id: z.string().min(1).max(300),
    name: z.string().min(1).max(300),
    playbook: z.string().refine((text) => new TextEncoder().encode(text).length <= 1024 * 1024),
  })
  .strict();

export const sessionRef = z.object({
  projectPath: z.string(),
  workId: z.string(),
  sessionId: z.string(),
});

/** Края названия работы: пробелы и невидимые символы формата (ZWSP, ZWNJ, ZWJ, WJ, BOM). */
const TITLE_EDGES = /^[\s\u200B-\u200D\u2060\uFEFF]+|[\s\u200B-\u200D\u2060\uFEFF]+$/g;

/**
 * Новое название работы или комнаты и ярлык сессии (`works.rename`, `rooms.rename`, `sessions.rename`). Предел —
 * по кодовым точкам: `.max(120)` zod считает UTF-16, эмодзи шло бы за два. Сырой предел 480 единиц UTF-16 (4 × 120) —
 * `title.length`, O(1): отсекает заведомый мусор до обрезки и обхода по кодовым точкам. Обрезка — та же, что у
 * `renameWork` в core: невидимые символы формата по краям считаются пробелами, иначе название из одних ZWSP прошло бы.
 */
const renameTitle = z
  .string()
  .refine((title) => title.length <= 480, { abort: true })
  .transform((title) => title.replace(TITLE_EDGES, ''))
  .pipe(
    z
      .string()
      .min(1)
      .refine((title) => [...title].length <= 120),
  );

/** Режимы, которые окно выбирает само: цикл Shift+Tab (auto — когда модель его даёт) без обхода разрешений. */
export const permissionModeChoice = z.enum(['default', 'acceptEdits', 'plan', 'auto']);
export type PermissionModeChoice = z.infer<typeof permissionModeChoice>;

/**
 * Токен уровня effort (нормалайзер модели и effort, 5.3): строчная латинская буква, затем до 31 знака
 * из строчных букв, цифр, `_` и `-`. Такой токен безопасен и отдельным элементом argv (`--effort <id>`),
 * и внутри кавычек TOML (`-c model_reasoning_effort="<id>"`). Шаблон — тот же, что `EFFORT_TOKEN` в core:
 * протокол берёт из core только типы, поэтому держит свою копию, а совпадение сверяет тест хоста.
 */
export const EFFORT_TOKEN_RE = /^[a-z][a-z0-9_-]{0,31}$/;

/** Схемы параметров запросов (с ответом, с числовым `id`). */
/** Модель и усилие запуска сессии: общий вид для `sessions.create` и `sessions.launchPlanStep`. */
const launchModel = z
  .string()
  .max(200)
  .regex(/^(?:[^\s-]\S*)?$/)
  .nullable()
  .optional();
const launchEffort = z.string().regex(EFFORT_TOKEN_RE).nullable().optional();

export const METHODS = {
  ...assistantMethodSchemas,
  ...voiceMethodSchemas,
  ...cardsMethodSchemas,
  ...telegramMethodSchemas,
  ...parleyAgentsMethodSchemas,
  ...voiceProviderMethodSchemas,
  ...consentMethodSchemas,
  ...customProviderMethodSchemas,
  ...capabilityPluginMethodSchemas,
  ...capabilitySkillMethodSchemas,
  ...backlogMethodSchemas,
  ...boardDispatchMethodSchemas,
  ...taskMethodSchemas,
  ...taskFlowMethodSchemas,
  ...taskTransitionMethodSchemas,
  ...planMethodSchemas,
  ...journalMethodSchemas,
  ...memoryMethodSchemas,
  ...historyMethodSchemas,
  ...contextPageMethodSchemas,
  // `features` — что клиент умеет сверх протокола 1 (`COMPACT_WORKS_FEATURE`): старый клиент поля не шлёт.
  hello: z.object({ token: z.string(), protocol: z.number().int(), client: z.string(), features: z.array(z.string().max(64)).max(32).optional() }),
  'host.info': z.object({}),
  'host.shutdown': z.object({}),
  // Диагностика хоста (спека 2026-10-16): мгновенный снимок и CPU-профиль по запросу; старый хост методов не знает.
  'host.diagnostics': z.object({}),
  'host.profile.start': z.object({ seconds: z.number().int().min(1).max(60).optional() }),
  'host.profile.status': z.object({}),
  'providers.list': z.object({}),
  'providers.refreshLimits': z.object({}),
  // Пропустить найденную версию CLI провайдера (спека 2026-11-02): строка вернётся, когда выйдет следующая.
  'providers.skipUpdate': z.object({ provider: z.string() }),
  // Обновить CLI провайдера его собственной командой `update` (спека 2026-11-02, раздел 4); сессии не трогаются.
  'providers.update': z.object({ provider: z.string() }),
  // Проверить версии сейчас (спека Qwen, §4.4): свежая проба CLI и свежий запрос последней версии; не чаще раза в 10 с на CLI.
  'providers.checkUpdates': z.object({ provider: z.string() }),
  // Установить CLI провайдера установщиком вендора (спека Qwen, §4.2): argv константный, из запроса — только провайдер.
  'providers.install': z.object({ provider: z.string() }),
  'providers.check': z.object({ provider: z.string() }),
  // Key normalization belongs to core: trim edges before checking the length or whitespace.
  'providers.setKey': z.object({ provider: z.string(), key: z.string() }),
  'providers.clearKey': z.object({ provider: z.string() }),
  /** Токен `claude setup-token` для агентов `own` (12.11): отдельный от входа человека, обычным сессиям не уходит. */
  'providers.setAgentToken': z.object({ provider: z.literal('claude'), token: z.string().min(1).max(16_384) }),
  'providers.clearAgentToken': z.object({ provider: z.literal('claude') }),
  'works.list': z.object({}),
  // Ограниченная синхронизация снимка работ (спека 2026-11-01): пагинированные reset/delta-транзакции
  // вместо одного глобального снимка; только с клиентами с признаком `works-sync`. Запрос — либо курсор
  // продолжения, либо применённая ревизия для новой транзакции. Форму ответа см. `works-sync.ts`.
  'works.sync': worksSyncRequest,
  'works.mailState': worksMailStateRequest,
  'works.create': z.object({ projectPath: z.string(), title: z.string(), goal: z.string() }),
  'works.delete': z.object({ projectPath: z.string(), workId: z.string() }),
  'works.rename': z.object({ projectPath: z.string(), workId: z.string(), title: renameTitle }),
  'works.setStatus': z.object({
    projectPath: z.string(),
    workId: z.string(),
    status: z.enum(['active', 'done', 'archived']),
  }),
  // Флаг «агенты закрывают завершённые сессии» ставит только человек из окна (план 4, задача 5).
  'works.setCloseFinished': z.object({ projectPath: z.string(), workId: z.string(), closeFinished: z.boolean() }),
  'roles.list': z.object({ projectPath: z.string(), ref: sessionRef.optional() }),
  // Каталог рецептов комнат: встроенные и рецепты выбранного проекта (спека рецептов, 5–6).
  'recipes.list': z.object({ projectPath: z.string().min(1) }).strict(),
  'sessions.create': z.object({
    projectPath: z.string(),
    workId: z.string().nullable(),
    provider: z.string(),
    label: z.string(),
    task: z.string(),
    parent: z.null(),
    role: z.object({ source: z.enum(['builtin', 'claude', 'codex', 'parley']), name: z.string().min(1).max(4096) }).nullable().optional(),
    agent: z.string().min(1).max(4096).optional(),
    worktree: z.boolean().optional(),
    // Модель и усилие из диалога запуска (дизайн комнат, 3.2). Провайдер без флага их отбрасывает
    // — окно узнаёт об этом из `providers.list`. Модель — `id` из списка провайдера
    // (`providers.list.models`): одно слово, без пробелов и не с дефиса (CLI принял бы её за флаг);
    // принадлежность списку проверяет хост (`bad_request`), схема — только вид. Пустая строка, как
    // и отсутствие поля, — «по умолчанию»: без флага, модель CLI по умолчанию. Усилие — токен уровня
    // (`EFFORT_TOKEN_RE`, нормалайзер модели и effort, 5.6): уровни выбранной модели
    // (`providers.list.models[].efforts`) сверяет хост (`bad_request`), схема — только вид. Прежние
    // `low`, `medium` и `high` старого окна — тоже токены и проходят.
    model: launchModel,
    effort: launchEffort,
    // Явный выбор облегчённого запуска из диалога (C2.2). Без поля решает хост по настройке `leanAgents` и источнику
    // сессии; старое окно поля не шлёт, старый хост его отбрасывает.
    lean: z.boolean().optional(),
    kimiPermissionMode: kimiPermissionMode.optional(),
  }).refine((input) => input.kimiPermissionMode === undefined || input.provider === 'kimi', {
    path: ['kimiPermissionMode'], message: 'Only Kimi Code supports a launch permission mode',
  }),
  // Запуск шага плана сессии `ref` (спека плана 2026-12-31, 5.2): отдельный метод, чтобы старый хост не принял его за
  // `sessions.create` и окно видело, что метода нет. Модель и усилие — того же вида, что у `sessions.create`.
  'sessions.launchPlanStep': z.strictObject({
    ref: sessionRef,
    step: z.string().regex(/^[1-9]\d{0,2}$/),
    provider: z.string(),
    model: launchModel,
    effort: launchEffort,
    worktree: z.boolean().optional(),
    task: z.string().refine((task) => task.trim() !== '', 'task must not be empty'),
  }),
  'sessions.resume': z.object({ ref: sessionRef }),
  'sessions.stop': z.object({ ref: sessionRef }),
  'sessions.delete': z.object({ ref: sessionRef, force: z.boolean().optional() }),
  'sessions.close': z.object({ ref: sessionRef }),
  // Рой из окна (спека роя v1, 6): человек заводит королеву; создатель — `human`, лимиты агентов рой не тратит. Тег — 1–24 знака
  // без перевода строки, задача — до 4096 (`isSwarmTag`, `SWARM_OBJECTIVE_MAX` в core); остальные поля как у `sessions.create`.
  // Отмена закрывает живых участников; «seen» — человек увидел итог. Старый хост методов не знает — окно прячет кнопки.
  'swarms.create': z.object({
    projectPath: z.string(),
    workId: z.string(),
    tag: z.string().min(1).max(24).regex(/^[^\r\n]*$/),
    objective: z.string().max(4096),
    provider: z.string(),
    role: z.object({ source: z.enum(['builtin', 'claude', 'codex', 'parley']), name: z.string().min(1).max(4096) }).nullable().optional(),
    model: z.string().max(200).regex(/^(?:[^\s-]\S*)?$/).nullable().optional(),
    effort: z.string().regex(EFFORT_TOKEN_RE).nullable().optional(),
  }),
  'swarms.cancel': z.object({ projectPath: z.string(), workId: z.string(), swarmId: z.string() }),
  'swarms.seen': z.object({ projectPath: z.string(), workId: z.string(), swarmId: z.string() }),
  // Rename из меню строки сессии (часть 2 спеки архива комнат, 15). Ярлык — по правилу `works.rename`: пустое после
  // обрезки не проходит схему. Сессии нет в карте — `bad_request`, как у `rooms.rename`. Старый хост метода не знает —
  // окно по списку методов прячет пункт.
  'sessions.rename': z.object({ ref: sessionRef, label: renameTitle }),
  'sessions.interrupted': z.object({}),
  // Режим разрешений (план 2026-10-01, решение 4): хост жмёт Shift+Tab и сверяет подвал терминала.
  'kimi.getControl': z.object({ ref: sessionRef }),
  'kimi.setControl': z.object({ ref: sessionRef, target: z.enum(['terminal', 'chat']), hasDraft: z.boolean().optional() }),
  'kimi.getState': z.object({ ref: sessionRef }),
  'kimi.setConfig': z.object({ ref: sessionRef, configId: z.string().min(1).max(1024), value: kimiConfigValue }),
  'grok.getState': z.object({ ref: sessionRef }),
  'grok.setMode': z.object({ ref: sessionRef, generation: grokGeneration, modeId: grokModeId }),
  'grok.setConfigOption': z.object({ ref: sessionRef, generation: grokGeneration, configId: grokChoiceId, value: grokChoiceId }),
  'grok.setOwner': z.object({ ref: sessionRef, generation: grokGeneration, owner: grokOwner }),
  'grok.interrupt': z.object({ ref: sessionRef, generation: grokGeneration }),
  'grok.roomActions': z.object({ projectPath: z.string(), workId: z.string(), roomId: z.string() }),
  'grok.decideRoomAction': z.object({ ref: sessionRef, roomId: z.string(), cardId: z.string().max(200), decision: feedDecision }),
  'sessions.setMode': z.object({ ref: sessionRef, mode: permissionModeChoice }),
  // «Keep awake» из меню строки сессии (спека сна агентов, 4.1): человек запрещает хосту усыплять сессию, флаг лежит в
  // карте. Закрытая сессия — `conflict`, нет сессии или работы — `not_found`. Агент флаг не ставит. Старый хост метода не
  // знает — окно прячет пункт.
  'sessions.setKeepAwake': z.object({ ref: sessionRef, keepAwake: z.boolean() }),
  // Смена effort идущей сессии из меню чата (нормалайзер модели и effort, 5.7). «По умолчанию» здесь не выбирается:
  // `/effort auto` стёр бы сохранённый уровень человека. Уровни модели сверяет хост (`bad_request`).
  'sessions.setEffort': z.object({ ref: sessionRef, effort: z.string().regex(EFFORT_TOKEN_RE) }),
  'sessions.compact': z.object({ ref: sessionRef, instructions: z.string().max(8_000).nullable() }),
  'sessions.cancelCompact': z.object({ ref: sessionRef }),
  // Смена модели идущей сессии из меню чата (нормалайзер модели и effort, 5.8): то же одно слово, что у
  // `sessions.create`, но непустое. Список моделей сверяет хост (`bad_request`).
  'sessions.setModel': z.object({ ref: sessionRef, model: z.string().max(200).regex(/^[^\s-]\S*$/) }),
  // Замена агента сессии (спека 2026-10-30, 5.2): какие цели есть и что сессия сохранит; сама замена.
  'sessions.switchOptions': z.object({ ref: sessionRef }),
  'sessions.switchAgent': z.object({
    ref: sessionRef,
    requestId: z.string().uuid(),
    provider: z.string().min(1),
    model: z.string().max(200).nullable().optional(),
    effort: z.string().regex(EFFORT_TOKEN_RE).nullable().optional(),
    carry: z.enum(['handover', 'transcript']).default('handover'),
    force: z.boolean().optional(),
    /** The role change the human saw (spec 2026-11-12, 2.3); required by the host only when read-only is lost. */
    roleChange: roleChangeAck.optional(),
  }),
  // Подсказки поля ввода вида «Chat» (живая проверка 2026-10-02): команды, скиллы и субагенты CLI
  // провайдера у человека и в проекте — хост только читает их папки.
  'capabilities.get': z.object({ projectPath: z.string().min(1) }).strict(),
  'capabilities.refresh': z.object({ projectPath: z.string().min(1) }).strict(),
  'capabilities.mcp.add': capabilityMcpAdd,
  'capabilities.mcp.remove': capabilityMcpTarget,
  'capabilities.mcp.check': capabilityMcpTarget,
  'capabilities.list': z.object({ projectPath: z.string().min(1), provider: z.string().min(1) }),
  // Сводка поиска MCP-серверов у провайдеров (план 2026-12-04, §4.6, задача T3.7): метод только
  // читает конфиги провайдеров и реестр, ничего не меняя. Без `project` — пользовательские конфиги.
  'mcp.discover': mcpDiscoverRequest,
  // Проверка подключения черновика или записи реестра (§4.7) и «Скопировать в Parley» (§4.6):
  // первый только подключается, второй пишет реестр и секреты. Оба — с экрана Настройки → MCP.
  'mcp.probe': mcpProbeRequest,
  'mcp.import': mcpImportRequest,
  'mcp.move': mcpMoveRequest,
  'mcp.return': mcpReturnRequest,
  'mcp.list': z.strictObject({}),
  'mcp.save': mcpSaveRequest,
  'mcp.remove': mcpRecordIdRequest,
  'mcp.setEnabled': mcpSetEnabledRequest,
  'mcp.signIn': mcpSignInRequest,
  'sessions.resumeInterrupted': z.object({ refs: z.array(sessionRef) }),
  'pty.attach': z.object({ ref: sessionRef }),
  'pty.detach': z.object({ ref: sessionRef }),
  // Процессы PTY сессии для тулбара: подписка отдаёт начальный снимок, дальше — `processes.changed`.
  'processes.subscribe': z.object({ ref: sessionRef }),
  'processes.unsubscribe': z.object({ ref: sessionRef }),
  // Остановить команду из снимка; `pid` 0 и 1 в `kill` значат «всех», поэтому их нет и в схеме.
  'processes.stop': z.object({ ref: sessionRef, pid: z.number().int().min(2), elapsed: z.string().optional() }),
  'wake.pause': z.object({}),
  'wake.resume': z.object({}),
  'wake.state': z.object({}),
  'capacity.get': z.object({}),
  'settings.get': z.object({}),
  'settings.set': z.object({ key: z.string(), value: z.string() }),
  'rooms.create': z.object({
    projectPath: z.string(),
    workId: z.string(),
    title: z.string().min(1),
    members: z.array(z.string()).min(1),
    // Ведущий — один из `members`; без него хост берёт первого (дизайн комнат, 3.2). Старый хост
    // поле отбросит, старое окно его не шлёт.
    lead: z.string().optional(),
    // Две сессии, из которых комнату собрали, — диалог 1.6 (дизайн комнат, 2.5): хост пишет системную
    // строку «Room created from @s03 and @s02» в порядке пары. Писать её может только хост, окно
    // такой строки не отправит. Обе — из `members`. Старый хост поле отбросит: строки не будет.
    origin: z.tuple([z.string(), z.string()]).optional(),
    // Тихий старт (дизайн комнат, 2.1, диалог 1.5): участникам не пишутся письма-приглашения, лента
    // комнаты пуста, пока человек не напишет в неё задачу. Без флага приглашения уходят, как прежде:
    // сессии уже работают и о комнате иначе не узнают. Старый хост поле отбросит.
    quiet: z.boolean().optional(),
    // Режим комнаты (планы и режимы): без него комната свободная, как прежде. Старый хост поле отбросит.
    mode: z.enum(['discussion', 'free', 'checklist', 'verified']).optional(),
    // Снимок рецепта на момент создания (спека рецептов, 6.2): хост кладёт его в комнату как есть, правка
    // файла рецепта комнату потом не меняет. Лишние поля не принимаются.
    recipe: recipeSnapshot.optional(),
  }),
  // Дизайн комнат, 3.2: человек вводит сессию в комнату; она уходит из прочих комнат работы. Уже
  // участник и нигде больше — `bad_request`; состоящая и в других комнатах (старая карта, решение 4)
  // остаётся в этой одной.
  'rooms.addMember': z.object({
    projectPath: z.string(),
    workId: z.string(),
    roomId: z.string(),
    sessionId: z.string(),
  }),
  // Управление комнатой из сайдбара. Название — по правилу `works.rename`: пустое после обрезки не проходит схему,
  // и прежнее остаётся. «Make lead»: участник, не закрытый и не ведущий уже, — правила сверяет хост (`bad_request`).
  // Удаление уносит комнату с лентой, а её сессии остаются обычными сессиями работы: удалить и их окно просит
  // отдельно, через `sessions.delete` каждой, до `rooms.delete` (`RoomRowMenu`).
  'rooms.rename': z.object({ projectPath: z.string(), workId: z.string(), roomId: z.string(), title: renameTitle }),
  'rooms.setLead': z.object({ projectPath: z.string(), workId: z.string(), roomId: z.string(), sessionId: z.string() }),
  'rooms.setOwner': z.object({ projectPath: z.string(), workId: z.string(), roomId: z.string(), sessionId: z.string().nullable() }),
  'rooms.delete': z.object({ projectPath: z.string(), workId: z.string(), roomId: z.string() }),
  // Архив комнаты (часть 1 спеки архива комнат, раздел 4): лента остаётся и читается, писать в комнату нельзя, пока
  // человек не вернёт её. `stopSessions` — останавливать ли сессии, у которых после архивации нет другой открытой
  // комнаты: останавливает хост (`sessions.stop` каждой живой), а тем живым, кого не остановили, пишет письмо. Флажок
  // обязателен: умолчание («включён») задаёт окно, а не протокол. Старый хост методов не знает — окно по списку методов
  // прячет пункты.
  'rooms.archive': z.object({ projectPath: z.string(), workId: z.string(), roomId: z.string(), stopSessions: z.boolean() }),
  'rooms.reopen': z.object({ projectPath: z.string(), workId: z.string(), roomId: z.string() }),
  // Расход токенов комнаты (спека расхода токенов, 6.1): итог с момента входа каждого участника. Только чтение. Старый
  // хост метода не знает — окно по списку методов значок не показывает.
  'rooms.usage': z.object({ projectPath: z.string(), workId: z.string(), roomId: z.string() }),
  // Ответ человека на решение ведущего. Устаревший `proposalId` хост отвергает как `conflict`;
  // заметка возврата — до 4000 знаков, длиннее не проходит схему. `rev` — версия карточки, которую
  // человек видел (`Proposal.rev`): пока карточка висела, ведущий мог заменить текст (`id` тот же, `rev`
  // больше), и без `rev` `Accept` принял бы текст, которого человек не видел. Не совпал — `conflict`.
  // Старый хост поле отбросит, старое окно его не шлёт: тогда сверяется один `proposalId`.
  'rooms.resolveProposal': z.object({
    projectPath: z.string(),
    workId: z.string(),
    roomId: z.string(),
    proposalId: z.string(),
    action: z.enum(['accept', 'return']),
    note: z.string().max(4000).optional(),
    rev: z.number().int().min(0).optional(),
    planId: z.string().regex(/^pl-\d+$/).max(128).optional(),
    planRev: z.number().int().min(0).max(Number.MAX_SAFE_INTEGER).optional(),
  }).refine(value => (value.planId === undefined) === (value.planRev === undefined)),
  'rooms.send': z.object({
    projectPath: z.string(),
    workId: z.string(),
    roomId: z.string().nullable(),
    to: z.array(z.string()),
    text: z.string().min(1),
    kind: z.enum(['note', 'question', 'decision']),
    // Момент нажатия Send в окне (мс эпохи, одни часы с хостом): из него хост считает ожидание в очереди окна
    // (журнал задержек, `queueMs`). Старый хост поле отбросит, старое окно его не шлёт.
    requestedAt: z.number().optional(),
    // Ответ на сообщение этой комнаты (кнопка Reply): хост хранит связь как у `send_message replyTo`, окно рисует
    // цитату. Старый хост поле отбросит, старое окно его не шлёт.
    replyTo: z.string().min(1).optional(),
  }),
  'worktrees.available': z.object({ projectPath: z.string() }),
  // `patch` только добавлен: старый хост его отбросит, старое окно не шлёт. false — `patch: ''`.
  'worktrees.diff': z.object({ ref: sessionRef, patch: z.boolean().optional() }),
  // Версия набора изменений — дёшево, без патча: окно перечитывает дифф, только если она сменилась. Методы необязательные: старый хост их не знает.
  'worktrees.version': z.object({ ref: sessionRef }),
  'worktrees.commit': z.object({ ref: sessionRef, message: z.string().min(1) }),
  'worktrees.merge': z.object({ ref: sessionRef }),
  'worktrees.discard': z.object({ ref: sessionRef, force: z.boolean() }),
  // Этап 8: конфликты до слияния и изменения папки проекта для сессии без worktree (спека 3.2, 11.5).
  'worktrees.mergeCheck': z.object({ ref: sessionRef }),
  'worktrees.hold': z.object({ refs: z.array(sessionRef).max(500) }),
  // Остатки уборки копий и принудительное «Remove copy» (спека 2026-11-03, 4.1).
  'worktrees.leftovers': z.object({}),
  'worktrees.removeCopy': z.object({ ref: sessionRef }),
  'changes.project': z.object({ ref: sessionRef, patch: z.boolean().optional() }),
  'changes.version': z.object({ ref: sessionRef }),
  'changes.commitProject': z.object({ ref: sessionRef, message: z.string().min(1).max(10000) }),
  // Пачка окна — до 500 id (500 мс тишины); пустую слать незачем.
  'mail.markRead': z.object({
    projectPath: z.string(),
    workId: z.string(),
    messageIds: z.array(z.string()).min(1).max(500),
  }),
  // Предел 64 КиБ хост считает в байтах UTF-8 после очистки (спека 8.6, шаг 2): схема
  // байтов не видит, поэтому здесь только «не пусто».
  // `requestedAt` — как у `rooms.send`: метка нажатия Send для `queueMs` в журнале хоста.
  'pty.send': z.object({ ref: sessionRef, text: z.string().min(1), submit: z.boolean(), requestedAt: z.number().optional(), intent: z.literal('steer').optional() }),
  // Видимый экран терминала сессии (панель вопроса в Chat): без `rows` — весь экран, с `rows` — нижние строки; сессии нет — пустой список.
  'pty.screenText': z.strictObject({ ref: sessionRef, rows: z.number().int().min(1).max(200).optional() }),
  // Отдельная ограниченная проекция острова: никаких renderer path/agentId/limit.
  'feed.progress': z.strictObject({ ref: sessionRef }),
  'feed.history': z.strictObject({ ref: sessionRef }),
  'feed.historyPage': z.strictObject({
    ref: sessionRef,
    segmentId: z.string().min(1).max(1024),
    before: z.string().min(1).max(1024).optional(),
  }),
  // Лента вида «Chat» (план 2026-10-01, Task 2, решение 14). `agentId` — лента субагента из его
  // журнала: id идёт в путь `subagents/agent-<id>.jsonl`, поэтому только буквы, цифры, `_` и `-`.
  'feed.snapshot': z.object({
    ref: sessionRef,
    agentId: z
      .string()
      .regex(/^[A-Za-z0-9_-]{1,80}$/)
      .optional(),
    // `attention` — урезанный снимок для острова и уведомлений: в `items` только ждущие карточки и последний
    // ответ модели после последнего промпта (остальное в `FeedSnapshot` прежнее). Без поля — вся лента.
    // С `agentId` поле игнорируется. Старый хост поле молча отбрасывает и отдаёт полный снимок.
    scope: z.enum(['attention']).optional(),
  }),
  'feed.subscribe': z.object({ ref: sessionRef }),
  'feed.unsubscribe': z.object({ ref: sessionRef }),
  // Решение человека — единственный путь, которым `allow`/`deny` доходит до хука (Review Focus 5).
  'feed.decide': z.object({ ref: sessionRef, cardId: z.string().max(200), decision: feedDecision }),
  // «Stop» вида «Chat»: Esc агенту по нажатию человека; хост сам закрывает в ленте ход, который CLI бросил
  // без записи, и стирает из поля ввода терминала возвращённый туда текст промпта.
  'feed.interrupt': z.object({ ref: sessionRef }),
  // Ответ окна на операцию агента (спека браузера 2026-10-07, 3.7): зовёт только main окна, хост принимает его только от
  // клиента, которому ушла операция.
  'browser.agentResult': browserAgentResultParams,
} as const;

// Уведомления клиента — без id и без ответа: их слишком много, чтобы ждать каждое.
export const NOTIFICATIONS = {
  'pty.input': z.object({ ref: sessionRef, data: z.string(), generation: z.string().uuid().optional() }),
  'pty.resize': z.object({ ref: sessionRef, cols: z.number().int().min(2), rows: z.number().int().min(2), generation: z.string().uuid().optional() }),
  // Окно видит терминал сессии — «просмотрено» ставит видимость, а не подключение (спека 7.2).
  'activity.seen': z.object({ ref: sessionRef }),
} as const;

export interface Results extends KimiMethodResults, GrokMethodResults, AssistantMethodResults, VoiceMethodResults, CardsMethodResults, TelegramMethodResults, ParleyAgentsMethodResults, VoiceProviderMethodResults, ConsentMethodResults, CustomProviderMethodResults, CapabilitySkillMethodResults, BacklogMethodResults, BoardDispatchMethodResults, TaskMethodResults, TaskFlowMethodResults, TaskTransitionMethodResults, CapabilityPluginMethodResults, PlanMethodResults, JournalMethodResults, MemoryMethodResults, HistoryMethodResults, ContextPageMethodResults {
  /** `methods` — все методы и уведомления хоста; нет поля — хост до этапа 3 (спека 3.2). */
  /** `features` — что хост умеет сверх протокола 1 (например, компактные снимки): нет поля — хост до P35. */
  hello: { hostVersion: string; protocol: number; pid: number; methods?: string[]; features?: string[] };
  'host.info': { hostVersion: string; pid: number; startedAt: string; clients: number; liveSessions: number };
  'host.shutdown': { ok: true };
  'host.diagnostics': HostDiagnostics;
  'host.profile.start': ProfileStatus;
  'host.profile.status': ProfileStatus;
  /** Перечитаны источники CLI и запрошена квота подключённого Z.ai; свежесть зависит от источника. */
  'providers.refreshLimits': { ok: true };
  /** Версия `update.latest` провайдера помечена пропущенной; пропускать нечего — `bad_request`. */
  'providers.skipUpdate': { ok: true };
  /** Состояние CLI провайдера после проверки; в пределах 10 с от прошлой проверки — текущее состояние без новой. */
  'providers.checkUpdates': { cli: CliStatus };
  /**
   * `busy` — обновление этого CLI уже идёт. `done`: `ok` — выход 0 и версия выросла (или равна найденной);
   * `output` — последние 4 КБ stdout и stderr; `manualCommand` — при `ok: false`; `smoke` — пробный запуск Codex с
   * флагами Parley; `runningSessions` — активные сессии этого CLI, они остаются на старой версии до перезапуска.
   */
  /**
   * `busy` — установка или обновление этого CLI уже идёт. `done`: `ok` — выход 0, без таймаута, версия у найденного
   * бинаря и успешная проба; `version` — версия найденного бинаря; `output` — последние 4 КБ вывода установщика;
   * `error` и `manualCommand` — при `ok: false`; `pathNote` — бинарь найден только по точному ожидаемому пути.
   */
  'providers.install':
    | { state: 'busy' }
    | {
        state: 'done';
        ok: boolean;
        version: string | null;
        output: string;
        error?: string;
        manualCommand?: string;
        pathNote?: string;
        smoke?: { ok: boolean; output: string };
      };
  'providers.update':
    | { state: 'busy' }
    | {
        state: 'done';
        ok: boolean;
        from: string | null;
        to: string | null;
        output: string;
        runningSessions: number;
        manualCommand?: string;
        smoke?: { ok: boolean; output: string };
      };
  /**
   * Явная проверка сохранённого ключа тестовым сообщением (только у провайдера с ключом — GLM).
   * `null` — провайдер не готов локально (нет CLI нужной версии или ключа: см. `providers.list.needs`),
   * и запроса в сеть не было. Исход хост запоминает: дальше он приходит полем `providers.list.check`.
   */
  'providers.check': { check: ProviderCheck | null };
  'providers.list': {
    providers: Array<{
      id: string;
      label: string;
      available: boolean;
      /** Missing CLI/version, missing saved key, account not signed in (subscriptions spec 5.5), or ready; optional for older hosts. */
      needs?: 'cli' | 'key' | 'sign-in' | null;
      /** Only a masked hint is returned for providers that use a saved key. */
      keyHint?: string | null;
      /**
       * Trusted built-in CLI family; older hosts omit this field, and an entry without a family (providers.json) is
       * `null`. A reader that meets a value it does not know treats it as neutral.
       */
      family?: 'claude' | 'codex' | 'qwen' | 'opencode' | 'grok' | null;
      // Три поля ниже необязательны, как `hello.methods`: хост переживает окно, а `PROTOCOL_VERSION`
      // остаётся 1, поэтому новое окно с хостом, оставшимся с живыми сессиями, получит элементы без
      // них. Нынешний хост отдаёт их всегда; нет поля — окно читает «контрола нет» и «версии нет».
      /**
       * Модели для выбора при запуске — пары `id` (значение `--model`) и `label` (подпись окна),
       * в порядке документации провайдера. «По умолчанию» в списке нет: это отсутствие выбора
       * (`sessions.create` без `model` или с пустой). `null` — списка нет: окно контрол не
       * показывает; хост тогда принимает любую модель, а провайдер без `{model}` в шаблоне
       * запуска отбрасывает её сам. `efforts` модели — её уровни effort по порядку (нормалайзер
       * модели и effort, 5.1): `null` — уровней нет (Haiku), поля нет — хост до нормалайзера или свой
       * список в `providers.json`; тогда действуют прежние `low`, `medium` и `high`.
       */
      models?: ModelOption[] | null;
      /** Передаётся ли провайдеру модель при запуске; поля нет — старый хост, окно судит по `models`. */
      takesModel?: boolean;
      /** Принимает ли провайдер усилие при запуске: нет — окно прячет контрол. */
      effort?: boolean;
      /**
       * `args` провайдера заменены записью `providers.json` (нормалайзер модели и effort, 5.6): без
       * `{model}` или `{effort}` в них выбор модели или усилия выключен, и карточка провайдера объясняет
       * почему. Поля нет — замены нет или хост до нормалайзера.
       */
      argsOverridden?: boolean;
      /**
       * Автономный запуск агента Parley разрешён. Список отвечает по тому, что уже знает (кэш состояния входа и версия CLI),
       * ничего не ждёт, поэтому флаг может на миг отставать; окончательный ответ даёт `agents.runNow`. Поля нет — хост до
       * запусков агентов; окно читает «нельзя».
       */
      agentRuns?: boolean;
      /** Почему `agentRuns` ложно: предложение для человека, что сделать. Есть ровно тогда, когда `agentRuns` равно `false`. */
      agentRunsReason?: string;
      /**
       * Готовность провайдера к режимам агента: `reads`, `session`, `own`. Новое поле выдаётся всегда; старый хост его не знает,
       * и окно тогда считает готовым только `reads`.
       */
      agentModes?: {
        reads: { ok: true } | { ok: false; reason: string };
        session: { ok: true; hint?: string } | { ok: false; reason: string };
        own: { ok: true } | { ok: false; reason: string };
      };
      /** Версия CLI из пробы на старте хоста; `null` — не узнали. */
      version?: string | null;
      /**
       * Лимиты подписки из CLI, для GLM — подтверждённая квота Z.ai (`source: 'zai'`).
       * `null` — данных нет или окна уже сбросились. Необязательно, как три поля выше, по той же причине.
       * Дальше числа приходят событием `providers.limitsChanged`.
       */
      limits?: ProviderLimits | null;
      /**
       * Исход последней явной проверки сохранённого ключа (`providers.check`), только у GLM. `null` —
       * не проверяли или ключ с тех пор сменился. Необязательно по той же причине, что `limits`:
       * хост, оставшийся с живыми сессиями, может не знать поля.
       */
      check?: ProviderCheck | null;
      /** Описание своего провайдера (спека 5.1); у встроенных нет. Необязательно по той же причине, что `limits`. */
      custom?: CustomProviderInfo | null;
      /** Новая версия CLI провайдера; `null` — версия не новее, её пропустили или проверки не было. Хост до T2 поля не знает. */
      update?: CliUpdate | null;
      /** Состояние CLI (claude, codex, qwen; GLM и свои провайдеры делят строку `claude`); хост до этой версии поля не знает. */
      cli?: CliStatus;
      /** Host-owned CLI installation snapshot; older hosts omit it. Contains no process output or local paths. */
      installActivity?: { phase: 'downloading' | 'installing' | 'verifying' | 'succeeded' | 'failed' };
      /**
       * Qwen Code only: sign-in hints (spec 2026-11-11, 3.6). Presence and two non-secret strings, never a verdict and never
       * a secret: `selectedType` and `model` come from `security.auth.selectedType` and `model.name` of the Qwen home's
       * settings file; the credential file and the env key are reported as presence only. A host before this field omits it.
       */
      qwenAuth?: QwenAuthHints | null;
      /**
       * OpenCode only (spec 2026-11-12, 4.12): how many integrations `opencode auth list` reports as connected. A count and
       * nothing else; never stored, never a verdict. `null` — not known yet or the probe failed. A host before this field omits it.
       */
      opencodeAuth?: { connected: number } | null;
      /** Stock Claude, Codex, Qwen and OpenCode support the native login terminal. Older hosts omit this capability. */
      nativeSignIn?: { signingIn: boolean };
      /**
       * Built-in Claude only: the `claude setup-token` token for agents that work in their own copy. `null` — not connected; the
       * token itself is never returned. A host before this field omits it.
       */
      agentToken?: { savedAt: string } | null;
      /** Native Kimi supports the embedded provider login terminal. */
      kimiAuth?: { signingIn: boolean };
      /** Native Grok sign-in, with null for an unverified CLI account. */
      grokAuth?: { signingIn: boolean; signedIn: boolean | null; cachedLogin?: boolean };
    }>;
  };
  'providers.setKey': { keyHint: string };
  'providers.clearKey': { ok: true };
  /** `problem` — почему введённое не принято: ключ API вместо токена или не токен `claude setup-token`. */
  'providers.setAgentToken': { ok: true; savedAt: string } | { ok: false; problem: 'api-key' | 'format' };
  'providers.clearAgentToken': { ok: true };
  'works.list': WorksSnapshot;
  'works.sync': WorksSyncResult;
  'works.mailState': WorksMailStateResult;
  'works.create': { workId: string };
  'works.delete': { ok: true };
  'works.rename': { ok: true };
  'works.setStatus': { ok: true };
  'works.setCloseFinished': { ok: true };
  'roles.list': import('@parley/core').RoleList;
  'recipes.list': import('@parley/core').RecipeCatalogView;
  'sessions.create': { ref: SessionRef };
  'sessions.launchPlanStep': { ref: SessionRef };
  'sessions.resume': { ok: true };
  'sessions.stop': { ok: true };
  'sessions.delete': { ok: true };
  'sessions.close': { ok: true };
  'swarms.create': { swarmId: string; queenSessionId: string };
  'swarms.cancel': { ok: true };
  'swarms.seen': { ok: true };
  'sessions.rename': { ok: true };
  'sessions.interrupted': { refs: SessionRef[] };
  /** `mode` — что показал подвал (сырая строка CLI, `null` — подвала не нашли); `verified` — сошлось с целью. */
  'sessions.setMode': { mode: string | null; verified: boolean };
  /** `keepAwake` — значение, записанное в карту: `false` — флага в карте больше нет. */
  'sessions.setKeepAwake': { keepAwake: boolean };
  /**
   * Смена effort ползунком `/effort` (нормалайзер модели и effort, 5.7). `effort` — уровень, который
   * показал подвал CLI (`null` — подвала не нашли); `verified` — он совпал с целью, и хост записал его в
   * карту. Не совпал — карта не меняется.
   */
  'sessions.setEffort': { effort: string | null; verified: boolean };
  'sessions.compact': CompactResult;
  'sessions.cancelCompact': { cancelled: boolean };
  /**
   * Смена модели (нормалайзер модели и effort, 5.8). `model` — модель, записанная в карту; `effort` —
   * уровень после смены (`null` — «по умолчанию»: прежнего уровня у новой модели нет или он не был
   * выбран); `restarted` — живую сессию хост перезапустил через resume, спящую или ждущую запуска только
   * переписал в карте.
   */
  'sessions.setModel': { model: string; effort: string | null; restarted: boolean };
  /** Цели замены агента; `suggested` — предвыбор окна (спека 2026-10-30, 5.2 и 6.10); `blockers` пуст — замена возможна. */
  'sessions.switchOptions': {
    current: { provider: string; available: boolean; reason: 'limit' | 'sign-in' | 'provider-missing' | null };
    targets: Array<{
      id: string;
      label: string;
      family: string | null;
      available: boolean;
      needs: string | null;
      limits: ProviderLimits | null;
      transcript: boolean;
      /** The role change when the session continues on this target; `null` — none. Older hosts omit it. */
      roleChange?: RoleChange | null;
    }>;
    suggested: string | null;
    keeps: { rooms: number; leads: string[]; owns: string[]; children: number; unread: number; worktree: string | null };
    blockers: string[];
  };
  /**
   * `held` — запуск ждёт согласия (папка Codex); `queued` — запуск ждёт свободного слота машины (очередь, спека ёмкости
   * 4.2); `carried` — как передан контекст.
   */
  'sessions.switchAgent': {
    outcome: 'started' | 'held' | 'queued';
    carried: 'handover' | 'transcript';
    /** Роль сменилась (id ролей): прежняя не запускается у цели, `to: null` — без роли. Старый хост поля не шлёт. */
    role?: { from: string; to: string | null };
  };
  /** Списки отсортированы по имени; у провайдера без поддержки (Codex) — пустые. */
  'capabilities.list': Capabilities;
  'capabilities.get': CapabilitySnapshot;
  'capabilities.refresh': CapabilitySnapshot;
  'capabilities.mcp.add': CapabilityActionResult;
  'capabilities.mcp.remove': CapabilityActionResult;
  'capabilities.mcp.check': CapabilityActionResult;
  /** Строки сводки по `fingerprint` и диагностики читателей; значений `env` и `headers` в ответе нет. */
  'mcp.discover': McpDiscoverResult;
  /** «работает» с числами каталогов, «нужен вход» или «не запускается» с сообщением и хвостом stderr. */
  'mcp.probe': McpProbeResult;
  /** `failed` — отказ `bad_request`, не ответ; здесь только сохранённая запись и итог проверки. */
  'mcp.import': McpImportResult;
  'mcp.move': McpMoveResult;
  'mcp.return': McpReturnResult;
  'mcp.list': { records: McpRegistryEntry[] };
  'mcp.save': McpImportResult;
  'mcp.remove': { ok: true };
  'mcp.setEnabled': { ok: true };
  'mcp.signIn': { authorizationUrl: string };
  'sessions.resumeInterrupted': { ok: true };
  /** Echo generation on raw input and resize when supplied. Other providers and older hosts omit it. */
  'pty.attach': { snapshot: string; cols: number; rows: number; generation?: string };
  'pty.detach': { ok: true };
  'processes.subscribe': SessionProcessesSnapshot;
  'processes.unsubscribe': { ok: true };
  'processes.stop': { stopped: boolean };
  'wake.pause': { paused: boolean };
  'wake.resume': { paused: boolean };
  'wake.state': { paused: boolean };
  'capacity.get': CapacitySnapshot;
  'settings.get': { config: ParleyConfig; locked: Record<string, string> };
  'settings.set': { config: ParleyConfig };
  'rooms.create': { roomId: string };
  /** `messageId` — системная строка ленты «@s04 joined the room». */
  'rooms.addMember': { messageId: string };
  'rooms.rename': { ok: true };
  /** `messageId` — системная строка ленты «@s03 is now the lead». */
  'rooms.setLead': { messageId: string };
  'rooms.setOwner': { ok: true };
  'rooms.delete': { ok: true };
  'rooms.archive': { ok: true };
  'rooms.reopen': { ok: true };
  /** Итог токенов комнаты: целиком, по провайдерам и по участникам. Токены, а не деньги и не доля лимита. */
  'rooms.usage': RoomUsage;
  /** `messageId` — сообщение `decision` при `accept`, письмо ведущему при `return`. */
  'rooms.resolveProposal': { messageId: string };
  'rooms.send': { messageId: string };
  'worktrees.available': { available: boolean };
  'worktrees.diff': WorktreeDiff;
  'worktrees.version': { version: string };
  'worktrees.commit': { commit: string };
  'worktrees.merge': MergeResult;
  'worktrees.discard': { ok: true };
  'worktrees.mergeCheck': MergeCheck;
  'worktrees.hold': { ok: true };
  'worktrees.leftovers': { items: WorktreeLeftover[] };
  'worktrees.removeCopy': RemoveCopyResult;
  'changes.project': ProjectChanges;
  'changes.version': { version: string };
  'changes.commitProject': { commit: string };
  'mail.markRead': { marked: number };
  'pty.send': SendResult;
  'pty.screenText': { lines: string[] };
  'feed.progress': ProgressResult;
  'feed.history': { segments: FeedHistorySegment[] };
  /** One page in native order. `before` requests the preceding page of the same segment. */
  'feed.historyPage': { items: FeedItem[]; before: string | null; unavailable?: true };
  /**
   * `schemaVersion` — `FEED_SCHEMA_VERSION` хоста; дальше дельты `feed.changed` по `revision`.
   * `mode` — режим разрешений сессии (сырая строка CLI), `null` — не известен.
   */
  'feed.snapshot': {
    items: FeedItem[];
    conversation?: FeedConversation;
    revision: number;
    schemaVersion: number;
    mode: string | null;
    /** Кто ответит на одобрения сессии; нет поля — как `window` (Claude, спека 2026-10-07, 5.7). */
    decisions?: FeedDecisions | null;
  };
  'feed.subscribe': { ok: true };
  'feed.unsubscribe': { ok: true };
  /** `applied: false` — карточка уже не ждёт (ответили в терминале, второе нажатие); `state` — её состояние. */
  'feed.decide': { applied: boolean; state: FeedCardState; awaitingConfirmation?: true };
  'feed.interrupt': { ok: true };
  /** `accepted: false` — операция уже закрыта (срок, уход окна) или ушла другому клиенту. */
  'browser.agentResult': { accepted: boolean };
}

export type MethodName = keyof typeof METHODS;
export type NotificationName = keyof typeof NOTIFICATIONS;

export type Params<M extends MethodName | NotificationName> = z.infer<
  (typeof METHODS & typeof NOTIFICATIONS)[M]
>;
export type Result<M extends MethodName> = Results[M];

// Separate dispatch in Host; do not widen MethodName or the phone method list.
export { guestOwnerMethodSchemas, guestOwnerResultSchemas, guestBridgeMethodSchemas, guestBridgeResultSchemas } from './guest.js';
