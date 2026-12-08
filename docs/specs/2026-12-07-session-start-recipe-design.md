# Сессия запускает рецепт комнаты (sg-98): дизайн

- **Дата:** 2026-12-07, редакция 3 (после двух проходов независимого критика s-870 и решений ведущего: `.omc/reviews/2026-12-07-sg98-revision-1.md` и письмо m-11533).
- **Запрос:** предложение бэклога `sg-98` (человек: «да — делаем»); связано с `sg-56` (диспетчер доски).
- **Код, по которому написана спека:** `.worktrees/parley-agents-verify`, `9cce890cb`; база работы — `c1032556c` (`.worktrees/parley-agents-4`: добавлен источник ролей `parley`). Номера строк — по `9cce890cb`; где файл на `c1032556c` отличается, это сказано.
- **План:** `docs/plans/2026-12-07-session-start-recipe-plan.md`.

## 1. Проблема

Рецепт комнаты (состав ролей, режим, ведущий, плейбук) сегодня запускает только человек, через диалог «New session or room»: окно само создаёт сессии по строкам и затем комнату со снимком рецепта (`packages/desktop/src/renderer/components/dialogs/launch-agents.ts:67-118`, `:150-184`). Сессия, которой человек сказал «сделай это через Parley workflow», такого инструмента не имеет: у неё есть `create_room` (только существующие сессии) и `create_swarm` (только исследование), а слово «workflow» в Claude Code — явный вход в его собственный инструмент Workflow, которого Parley не видит. Нужен один инструмент сессии, который делает то же, что диалог, только для рецептов, где человек принимает план до работы, и только для сессий, которые завёл сам человек.

## 2. Что видят человек и агент

Пример. Человек пишет своей сессии s-866 (без роли, запущена им из окна): «Сделай экспорт плана в CSV, используй Parley workflow».

1. Агент читает строку слоя сессии: «Parley workflow» значит `start_recipe`, а не Workflow его CLI. Он вызывает `list_roles {recipes: "workflow"}` — слово-синоним возвращает все рецепты с признаком `startable`: `builtin:plan-build` (verified, 4 агента, `startable: true`), `builtin:debug` (checklist, `startable: true`), `builtin:review` (free, `startable: false`) и рецепты проекта.
2. Агент вызывает `start_recipe {recipe: "builtin:plan-build", goal: "Export a room plan as CSV from the plan card. Acceptance: …"}`.
3. Хост проверяет вызывающего, режим рецепта и пределы (раздел 5), создаёт четыре сессии (Planner — ведущий, Critic, Executor в своём worktree, Reviewer), затем комнату `r-43` в режиме verified, владелец — s-866. В ленте комнаты первой строкой: «Started by @s866 from recipe Plan & build». Ведущему уходят плейбук (письмом `parley`, как сегодня при смене ведущего) и цель письмом от владельца.
4. Агент получает ответ: id работы, комнаты, ведущего и сессий, и фразу «The lead proposes a room plan; the human accepts it before work starts. The lead's report reaches you as a letter…».
5. Человек видит в сайдбаре четыре новые сессии под s-866 (поле `createdBy`, как у `create_session`) и комнату. В шапке комнаты — чип рецепта «Plan & build»; в его всплывающем окне первая строка «Started by S-866 · <ярлык>» с переходом к сессии.
6. Ведущий задаёт человеку вопросы, пишет план и вносит его на приёмку. Человек принимает план карточкой — только после этого идёт работа. Дальше всё как в любой verified-комнате: пункты, владельцы, проверка, итог.
7. Ведущий сдаёт `report`; письмо приходит s-866 как владельцу комнаты.

Если бы человек попросил ревью «через Parley workflow», агент получил бы отказ `mode`: `builtin:review` — комната в режиме free, её работа начинается без принятого плана, такой рецепт человек запускает сам из диалога.

## 3. Интерфейс для диспетчера доски

Одна функция хоста, которую вызывают маршрут агента `/agent/recipes` (инструмент `start_recipe`) и диспетчер доски (`sg-56`). Окно её в первой версии не вызывает (раздел 7).

**Кто что строит.** План этой спеки строит функцию с видом вызывающего `session`, все поля ниже, кроме помеченных «план доски», и все коды ошибок, кроме помеченных так же. План доски (`sg-56`, сессия s-867) добавляет: вид `board`, поля входа `key` и `brief`, ветку `board` в функции, поле `CreateSessionInput.launchBy: 'board'` (класс запуска машины `agent`), значение `origin: 'board'`, проверку бюджета команды и отказ по архивной работе для доски. Тип `RecipeStarterKind` — объединение, открытое для расширения.

**Порядок работ (решено).** `sg-98` реализуется первым; диспетчер доски начинает все свои этапы от вершины ветки `feat/session-start-recipe` и опирается на функцию, поля и коды этого раздела в том виде, в каком их построит план `sg-98`.

**Модуль:** `packages/host/src/recipes/start-recipe.ts`.

```ts
export function createRecipeStarter(deps: RecipeStarterDeps): RecipeStarter;

export interface RecipeStarter {
  start(input: StartRecipeInput): Promise<StartRecipeResult>;
}

/** Зависимости собирает host.ts рядом с маршрутами агента (`host.ts:647-675`). */
export interface RecipeStarterDeps {
  /** `sessionsService.create` — тот же путь, что у create_session и диалога. */
  createSession(input: CreateSessionInput): Promise<CreatedSession>;
  /** Общий кэш каталога ролей хоста (`createCachedCatalog`, host.ts:673-675). */
  roleCatalog(cwd: string): Promise<RoleCatalog>;
  /** Строки провайдеров, как у `/agent/providers` (`listProviderRows`, host.ts:664-668). */
  providers(): Promise<ProviderRow[]>;
  now(): number;
}

export type RecipeStarterKind =
  | { kind: 'session'; sessionId: string }       // start_recipe; строит этот план
  | { kind: 'board'; cardId: string };           // план доски

export interface StartRecipeInput {
  projectPath: string;
  workId: string;
  recipeId: string;                // 'builtin:plan-build' или 'project:<имя>'
  goal: string;                    // 1..4096 знаков; уходит ведущему письмом
  starter: RecipeStarterKind;
  /** План доски. Ключ повтора; сессия его не передаёт — хост считает его сам (5.6). Доска: `board:<cardId>:<dispatchRowId>-<attempt>`. */
  key?: string;                    // 1..200 знаков, только [A-Za-z0-9:_-]
  /** План доски. Текст, который дописывается в задачу каждого участника (текст карточки). */
  brief?: string;                  // до 4096 знаков
  title?: string;                  // до 120; по умолчанию `${имя рецепта}: ${первые 60 знаков цели}`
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
  /** Есть, только если непусто: сессии, чей запуск встал в очередь машины, как `queued` у create_session. */
  queued?: Record<string, 'machine-limit' | 'memory-critical'>;
  /** Есть, только если непусто: сессии, ждущие согласия человека, как `held` у create_session. */
  held?: Record<string, 'folder-trust' | 'project-mcp'>;
}
```

**Ошибки.** Функция бросает `HostError` с `data.code` из списка; маршрут агента отдаёт `{ok: false, error: {code, message}}`, как `/agent/swarms` (`packages/host/src/agent/swarm-endpoint.ts:92-97`). Тексты — в разделе 5.

| `data.code` | Когда | Вид вызывающего |
|---|---|---|
| `bad_request` | неверные аргументы, ключ не по форме | все |
| `workspace-archived` | работа в архиве | session (для доски — план доски) |
| `caller-unavailable` | сессии-вызывающего нет или она закрыта | session |
| `recipe-session` | вызывающий создан запуском рецепта (5.1) | session |
| `origin` | вызывающего завёл не человек (5.1) | session |
| `swarm` | вызывающий — участник роя | session |
| `recipe-room` | вызывающий — участник комнаты с рецептом | session |
| `role` | встроенная роль, которой запуск запрещён (5.1) | session |
| `mode` | режим рецепта `free` или `discussion` (5.2) | session; доска запускает любой режим (Delegate — Go человека) |
| `recipe-missing` | рецепта с таким id нет или файл битый | все |
| `recipe-not-ready` | строка не готова: роль отсутствует или не подходит провайдеру, роль только для чтения на Grok (5.5) | все |
| `provider` | нужный строке провайдер недоступен на машине | все |
| `recipe-limit` | лимит запусков рецептов на работу в час (5.3) | все |
| `concurrent`, `launches`, `new-sessions`, `messages`, `fanout` | бюджет работы или комнаты вызывающего (5.4), коды `ResourceDeniedCode` | session (для доски — план доски) |
| `starting` | запуск с тем же ключом идёт в другом вызове и не закончился за 300 с | все |
| `partial` | часть сессий создана, следующая упала; `data.sessionIds` — созданные, `data.failed` — строка и причина | все; повтор с тем же ключом продолжит |

**Для доски, как договорено с s-867 (строит план доски):** нет проверок вызывающего (5.1) и режима (5.2); лимит в час (5.3) общий; сессии создаются без `requestedBy`, с `launchBy: 'board'` и `origin: 'board'`; комната `creator: 'human'`, `ownerId: null`, отчёт ведущего уходит человеку; каждая сессия несёт `recipeStart`, поэтому вызвать `start_recipe` не может; цель — заголовок карточки, `brief` — текст карточки до 4096 знаков. Запуск одной сессии с ролью эта функция не покрывает.

## 4. Инструменты

### 4.1. `start_recipe` (новый, канал агента)

Объявляется рядом с `create_session` и `create_swarm` в `agentChannelTools` (`packages/core/src/mcp/tools.ts:864-866`), исполняется маршрутом хоста `POST /agent/recipes` по образцу `swarmCall` (`packages/core/src/mcp/swarm-tools.ts:54-89`). Сессиям шести встроенных ролей, которым запуск запрещён (5.1), не объявляется (раздел 8).

```ts
export const START_RECIPE_TOOL: Tool = {
  name: 'start_recipe',
  description: 'Start a Parley recipe in checklist, verified or autonomous mode: the host creates its sessions and a room you own and gives the lead your goal; the lead proposes a room plan and the human accepts it before work starts. A person\'s "Parley workflow", "pipeline" or "recipe" means this tool, not your CLI\'s Workflow tool or subagents (Parley does not show them). Find recipes with list_roles {recipes: ""}.',
  annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: true },
  inputSchema: {
    type: 'object',
    properties: {
      recipe: { type: 'string', minLength: 1, maxLength: 200, description: 'Recipe id from list_roles {recipes}.' },
      goal: { type: 'string', minLength: 1, maxLength: 4096, description: 'What the room must deliver; acceptance criteria if known.' },
      title: { type: 'string', minLength: 1, maxLength: 120 },
      provider: { type: 'string', minLength: 1, description: 'For rows the recipe leaves open; default: yours.' },
    },
    required: ['recipe', 'goal'],
    additionalProperties: false,
  },
};
```

`idempotentHint: true`: повтор того же вызова возвращает ту же комнату (5.6).

**Ответ при успехе** — как у `create_swarm`/`create_session` (`packages/core/src/mcp/session-tools.ts:61-70`): первый блок — JSON результата целиком, затем фразы. Пример (машина свободна, согласий не нужно — полей `queued` и `held` нет):

```json
{"workId":"w-0054","roomId":"r-43","leadSessionId":"s-901","sessionIds":["s-901","s-902","s-903","s-904"],"recipeId":"builtin:plan-build","mode":"verified","existing":false}
```

Блоки текста после JSON:
- всегда: `The lead proposes a room plan; the human accepts it before work starts. The lead's report reaches you as a letter: wait for it with wait_for("inbox", 1500).`
- при `existing: true`: `This recipe was already started with the same goal: this is that room; nothing new was created.`
- при `queued`: `Some sessions are queued: this machine is at its agent limit or low on memory. They start by themselves when a slot frees.`
- при `held`: `Some sessions wait for the human (folder trust or project MCP servers); they start by themselves after that.`

**Отказы** — `isError: true`, текст `${code}: ${message}`, как у роя (`swarm-tools.ts:85-86`). 401 и 404 — фразы `swarmCall` (`:72-73`) с `start_recipe`. Сбой связи, предел времени, HTTP не 200 и нечитаемый ответ — один текст (I7):

`Parley's host did not return a start result. Call start_recipe again with the same recipe and goal: it continues without duplicates. Do not put these sessions in a room yourself.`

### 4.2. Поиск рецептов: параметр `recipes` у `list_roles`

Необязательный параметр у существующего `list_roles` (`packages/core/src/mcp/tools.ts:585-587`, обработчик `:2004-2009`): каталог ролей там уже есть, а рецептам нужен именно он, чтобы показать статус строк.

```ts
{
  name: 'list_roles', annotations: READS,
  description: 'List roles (ids for create_session), without prompts or paths; with recipes, recipes for start_recipe.',
  inputSchema: { type: 'object', properties: {
    recipes: { type: 'string', maxLength: 200, description: 'Search words; "" lists all.' },
  }, additionalProperties: false },
}
```

С `recipes` ответ — только рецепты (роли не печатаются):

```json
{"recipes":[{"id":"builtin:plan-build","name":"Plan & build","description":"…","mode":"verified","agents":[{"role":"builtin:planner","lead":true,"worktree":false,"status":"ready"}, …],"ready":true,"startable":true}],"invalid":[{"id":"project:broken","file":"broken.md","reason":"invalid-yaml"}],"partial":false}
```

- `reason` — `diagnostic.code` битой записи (`packages/core/src/recipes/types.ts:23-24`, `:31`).
- `ready` — все строки в статусе `ready`; `startable` — `ready` и режим `checklist`, `verified` или `autonomous` (5.2).
- Поиск: пустая строка, а также любое из слов-синонимов `workflow`, `pipeline`, `recipe`, `recipes`, `parley workflow` (без учёта регистра, после обрезки пробелов) — все рецепты. Иначе — рецепты, у которых каждое слово запроса встречается в id, имени или описании (без учёта регистра). Ничего не нашлось — пустой список и `hint: "No recipe matches; list_roles {recipes: \"\"} lists all."`. Плейбук в ответ не входит.

### 4.3. Строка слоя сессии

Строк в стабильной части слоя 13 из 14 (`GUIDANCE_MAX_LINES`, `packages/core/src/work/guidance.ts:22`; строки `:124-148`), новой строки не будет: фраза дописывается в конец строки `create_session` (`guidance.ts:128`), где уже сказано «Native provider subagents remain separate»:

` A person's "Parley workflow", "pipeline" or "recipe" means start_recipe, not your CLI's Workflow tool or subagents (Parley does not show them); without start_recipe, ask the human.`

Хвост «without start_recipe, ask the human» добавлен после ревью кода (2026-12-07, замечание M2): фразу слоя получает и сессия, которой инструмент не объявлен (раздел 8), а позвать необъявленный инструмент CLI не даст. Без хвоста такой сессии сказано, чего не делать, но не сказано, что делать.

### 4.4. Гид

В тему `rooms` гида (`packages/core/src/work/guide.ts:344`) — абзац:

`start_recipe starts a recipe in checklist, verified or autonomous mode as a room you own: the host creates its sessions, makes the recipe's lead the room lead and sends it your goal. The lead proposes a room plan; the human accepts it before work starts. Recipes in free or discussion mode are started by the human from the window. Only a session the human started may call it, and not with the built-in executor, verifier, researcher, reviewer, critic or debugger role; a session created by another session, a recipe, a swarm, the engine or the assistant may not, nor a member of a recipe room. Limits: 3 recipe starts per workspace per hour and the usual session and launch limits. Calling it again with the same recipe and goal returns the same room or continues an unfinished start.`

## 5. Пределы

### 5.1. Кто может вызвать: происхождение сессии, затем роль

Хост берёт вызывающего из токена канала (как `/agent/swarms`, `swarm-endpoint.ts:29`); всё остальное — из карты. Текст роли и аргументы модели на решение не влияют.

**Происхождение.** Новое необязательное поле сессии `origin`, записывается один раз при создании и больше не меняется. Его пишет `SessionsService.create` на каждом пути, который действует не от человека; нет поля — сессию завёл человек. Все вызовы `SessionsService.create` на `c1032556c`:

| Вызов | Где | От чьего имени | `origin` |
|---|---|---|---|
| `/agent/sessions` (`create_session`) | `packages/host/src/host.ts:629-632` → `agent/session-endpoint.ts` | сессия-агент (`requestedBy`) | `'agent'` |
| `/agent/swarms` (`create_swarm`, `swarm_add`) | `host.ts:647-651` → `agent/swarm-endpoint.ts:70-81` | сессия-агент; поле `swarm` | `'swarm'` |
| метод `swarms.create` | `packages/host/src/methods/swarms.ts:26` | человек запускает рой; королева — участник роя | `'swarm'` |
| автономный движок | `host.ts:652-657` → `rooms/autonomous-engine.ts:434`, `:852` (`requestedBy: ENGINE`) | движок | `'engine'` |
| ассистент острова (карточки действий, Telegram) | `host.ts:1172-1183` ← `assistant/assistant-service.ts:1473-1476` ← `assistant/run-plan.ts:218` | ассистент | `'assistant'` (поле передаёт обвязка `host.ts:1172`) |
| запуск рецепта (новый) | `host/src/recipes/start-recipe.ts` (`requestedBy` = вызывающий) | сессия-агент | `'agent'` |
| диспетчер доски | план доски | доска | `'board'` (план доски) |
| метод `sessions.create` (окно, телефон через `REMOTE_LAUNCH_METHODS`, `server.ts:138`) | `packages/host/src/methods/sessions.ts:74` | человек | нет поля |
| быстрая новая сессия (`createNewSession`) | `sessions-service.ts:2085`, `:2094` → `core/work/launch.ts:931` | человек | нет поля |

Мимо `SessionsService.create` сессию заводит только CLI `parley-core` в терминале человека (`packages/core/src/cli.ts:162`): поля нет, это человек.

Правило вывода в `create`: `origin = input.origin ?? (input.swarm ? 'swarm' : input.requestedBy === ENGINE ? 'engine' : input.requestedBy !== undefined ? 'agent' : нет)`. Поле пишется на всех трёх ветках `create` (`sessions-service.ts:2084-2099` на `c1032556c`): запись `pending` с задачей (`createPendingSession`, `core/work/launch.ts:1012`), и пустая задача или `workId === null` — `createNewSession` (`launch.ts:931`) и затем `applyChoice` (`sessions-service.ts:1955`). Пустую задачу даёт, например, ассистент (`assistant/run-plan.ts:243`). Сессию на всех ветках строит `addSession` по белому списку полей (`core/work/map.ts:134-177`, тип `NewSession` — `:108`), поэтому оба поля (`origin`, `recipeStart`) добавляются и туда. `input.origin` принимают только внутренние обвязки хоста; маршруты агента его не пропускают (их списки ключей не меняются).

Разбор карты: `origin` — строка или нет поля; не строка → отказ читать карту (`invalid session origin`), как у роли (`packages/core/src/work/map.ts:820-822` на `c1032556c`). Незнакомая строка (например `'board'` для этой сборки до плана доски) сохраняется как есть и значит «не человек». Старая сборка без этого поля по коду ключ сессии не удаляет (`migrateSession`, `map.ts:805-840` на `c1032556c`, без белого списка; строки сессий хранятся JSON целиком), но и не пишет его новым сессиям и `start_recipe` не знает.

**Отказы по происхождению** — в таком порядке, по одной причине и одному тексту:
1. `caller-unavailable`: `caller-unavailable: this session is no longer available.`
2. `workspace-archived`: `workspace-archived: the workspace is archived.`
3. `recipe-session` (есть `recipeStart`): `recipe-session: <id> was created by a recipe start; it cannot start another recipe. Ask the room owner or the human.`
4. `origin` (есть `origin`): `origin: <id> was created by <another session | a swarm | the autonomous engine | the assistant | the board>; only a session the human started may start a recipe. Ask the human.`
5. `origin` (есть `createdBy` — сессии, созданные до поля `origin`): `origin: <id> was created by <createdBy>; only a session the human started may start a recipe. Ask the human.`
6. `swarm` (участник роя без `origin` — до поля): `swarm: swarm members cannot start recipes.`
7. `recipe-room` (участник комнаты с `recipe !== null`, в том числе созданной человеком из диалога): `recipe-room: <id> is a member of recipe room <r-NN>; a recipe room cannot start another recipe. Ask the human.`

**Роль** — после происхождения. Допущены: без роли; роль, которую сделал сам человек (источник `parley`, `claude` или `codex`; `parley` есть на `c1032556c`, `packages/core/src/work/types.ts:15`); встроенные `builtin:feature-lead`, `builtin:planner`, `builtin:architect` (`packages/core/src/roles/builtin.ts:20`, `:40`, `:55`). Отказ — встроенные executor, verifier, researcher, reviewer, critic, debugger, даже если сессию завёл человек: `role: start_recipe is not for the built-in <name> role; ask the human or a session that leads or plans.`

**Что эта версия теряет.** Сессия, созданная агентом, не запускает рецепт никогда, даже с ролью ведущего (например feature-lead, созданный главной сессией человека). Механизм «глубины» по цепочке `createdBy` не нужен: ни одна сессия, созданная агентом, рецептом, роем, движком, ассистентом или доской, рецепт не запускает. Вопрос 1 в разделе 11.

**Остаток для старых сессий.** Сессия, созданная агентом до этой сборки, чей создатель потом удалён, читается без `origin` и с `createdBy: null` (`map.ts:201`) и проходит правило происхождения. Её роль проверяется как обычно. Так же читаются сессии, которые ассистент создал до этой сборки или старой сборкой: у них нет ни `origin`, ни `createdBy`, и в карте они выглядят как запущенные человеком.

### 5.2. Режим рецепта: только с приёмкой плана

Для `kind: 'session'` допускаются рецепты в режимах `checklist`, `verified`, `autonomous`: в них ведущий вносит план, и работа назначается только после приёмки человеком. Режимы `free` и `discussion` — отказ:

`mode: recipe <id> runs in <mode> mode, where work starts without a plan the human accepts; ask the human to start it from the New session or room dialog.`

`builtin:review` — режим `free` (`packages/core/src/recipes/builtin.ts:24`), поэтому в этой версии сессия его не запускает. Рецепт проекта может задать любой из пяти режимов (`packages/core/src/recipes/parse.ts:33`, на `c1032556c` — `:35`); правило смотрит режим снимка в момент вызова. Доска запускает любой режим (Delegate — Go человека).

### 5.3. Число запусков: 3 на работу за скользящий час

Считаются запуски за последние 60 минут (`RESOURCE_WINDOW_MS`, `packages/core/src/work/resource-policy.ts:21`): каждая комната с полем `start`, созданная за час, — отдельно, без схлопывания по ключу (иначе цикл «запуск — `archive_room` — запуск с той же целью» держал бы счёт на одном ключе); плюс разные ключи сессий с `recipeStart.at` за час, у которых комнаты с этим ключом нет (упавший запуск тоже тратит место); плюс запуски, идущие в этом процессе. Для всех видов вызывающего.

Почему 3. Каждая комната рецепта приносит человеку план на приёмку: три в час — предел внимания человека, а не машины. Сессии ограничены отдельно и суточно: самый большой встроенный рецепт — 4 сессии (`recipes/builtin.ts:8-13`), а `workNewSessions` по умолчанию 50 за 24 часа (`resource-policy.ts:24`, `:65-80`), так что запуски на пределе (12 сессий в час) упрутся в суточный порог примерно за 4 часа. `roomConcurrent` (12) — порог одной комнаты и с этим лимитом не связан. Для сравнения: `create_room` держит 5 комнат в час на сессию (`tools.ts:1642`). Число постоянное, без настройки (вопрос 3).

Текст: `recipe-limit: <n> recipe starts in this workspace in the last hour (limit 3). Wait, use a room you own, or ask the human.`

### 5.4. Бюджет и машина (для `starter.kind: 'session'`)

Для доски бюджет описывает план доски (раздел 3).

До первой сессии, по свежей карте:
- команда помещается в бюджет работы: `teamStartFits(resourceStatus(map, limits, now), N)` (`resource-policy.ts:630-646`; та же функция, что строка бюджета в диалоге, `NewSessionOrRoomDialog.tsx:493-501`); `N > roomConcurrent` — отказ `concurrent` с областью `room`;
- новые сессии: `recentCreations(map, 'session', now) + N <= workNewSessions` и, если вызывающий в комнате, `recentCreations(map, 'session', now, room) + N <= roomNewSessions` — то же, что `create` спишет с комнаты вызывающего (`sessions-service.ts:2143-2151`);
- письмо с целью ведущему: `assertRate` и `assertMessageBudget` на одно письмо от вызывающего (как `tools.ts:1687-1690`) — пробой в записи карты, которая ничего не пишет (образец `NothingToDeliver`, `packages/host/src/rooms/rooms-service.ts:146-165`). Приглашений нет: комната создаётся тихо, как в диалоге (`quiet: true`, `launch-agents.ts:173`).

Отказ — `ResourceDeniedError` соответствующего кода и текст `deniedForAgent` (`resource-policy.ts:195-196`).

Затем каждая сессия создаётся через `sessionsService.create` с `requestedBy` = вызывающий (`sessions-service.ts:2138-2160`): пороги, резерв запуска и учёт созданий — ровно как у `create_session`. Предел машины — не отказ, а очередь (`queued`).

**Что может упасть после проверок** (ответ `partial`, повтор продолжает): другой агент работы израсходовал бюджет между проверкой и созданием (блокировка только на ключ, не на работу); не создался worktree (git); провайдер исчез из `providers.json` между проверкой и запуском; ошибка записи карты (диск, блокировка); сессию закрыли между созданием и комнатой (тогда повтор создаёт её строку заново). Согласие на папку и очередь машины — не сбой (`held`, `queued`).

Сколько сессий создают встроенные рецепты: plan-build — 4, debug — 2 (review сессия не запускает). На машине 2026-12-07 (`get_capacity`): живых 11 из 18, «canStart: 7»; пороги работы у человека выше значений по умолчанию (живых 5/64, новых за сутки 53/300).

### 5.5. Состав и провайдеры

- Рецепт ищется по свежему каталогу (`listRecipeCatalog`, `packages/core/src/recipes/catalog.ts:69`) в момент вызова; снимок кладётся в комнату, как делает окно (`launch-agents.ts:152-161`).
- Строки строит общая функция `recipeLaunchRows` (раздел 7) с правилами окна (`launch-agents.ts:72-105`): провайдер строки — явный провайдер рецепта; иначе `provider` из вызова; иначе разрешённый ролью провайдер, если он доступен; иначе провайдер вызывающей сессии. Модель уходит, только если у провайдера есть список моделей и она в нём, или это семейство qwen без списка (`agent-rows.ts:63-67`); усилие — только если оно есть среди уровней этой модели (`agent-rows.ts:73-76`, правило уровней — `effortsFor`, `packages/core/src/providers.ts:1236`). Режим Kimi рецепт не задаёт.
- Отказы строки до первой сессии: статус роли не `ready` (`recipes/types.ts:28`) или роль только для чтения на Grok (`launch-agents.ts:77-79`) — `recipe-not-ready: row <n> (<role>) is <status>; fix the recipe or ask the human.`; провайдер недоступен — `provider: provider "<id>" for row <n> is not available on this machine; pick another with provider.`
- worktree — по строке рецепта и только в git-проекте (`isGitRepo`, `packages/core/src/work/worktree.ts:73`), как `wantsWorktree(...) && worktreeAvailable` (`launch-agents.ts:95`).
- `lean` — по настройке `leanAgents`, как участники `swarm_add` (`swarm-endpoint.ts:74-76`).
- Задача сессии обязательна, когда сессию создаёт агент (`sessions-service.ts:2034`). Хост пишет её сам:
  - ведущему: `You lead a Parley room started from the recipe "<name>" by <starter>. Its goal and the playbook arrive as letters in a moment: wait for them with wait_for("inbox", 1500), then plan with the human.`
  - остальным: `You are a participant of a Parley room started from the recipe "<name>". Your part arrives from the room lead as a letter: wait for it with wait_for("inbox", 1500).`

### 5.6. Повтор не создаёт вторую комнату

- Ключ сессии: `s:` + первые 32 hex `sha256(callerId + "\n" + recipeId + "\n" + goal.trim())`.
- Комната с тем же ключом есть и не в архиве → ответ с `existing: true`, ничего не создаётся.
- Тот же ключ уже идёт в этом процессе хоста → второй вызов ждёт первый (до 300 с) и отдаёт его результат; не дождался — `starting: a start with the same recipe and goal is still in progress; call start_recipe again in a minute.`
- Хост перезапустился посреди запуска: созданные сессии несут `recipeStart: {key, row, at}`. Повтор с тем же ключом берёт живые (не `closed`) сессии с этим ключом, **не состоящие ни в одной комнате**, на их строки, создаёт недостающие и затем комнату.
- Комната с этим ключом в архиве → ключ свободен; её сессии остаются в ней участниками (архив их не выводит, `packages/core/src/work/rooms.ts:485-507`), поэтому новая комната собирается из новых сессий.

### 5.7. Частичный сбой

Сессии создаются по строкам по очереди, как в окне (`launch-agents.ts:64-67`). Упала строка k — созданные не закрываются; ответ `partial: created <ids>; row <k> (<role>) failed: <reason>. Call start_recipe again with the same recipe and goal to continue; nothing is duplicated. Do not put these sessions in a room yourself.` Повтор продолжает по 5.6. Неудачный запуск занимает место в лимите 5.3.

## 6. Комната и наблюдение

### 6.1. Новые поля карты (все необязательные; нет — значит нет)

- `WorkSession.origin?: string` — откуда сессия (5.1); пишется один раз.
- `WorkSession.recipeStart?: { key: string; row: number; at: string }` — сессия создана запуском рецепта (5.1, 5.3, 5.6).
- `Room.start?: { by: string; key: string }` — комната создана запуском рецепта; `by` — id сессии-вызывающего или `human` (доска).

Разбор карты проверяет форму `recipeStart` и `start` рядом с проверкой `recipe` (`map.ts:749-751`); битое поле — отказ читать, как у `recipe`. Удаление сессии `start.by` не трогает (`map.ts:198-206` чистит только `parent`, `createdBy`, `contextFrom`, `ownerId`): в окне такая строка показывает тег без перехода (6.3).

### 6.2. Создание комнаты

Одна функция core для комнаты с рецептом, `addRecipeRoom(map, letters, init)` в `packages/core/src/work/recipe-room.ts`, вынесенная из `createHumanRoom` (`packages/host/src/rooms/rooms-service.ts:99-144`): `addRoom` со снимком, отметка `recipeLeadNotified` для ещё не запущенного ведущего (`:129-131`), `leaveOtherRooms` для каждого участника (`:132`). Ею пользуются и `createHumanRoom`, и функция запуска.

Функция запуска в одной записи карты:
1. Повторная проверка ключа (5.6) и `recentCreations` по свежей карте.
2. `addRecipeRoom` с `creator` и `ownerId` = вызывающий, `mode` рецепта, `start`.
3. Системная строка ленты первой: `Started by @sNNN from recipe <name>` — новая `addRoomStartMessage` рядом с `addRoomOriginMessage` (`packages/core/src/work/rooms.ts:279-289`).
4. Письмо ведущему от владельца в комнате, `kind: 'note'`, текст — `goal`; бюджет писем — как у `send_message`.
Приглашений нет (тихая комната, как в диалоге). Плейбук ведущему доставляет `reconcileRecipeLeads` (`packages/core/src/work/recipe-lead.ts:29`) письмом `parley`: хост зовёт `deliverRecipeToNewLeads` на изменения карты (`packages/host/src/wake/wake-service.ts:1899`), а не только из `rooms.create`.

### 6.3. Где человек видит, кто запустил

Шапка комнаты: подзаголовок уже говорит `Created by <ярлык> · Owner <ярлык>` (`packages/desktop/src/renderer/components/rooms/feed-model.ts:340-347`), чип рецепта стоит в ряду режима (`RoomHeader.tsx:73-74`, `RoomPanel.tsx:608`). Изменения:
- `RoomRecipeChip` (`packages/desktop/src/renderer/components/rooms/RoomRecipeChip.tsx`) получает необязательный `startedBy`. Во всплывающем окне над плейбуком — строка `Started by S-866 · <ярлык>` кнопкой, открывающей вкладку сессии; сессии уже нет в карте — `Started by S-866` без кнопки; доска — `Started from a board card`. Подсказка чипа (`title`) — `Recipe: <name> · started by S-866`.
- Первая строка ленты — системная строка 6.2(3); упоминание сессии в ленте уже рисуется чипом.
- Сайдбар: созданные сессии стоят под вызывающим (`createdBy`, `sessions-service.ts:2114`).
- Строки окна: английские в `packages/desktop/src/shared/catalogs/project.ts` (раздел `recipes`, `:252`), русские там же (`:527`): `Started by {tag} · {label}` / `Запустил {tag} · {label}`; `Started by {tag}` / `Запустил {tag}`; `Recipe: {name} · started by {tag}` / `Рецепт: {name} · запустил {tag}`; `Started from a board card` / `Запущено с карточки доски`.

## 7. Окно и хост: почему сборка не расходится

Сегодня сборка живёт в окне: рецепт → строки (`applyRecipe`, `NewSessionOrRoomDialog.tsx:324-349`), строки → `sessions.create` по очереди с фильтрами строки (`launch-agents.ts:67-118`), затем `rooms.create` со свежим снимком (`:150-184`). Человек в диалоге может править строки после выбора рецепта, повторять упавшие и выбирать режим Kimi; это уже не чистый рецепт. Поэтому диалог не переводится на функцию хоста, а общими становятся части, где расхождение было бы ошибкой:

1. **Рецепт → строки и фильтры строки.** Чистая функция core `recipeLaunchRows(entry, {providers, fallbackProvider})` в `packages/core/src/recipes/launch-rows.ts`: роль, провайдер, ведущий, worktree, тронутые модель и усилие и их отбор по провайдеру, отказ Grok для роли только для чтения — правила `applyRecipe` и `startAgents`. `applyRecipe` строится из её результата; `chosenModel`/`chosenEffort` окна (`agent-rows.ts:63-76`) берут отбор id из той же функции, подписи уровней остаются в окне. Хост пользуется ею же. Тест паритета сверяет строки с эталоном, записанным с сегодняшнего поведения диалога до правки, а не с самой функцией.
2. **Комната с рецептом.** `addRecipeRoom` (6.2) — одна для `createHumanRoom` и функции запуска.

Последовательность «сессии по очереди, затем комната» повторена на хосте; она опирается на те же методы хоста.

## 8. Цена в контексте

Замер 2026-12-07 на `9cce890cb` (tsx по исходникам, байты UTF-8), тексты редакций 2 и 3:

| Что | Сейчас | Потолок | Прибавка |
|---|---|---|---|
| строки `description` в `TOOLS` + `create_session` (`tools-size.test.ts:23`) | 6413 | 6643 | +67 (`list_roles`) |
| JSON схем `TOOLS` + `create_session` (`tools-size.test.ts:24`) | 24 822 | 24 826 | +158 (`list_roles`) |
| `start_recipe`: строки `description` | — | — | 544 |
| `start_recipe`: JSON инструмента | — | — | 1064 (1065 с запятой) |
| стабильная часть слоя (`context-budget.ts:37`, с навигатором скиллов) | 4108 | 4160 | +144 |

Сессия, которой инструмент объявлен, платит около 1367 байт (1065 + 158 + 144). Сессии, которым хост всегда откажет, платят 302 байта (158 + 144): `start_recipe` им не объявляется, экономия 1065 байт на сессию. Это шесть запрещённых встроенных ролей и любая сессия с `origin`, `createdBy` или `recipeStart` — то есть все сессии, созданные запуском рецепта, роем, движком, ассистентом или другой сессией. Токены не измерены; при 4 байтах на токен это около 340 и 75 токенов.

Скрытие — тем же путём, что профиль `short` у Codex: параметр конфигурации MCP-сервера (`McpConfigParams`, `packages/core/src/work/mcp-config.ts:70-71`, `:141`, `:228`) → переменная окружения сервера → поле `McpContext` (`packages/core/src/mcp/context.ts:181`) → список инструментов (`tools.ts:864-878`, `:2361`). Новый параметр `recipeTool: 'off'` (переменная `RECIPE_TOOL`) ставит запуск (`packages/core/src/work/launch.ts:488`, `:680`), когда роль сессии — одна из шести или у сессии есть `origin`, `createdBy` или `recipeStart`: запуск строит конфигурацию по записи сессии из карты, поля ему доступны. Скрытие не граница прав: хост всё равно отказывает (5.1), и вызов скрытого инструмента по имени получает отказ хоста.

## 9. Что сознательно не делается

- Никакой настройки, позволяющей агенту пропустить приёмку плана человеком.
- Сессия не запускает рецепты в режимах `free` и `discussion`, в том числе встроенный `builtin:review` (5.2).
- Сессия, созданная не человеком, рецепт не запускает (5.1), даже с ведущей ролью.
- Окно не получает метода `recipes.start`; диалог работает как раньше (раздел 7).
- Слово «workflow» стоит только в двух фразах, отсылающих от него к `start_recipe` (описание инструмента 4.1 и строка слоя 4.3), и в списке синонимов поиска (4.2). В гиде оно уже есть в другом смысле (`guide.ts:74-75`, «Free keeps the existing conversation workflow») и не трогается.
- Нет переопределений по строкам (модель, усилие, провайдер построчно) в инструменте: только общий `provider`.
- Запрета `create_room` для сессий с `recipeStart` нет: текст ответа (4.1, 5.7) просит повторить `start_recipe`.
- Ветку доски, `launchBy` и `origin: 'board'` этот план не строит (раздел 3).

## 10. Риски

- **Модель не послушает строку слоя.** Строка описывает, а не запрещает: Claude Code может всё равно позвать свой Workflow. Приёмка включает одну ручную проверку на настоящей сессии Claude Code (план, задача 6.1), с согласия человека — она тратит его подписку.
- **Ведущий получает задачу раньше комнаты.** Сессии стартуют до комнаты (как в окне); ведущий по задаче ждёт писем. Если модель начнёт сама, вреда нет: в режимах с приёмкой работа без плана не назначается, но ход будет лишним.
- **Частичный сбой оставляет сессии без комнаты** до повтора. Они видны под вызывающим и закрываются как любые созданные им сессии; место в лимите занято.
- **Граница правила вызывающего.** Процесс того же пользователя (агент с shell) может создать сессию через CLI `parley-core` (`packages/core/src/cli.ts:162`, без `origin`) или править карту напрямую. Правило 5.1 держит кооперативных агентов и собственные пути Parley; это не песочница против процесса того же пользователя.
- **Блокировка на ключ — в памяти процесса.** Два процесса хоста над одной базой не поддерживаются; после перезапуска действует отметка сессий (5.6).
- **Старые сессии** (5.1, «Остаток»): агентская сессия до этой сборки с удалённым создателем проходит проверку происхождения.

## 11. Вопросы человеку

1. **Кто может вызывать.** Рекомендация: только сессия, которую завели вы (без роли, со своей ролью или со встроенной ведущей), — строгое правило 5.1. Другой вариант: пускать и сессии, созданные агентом, со встроенной ведущей ролью. Для этого право нужно наследовать при создании (поле «создан допущенной сессией»), с отдельными тестами; цепочка «ведущий создаёт ведущего, тот запускает рецепт» станет возможной до лимита 3 в час.
2. **Рецепты в режиме free.** Рекомендация: оставить отказ. Другой вариант: разрешить рецепты в режиме free, у которых каждая строка — роль только для чтения (это `builtin:review`). Цена: ещё одно правило и тест; такая комната начинает читать код и тратить токены без вашего Go, но ничего не меняет.
3. **Лимит 3 в час — постоянный.** Рекомендация: постоянный в первой версии. Другой вариант — настройка: новый ключ `ResourceLimits`, строка в разделе Limits настроек, строки в двух каталогах и тест границ.
4. **Ветка.** Рекомендация: `feat/session-start-recipe` от вершины `feat/parley-agents-4-schedules` на момент начала (сейчас `c1032556c`), как вы просили. Довод против: этапы «Агентов» ещё не слиты, и PR ветки понесёт их diff; если они к началу будут в master, ветка берётся от `origin/master`, и в плане меняется только строка базы. Диспетчер доски (`sg-56`) начинает все свои этапы от вершины этой ветки (решено, раздел 3).
