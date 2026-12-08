# Сессия запускает рецепт комнаты (sg-98): план реализации

- **Goal:** сессия, которую завёл человек и которой он сказал «используй Parley workflow», запускает рецепт комнаты с приёмкой плана (checklist, verified, autonomous) одним инструментом `start_recipe`; хост создаёт сессии и комнату, как диалог «New session or room», вызывающий становится владельцем, ведущий вносит план на приёмку человека; доска (`sg-56`) зовёт ту же функцию хоста (её ветку строит план доски).
- **Architecture:** чистые правила и общие куски в core (`recipes/launch-rows.ts`, `recipes/start-rules.ts`, `recipes/agent-view.ts`, `work/recipe-room.ts`); происхождение сессии `origin` пишет `SessionsService.create`; функция хоста `createRecipeStarter` (`host/src/recipes/start-recipe.ts`); маршрут агента `POST /agent/recipes`; инструмент канала агента `start_recipe`, скрытый от шести запрещённых ролей; поиск — параметр `recipes` у `list_roles`; в окне — строка «Started by» в чипе рецепта.
- **Tech Stack:** TypeScript, Node (хост), Electron + React (окно), vitest, Playwright.
- **Spec:** `docs/specs/2026-12-07-session-start-recipe-design.md` (редакция 3).
- **База:** новая ветка `feat/session-start-recipe` от вершины `feat/parley-agents-4-schedules` на момент начала работы (сейчас `be35db986`: добавлен источник ролей `parley`); так просил человек. Номера строк — по `760d4dfc3`; где на `be35db986` иначе, сказано. Код ищется по именам, строки только подсказка. Если этапы 0–4 «Агентов» к началу уже в master, вопрос базы — к человеку (спека, вопрос 4); исполнитель базу сам не меняет. Порядок решён: `sg-98` реализуется первым, диспетчер доски (`sg-56`) начинает все свои этапы от вершины `feat/session-start-recipe`.

## Решения, принятые при планировании

| № | Решение | Почему |
|---|---|---|
| П1 | Диалог окна не переводится на функцию хоста; общими становятся «рецепт → строки и фильтры строки» (`recipeLaunchRows`) и «комната с рецептом» (`addRecipeRoom`) | в диалоге человек правит строки, повторяет упавшие, выбирает режим Kimi; расхождение опасно ровно в двух местах, они и общие (спека, 7) |
| П2 | Поиск рецептов — параметр `recipes` у `list_roles`, а не новый инструмент | +158 байт JSON против ~450 у отдельного инструмента; каталог ролей там уже есть (`tools.ts:2004-2009`) |
| П3 | Правила допуска — чистые функции core над картой; хост только зовёт их | их можно проверить без хоста; доска пользуется теми же функциями |
| П4 | Кто может вызвать, решает поле `origin`, записанное при создании, а не обход `createdBy` | `createdBy` — поле сайдбара: чистится при удалении создателя (`map.ts:201`), у движка и роя не ставится (`sessions-service.ts:2114`); решение ведущего по I1–I3 |
| П5 | Отметка `WorkSession.recipeStart {key, row, at}` — основа повтора после перезапуска хоста и счёта лимита | одно поле закрывает два правила; отдельной таблицы запусков не нужно |
| П6 | Частичный сбой не откатывает созданные сессии; повтор с тем же ключом продолжает | как «Retry» диалога; откат на хосте — ещё одна ветка восстановления без выгоды |
| П7 | Сессия запускает только рецепты в режимах checklist, verified, autonomous | только в них работа ждёт принятого человеком плана (решение ведущего по B1) |
| П8 | Лимит 3 запуска на работу в скользящий час, постоянный; считаются ключи, в том числе упавших запусков | предел внимания человека к планам; упавший запуск иначе обходил бы лимит (I4) |
| П9 | `start_recipe` не объявляется шести запрещённым встроенным ролям; хост отказывает им всё равно | экономит 1065 байт в большинстве сессий; механизм — тот же, что профиль `short` (решение ведущего по вопросу 2) |
| П10 | Ветка доски, `launchBy: 'board'` и `origin: 'board'` — в плане доски, не здесь | у этого плана нет их потребителя (I9); раздел 3 спеки остаётся контрактом |
| П11 | Задачи 2.2 (запись `origin`) и 3.1 (функция запуска) — только старшая модель; 2.3 (правила допуска) — младшая | 2.2 — граница прав: по этому полю хост решает, кто порождает команды агентов, и ветки `create` легко пропустить; 3.1 — блокировка на ключ, продолжение после перезапуска, бюджет до первой сессии (конкурентность и восстановление, `PARLEY.md`); 2.3 — чистые функции с правилами, выписанными дословно (решение ведущего после второго прохода критика) |

## Global Constraints

**Рабочее дерево.** Ветка `feat/session-start-recipe` создаётся от `feat/parley-agents-4-schedules` в отдельном worktree. Основной checkout стоит на чужой ветке с незакоммиченной работой: брать базу от него и трогать его нельзя. Исполнитель работает только в своём worktree, не трогает другие checkout, запущенный Parley, `/Applications/Parley.app` и `~/.parley`. `git stash` запрещён.

**Где лежат план и спека.** `docs/plans/2026-12-07-session-start-recipe-plan.md` и `docs/specs/2026-12-07-session-start-recipe-design.md`. Пока шла работа, оба документа лежали в основном checkout вне git: исполнители читали их оттуда и ничего там не меняли. С 2026-12-08 вся работа трёх планов (агенты Parley, запуск рецепта сессией, диспетчер доски) лежит в одной ветке `feat/parley-agents-and-board-dispatcher` поверх `origin/master` (влит дважды: `7353e4677`, затем `e469f927a`).

**Кто что делает.** Задачи исполняют младшие модели (роль executor), по одной задаче на сессию, кроме задач с пометкой «только старшая модель». Исполнитель пишет код и тесты, гоняет проверки ниже; тесты и e2e запускает проверяющий (роль verifier) на ветке задачи. Вердикт по ветке выносит старшая модель.

**Язык.** Комментарии в коде и имена тестов — русские, как вокруг. Всё, что читает человек или агент (описания инструментов, тексты отказов, строки окна, системные строки ленты, задачи сессий, CHANGELOG, коммиты), — английское. Строки окна дополнительно получают русский перевод в каталоге `ru`. Слово `workflow` в новых текстах стоит только в описании `start_recipe`, в строке слоя (обе — дословно из спеки) и в списке синонимов поиска.

**Сторожа репозитория.**
1. Английский текст: `packages/core/src/english-text.test.ts`, `packages/host/src/english-text.test.ts`; в окне — `packages/desktop/src/locale-catalogs.test.ts`. Кириллица в строковых литералах продуктового кода запрещена, кроме первого аргумента прямого вызова `log.*(...)`.
2. Тексты, которые могут попасть в аргументы запуска Codex (описания инструментов, строки слоя, задачи сессий), не содержат слов `never`, `dangerous`, `yolo`, `full-auto`, `danger-full`, `hooks` в нижнем регистре.
3. Размер описаний и схем инструментов закреплён (`packages/core/src/mcp/tools-size.test.ts:23-24`, `:64-65`); стабильная часть слоя — `STABLE_POLICY_MAX_BYTES` (`packages/core/src/work/context-budget.ts:37`) и 14 строк (`GUIDANCE_MAX_LINES`, `guidance.ts:22`). Менять потолки можно только в задачах 4.1, 4.3, 4.4 и ровно на замер с комментарием, как в `tools-size.test.ts:6-22`.
4. Старые тесты закрепляют точные тексты, счётчики и списки (имена инструментов канала, `sessionMcpExtraToolNames`, ответ `list_roles`, переменные окружения сервера MCP в `mcp-config.ts:198`). Перед изменением найти их (`rg` по `*.test.ts*` во всех пакетах) и поправить с однострочной причиной в отчёте. Тест не удаляется и не ослабляется молча.
5. Новое необязательное поле сессии или комнаты при отсутствии остаётся отсутствующим: иначе ломаются `toEqual` на целых объектах.
6. Ожидания в тестах выводятся из кода функции, а не из слов плана. Вместо фиксированного сна ждать условие.
7. Тесты ролей и строк включают источник `parley` (есть на `be35db986`, `packages/core/src/work/types.ts:15`).

**Проверки (из корня worktree, результат коротко в отчёт).**
- по изменённым пакетам в порядке зависимостей: `pnpm --filter @parley/protocol exec tsc -p tsconfig.json --noEmit && pnpm --filter @parley/protocol build`; то же для `@parley/core`;
- `pnpm --filter @parley/host exec tsc -p tsconfig.json --noEmit`, если менялись core или host;
- окно, если менялись core или desktop: из `packages/desktop` — `pnpm exec tsc -p tsconfig.node.json --noEmit && pnpm exec tsc -p tsconfig.web.json --noEmit`;
- `pnpm exec eslint <изменённые файлы>`;
- кириллица: `rg -n "[А-Яа-яЁё]" <продуктовые файлы> | rg -v "^\S*\d+:\s*(//|\*|/\*)"` — каждое совпадение разрешено сторожем 1;
- типы тестов: временный tsconfig рядом с tsconfig пакета (`extends`, `include` — затронутые тесты, `exclude: []`, `noEmit: true`, `composite: false`), прогнать tsc, файл удалить.

Сборка всех пакетов обязана проходить после каждого коммита.

**Коммиты.** Один коммит на задачу, тема — точно как в последнем шаге задачи, тело 2–4 строки по-английски, в конце строка `Co-Authored-By` той модели, что писала коммит. В индекс — только файлы задачи. Без push.

**Расхождения с кодом.** Если имя, сигнатура или поведение в плане не совпали с исходником, исполнитель делает наименьшую правку под реальный код и пишет расхождение в отчёт. Если посылка задачи неверна, он останавливается и сообщает.

**Приёмка ветки.** Описание PR несёт карточку влияния (Goal, Behaviour, Numbers, Screens, For the human, Risk, Cost, Verdict; `docs/specs/2026-10-28-impact-in-parley-design.md` §4.5). В Numbers — прирост байт из задач 4.1, 4.3, 4.4 и экономия от скрытия (4.2); неизмеренное — «not measured» с причиной. Ручная проверка из задачи 6.1 — с её записанным итогом или со словами «not run: the human did not consent».

## Review Focus

1. **Происхождение** (2.1, 2.2): каждый вызов `SessionsService.create` из таблицы спеки 5.1 пишет свой `origin` на всех трёх ветках `create` (запись с задачей, пустая задача, `workId === null`); `addSession` не теряет поле; путь человека — без поля; маршруты агента не принимают `origin` во входе; разбор карты отказывает не-строке и сохраняет незнакомую строку.
2. **Допуск** (2.3): порядок отказов и тексты — дословно спека 5.1; роль `parley:` допущена; шесть встроенных ролей — отказ даже без `origin`.
3. **Режим** (2.3, 3.1): `free` и `discussion` — отказ `mode` для сессии; ни одна фраза ответа не обещает приёмку там, где её нет.
4. **Повтор** (3.1): два одновременных одинаковых вызова — одна комната; повтор после «падения» между сессиями и комнатой не создаёт новых сессий; сессии в любой комнате не переиспользуются; комната в архиве освобождает ключ.
5. **Бюджет до первой сессии** (3.1): отказ по бюджету работы, комнаты вызывающего или писем не оставляет ни одной сессии; машинный предел — очередь, а не отказ; упавший запуск занимает место в лимите.
6. **Одна комната с рецептом** (1.2): `createHumanRoom` после выноса ведёт себя как раньше (те же письма, та же отметка `recipeLeadNotified`).
7. **Строки** (1.1, 1.3): эталон паритета записан с поведения диалога до правки; фильтры модели, усилия и Grok одинаковы в окне и на хосте.
8. **Размер** (4.1–4.4): потолки подняты ровно на замер; скрытие не меняет отказ хоста.

## Порядок исполнения

- Этап 1 (общие куски) → этап 2 (поля, происхождение, правила) → этап 3 (функция и маршрут) → этап 4 (инструменты и слой) → этап 5 (окно) → этап 6 (e2e, ручная проверка, CHANGELOG).
- 1.1 и 2.1 независимы и могут идти параллельно; 1.2 после 2.1 (поле `start` комнаты); 1.3 после 1.1.
- 2.2 после 2.1; 2.3 после 2.2; 2.4 после 2.3 (признак `startable` берёт `RECIPE_STARTABLE_MODES` из 2.3).
- 3.1 после 1.2, 2.3 и 2.4. 3.2 после 3.1.
- 4.1 после 3.2; 4.2 после 4.1; 4.3 после 2.4; 4.4 независима. Потолки в `tools-size.test.ts` правят 4.1 и 4.3 — вторая из них сверяет числа с первой.
- 5.1 после 2.1. 6.1 последней.

---

## Этап 1. Общие куски окна и хоста

### Task 1.1. Рецепт → строки запуска с фильтрами строки (core)

**Files:**
- Create: `packages/core/src/recipes/launch-rows.ts`, `packages/core/src/recipes/launch-rows.test.ts`
- Modify: `packages/core/src/index.ts` (экспорт)

**Interfaces — Produces:**
```ts
export interface LaunchProviderInfo {
  id: string; available: boolean; family?: string;
  models?: ReadonlyArray<{ id: string; efforts?: ReadonlyArray<{ id: string }> | null }> | null;
  effort?: boolean;
}
export interface RecipeLaunchRow {
  role: string | null;              // null — роль отсутствует (status role-missing)
  roleMissing: string | null;
  provider: string | null;          // null — «по умолчанию» (решает вызывающий)
  providerTouched: boolean;
  model: string | null; modelTouched: boolean;
  effort: string | null; effortTouched: boolean;
  worktree: boolean;
  lead: boolean;
  status: ExpandedRecipeAgent['status'] | 'read-only-on-grok';
}
export function recipeLaunchRows(
  entry: { agents: readonly RecipeAgentView[] },
  options: { providers: readonly LaunchProviderInfo[] | null; fallbackProvider: string | null },
): RecipeLaunchRow[];
/** Отбор id модели и усилия для строки — общий с окном (`chosenModel`/`chosenEffort`, `agent-rows.ts:63-76`). */
export function launchModel(model: string | null, info: LaunchProviderInfo | undefined): string | null;
export function launchEffort(model: string | null, effort: string | null, info: LaunchProviderInfo | undefined): string | null;
```
**Consumes:** `RecipeAgentView`, `ExpandedRecipeAgent` (`packages/core/src/recipes/types.ts:26-38`); правило уровней — как `effortsFor` (`packages/core/src/providers.ts:1236`), но по строке провайдера, а не по `ProviderEntry` (вынести общую часть или повторить правило с тестом, сверяющим оба на одних данных).

Правила — ровно `applyRecipe` (`packages/desktop/src/renderer/components/dialogs/NewSessionOrRoomDialog.tsx:324-349`) и фильтры `startAgents` (`packages/desktop/src/renderer/components/dialogs/launch-agents.ts:72-105`):
- `provider = choice.provider ?? (resolved?.provider доступен ? resolved.provider : fallbackProvider)`; `providerTouched = choice.provider !== undefined`; `providers: null` — доступность неизвестна, разрешённый провайдер берётся (как `available` в диалоге при `providers === null`);
- `model`/`effort` — `choice.model ?? null`, `modelTouched = choice.model !== undefined` (так же для effort);
- `launchModel`: семейство qwen без списка — как есть; иначе модель из списка провайдера или `null` (как `chosenModel`); `launchEffort`: уровень есть среди уровней модели — как есть, иначе `null` (как `chosenEffort`);
- `role-missing` → `role: null`, `roleMissing: choice.role`;
- роль только для чтения (`resolved.readOnly`) на провайдере `grok` → `status: 'read-only-on-grok'` (`launch-agents.ts:77-79`);
- `lead` — из `choice.lead`; ни одной ведущей строки — ведущая первая (`:344`).

- [ ] Тест: `builtin:plan-build` с доступным `claude` даёт четыре строки, ведущая — `builtin:planner`, worktree только у executor.
- [ ] Тест: строка без своего провайдера при недоступном разрешённом провайдере получает `fallbackProvider` (и `null`, когда он `null`).
- [ ] Тест: явные провайдер, модель и усилие рецепта помечены `Touched: true`, незаданные — `false` и `null`.
- [ ] Тест: `launchModel('opus', codex-строка)` — `null`; qwen без списка — модель как есть; `launchEffort` с уровнем вне списка модели — `null`.
- [ ] Тест: строка с ролью `parley:<имя>` и провайдером рецепта даёт эту роль и провайдера.
- [ ] Тест: роль только для чтения на `grok` — `read-only-on-grok`.
- [ ] Тест: строка со статусом `role-missing` даёт `role: null` и `roleMissing`.
- [ ] Тест: рецепт без ведущей строки делает ведущей первую.
- [ ] Проверки Global Constraints.
- [ ] Commit: `feat(core): derive launch rows from a recipe in one place`

### Task 1.2. Комната с рецептом одной функцией (core, host)

**Files:**
- Create: `packages/core/src/work/recipe-room.ts`, `packages/core/src/work/recipe-room.test.ts`
- Modify: `packages/core/src/work/rooms.ts` (добавить `addRoomStartMessage` рядом с `addRoomOriginMessage`, `:279-289`), `packages/core/src/index.ts`, `packages/host/src/rooms/rooms-service.ts` (`createHumanRoom`, `:99-144`)

**Interfaces — Produces:**
```ts
export interface RecipeRoomInit {
  title: string; creator: string; ownerId: string | null;
  members: string[]; lead: string;
  mode?: RoomMode; recipe?: RecipeSnapshot | null;
  start?: { by: string; key: string };
}
/** addRoom + recipeLeadNotified для ещё не запущенного ведущего + leaveOtherRooms для каждого участника. */
export function addRecipeRoom(map: WorkMap, letters: LetterTx, init: RecipeRoomInit, at?: string): Room;
export function addRoomStartMessage(map: WorkMap, letters: LetterTx, roomId: string,
  start: { by: string; recipeName: string }, at?: string): Message;
```
**Consumes:** `addRoom` (`rooms.ts:62`), `leaveOtherRooms` (`rooms.ts:140`), `addSystemMessage` (`rooms.ts:165`), `sessionMention`, поле `Room.start` (2.1).

Правила:
- `addRecipeRoom` переносит из `createHumanRoom` ровно три шага: `addRoom` (со снимком и режимом), отметку `recipeLeadNotified = lead`, если ведущий в карте `pending` (`rooms-service.ts:129-131`), и `leaveOtherRooms` для каждого участника (`:132`). Проверки участников (`assertDeliverable`, ведущий среди участников, `origin`-пара диалога) остаются в `createHumanRoom`.
- `start` пишется в комнату, только если передан (сторож 5).
- `addRoomStartMessage`: текст `Started by ${sessionMention(by)} from recipe ${recipeName}`, через `addSystemMessage`. (Вариант доски добавляет план доски.)
- `createHumanRoom` зовёт `addRecipeRoom`; остальное (`origin`-пара, `quiet`, приглашения) — как было.

- [ ] Тест: `addRecipeRoom` с ещё не запущенным ведущим ставит `recipeLeadNotified`, с запущенным — нет.
- [ ] Тест: участник другой комнаты после `addRecipeRoom` из неё вышел.
- [ ] Тест: без `start` в комнате нет ключа `start`; с `start` — ровно переданный объект.
- [ ] Тест: `addRoomStartMessage` пишет системную строку с упоминанием сессии и именем рецепта.
- [ ] Существующие тесты `packages/host/src/methods/rooms.test.ts`, `packages/core/src/work/recipe-lead.test.ts`, `packages/host/src/wake/recipe-lead.test.ts` проходят без правок ожиданий.
- [ ] Проверки Global Constraints.
- [ ] Commit: `refactor(core): create recipe rooms through one function`

### Task 1.3. Диалог берёт строки рецепта из core (desktop)

**Files:**
- Modify: `packages/desktop/src/renderer/components/dialogs/NewSessionOrRoomDialog.tsx` (`applyRecipe`, `:324-349`), `packages/desktop/src/renderer/components/dialogs/agent-rows.ts` (`chosenModel`, `chosenEffort`, `:63-76`), `packages/desktop/src/renderer/components/dialogs/NewSessionOrRoomDialog.test.tsx`

**Interfaces — Consumes:** `recipeLaunchRows`, `launchModel`, `launchEffort` (1.1).

Порядок внутри задачи:
1. **Сначала эталон, на неизменённом коде.** В `NewSessionOrRoomDialog.test.tsx` — тест: для каждого встроенного рецепта (`builtin:plan-build`, `builtin:review`, `builtin:debug`) и одного рецепта проекта с явными провайдером, моделью и усилием, при заданном снимке провайдеров (claude доступен; codex недоступен), выбор рецепта в диалоге даёт строки, записанные в тесте литералами (роль, провайдер, пометки тронутости, модель, усилие, worktree, ведущий). Литералы снимаются с текущего поведения диалога, тест зелёный до правки.
2. Правка: `applyRecipe` строит `AgentRow` из `recipeLaunchRows(entry, { providers, fallbackProvider: null })`: `key: index + 1`, остальные поля один к одному; `setLeadKey` — номер строки с `lead: true`. `chosenModel`/`chosenEffort` берут отбор id из `launchModel`/`launchEffort`; подписи уровней (`effortChoices`, локализация) остаются в окне.
3. Эталон из шага 1 остаётся зелёным без правки литералов.

- [ ] Эталонный тест записан и зелёный до правки (в отчёте — коммит или вывод прогона до правки).
- [ ] Эталонный тест зелёный после правки без изменения литералов.
- [ ] Существующие тесты выбора модели и усилия в диалоге проходят.
- [ ] Проверки Global Constraints (окно).
- [ ] Commit: `refactor(desktop): apply recipes through the shared launch rows`

---

## Этап 2. Поля карты, происхождение и правила допуска

### Task 2.1. Поля `origin` и `recipeStart` сессии, `start` комнаты (core)

**Files:**
- Modify: `packages/core/src/work/types.ts` (`WorkSession`, `:248-…`; `Room`, `:647-693`), `packages/core/src/work/map.ts` (`NewSession`, `:108`; `addSession` — строит сессию по белому списку полей, `:134-177`; `migrateSession`, на `be35db986` `:805-840`; `migrateRoom`, `:735-760`), `packages/core/src/work/launch.ts` (`createPendingSession`, `:1012` — передаёт поля в `addSession`), `packages/core/src/work/map.test.ts`, `packages/core/src/work/launch.test.ts`

**Interfaces — Produces:**
```ts
// WorkSession
origin?: string;                                     // 'agent' | 'swarm' | 'engine' | 'assistant' | значения новых путей
recipeStart?: { key: string; row: number; at: string };
// Room
start?: { by: string; key: string };
```
Правила:
- `origin`: нет поля — допустимо; строка — сохраняется как есть, в том числе незнакомая; не строка — `throw new Error('invalid session origin')` (как роль, `map.ts:820-822` на `be35db986`).
- `recipeStart`: непустой `key`, целый `row >= 0`, `at` — ISO-время; иначе `throw new Error('invalid session recipe start')`.
- `start`: непустые строки `by` и `key`; иначе `throw new Error('invalid room start')`.
- Отсутствие — допустимо, поле не дописывается (сторож 5). `removeSession` (`map.ts:198-206`) `start.by` не трогает.
- `NewSession` получает необязательные `origin` и `recipeStart`; `addSession` копирует их в сессию, только если они есть; `createPendingSession` передаёт их дальше.

- [ ] Тест: карта без новых полей читается и пишется без них.
- [ ] Тест: `origin: 'board'` (незнакомое этой сборке) сохраняется после чтения и записи.
- [ ] Тест: `origin: 1`, битое `recipeStart`, битое `start` — отказ читать карту с названными текстами.
- [ ] Тест: удаление сессии, указанной в `start.by`, оставляет `start.by` прежним.
- [ ] Тест: `createPendingSession` с `origin` и `recipeStart` пишет оба поля в карту; без них ключей нет.
- [ ] Проверки Global Constraints (core, host, окно — тип карты общий).
- [ ] Commit: `feat(core): record session origin and recipe starts in the map`

### Task 2.2. `SessionsService.create` пишет `origin` (host) — только старшая модель

Причина: граница прав — по этому полю хост решает, кто может порождать команды агентов (П11).

**Files:**
- Modify: `packages/host/src/sessions/sessions-service.ts` (`CreateSessionInput`, `:183-221`; ветки `create`: `workId === null` и пустая задача — `createNewSession` и `applyChoice`, `:2084-2099` на `be35db986`, `applyChoice` — `:1955`; запись с задачей — `createPendingSession`, `:2108-2120`), `packages/host/src/host.ts` (обвязка ассистента, `:1172-1183` на `be35db986`), `packages/host/src/sessions/sessions-service.test.ts`

**Interfaces — Produces:** `CreateSessionInput.origin?: string`; `CreateSessionInput.recipeStart?: { key: string; row: number; at: string }`; запись обоих в сессию.

Правила (спека 5.1, таблица):
- `origin = input.origin ?? (input.swarm !== undefined ? 'swarm' : input.requestedBy === ENGINE ? 'engine' : input.requestedBy !== undefined ? 'agent' : undefined)`; `undefined` — поля нет.
- Поле пишется на всех трёх ветках `create`: в записи `createPendingSession` и, для пустой задачи и `workId === null`, в той же записи карты, что `applyChoice` (одна запись, без окна, когда сессия уже в карте, но ещё без `origin` и с процессом). Пустую задачу даёт ассистент (`assistant/run-plan.ts:243`).
- Обвязка ассистента (`host.ts:1172`) передаёт `origin: 'assistant'`.
- `recipeStart` из входа переносится в сессию как есть.
- Маршруты `/agent/sessions` (`session-endpoint.ts:40-41` уже отвергает неизвестный ключ) и `/agent/swarms` (`swarm-endpoint.ts:52-55`) `origin` и `recipeStart` во входе не принимают; их списки ключей не меняются.
- Метод окна `sessions.create` (`methods/sessions.ts:74`) не передаёт `origin`: схема метода в протоколе поля не получает.

- [ ] Тест: `create` с `requestedBy: 's-1'` пишет `origin: 'agent'`; с `swarm` — `'swarm'` (и для `swarms.create` человека); с `requestedBy: ENGINE` — `'engine'`; без `requestedBy` — поля нет.
- [ ] Тест (обвязка): сессия, созданная через `createSession` ассистента, несёт `origin: 'assistant'`.
- [ ] Тест: ассистент, пустая задача — сессия несёт `origin: 'assistant'` (ветка `createNewSession` + `applyChoice`).
- [ ] Тест: `create` без задачи и с `workId: null` и `origin` во входе обвязки — поле записано; без `origin` — поля нет.
- [ ] Тест: `create` с `recipeStart` пишет его в сессию; без него ключа нет.
- [ ] Тест: `/agent/sessions` с полем `origin` в теле — отказ «Unknown session argument.», `create` не вызван.
- [ ] Проверки Global Constraints.
- [ ] Commit: `feat(host): write where each session came from when it is created`

### Task 2.3. Правила допуска запуска рецепта (core)

Чистые функции, правила выписаны ниже дословно; исполнитель — младшая модель (П11).

**Files:**
- Create: `packages/core/src/recipes/start-rules.ts`, `packages/core/src/recipes/start-rules.test.ts`
- Modify: `packages/core/src/index.ts`

**Interfaces — Produces:**
```ts
export const RECIPE_STARTS_PER_HOUR = 3;
export const RECIPE_STARTABLE_MODES: readonly RoomMode[] = ['checklist', 'verified', 'autonomous'];
export const RECIPE_REFUSED_BUILTIN_ROLES: readonly string[] = ['executor', 'verifier', 'researcher', 'reviewer', 'critic', 'debugger'];
export type RecipeStartRefusal = { code: 'caller-unavailable' | 'workspace-archived' | 'recipe-session' | 'origin' | 'swarm' | 'recipe-room' | 'role' | 'mode' | 'recipe-limit'; message: string };
export function recipeStartKey(callerId: string, recipeId: string, goal: string): string;   // 's:' + 32 hex sha256
export function checkRecipeCaller(map: WorkMap, callerId: string): RecipeStartRefusal | null;
export function roleMayStartRecipe(role: SessionRole | null | undefined): boolean;
/** Для скрытия в 4.2: хост этой сессии всегда откажет (роль или происхождение). */
export function recipeToolHidden(session: Pick<WorkSession, 'role' | 'origin' | 'createdBy' | 'recipeStart'>): boolean;
export function checkRecipeMode(recipe: { id: string; mode: RoomMode }): RecipeStartRefusal | null;
export function checkRecipeStartRate(map: WorkMap, inFlight: ReadonlySet<string>, now: number): RecipeStartRefusal | null;
export function roomByStartKey(map: WorkMap, key: string): Room | null;                 // не в архиве
export function sessionsByStartKey(map: WorkMap, key: string): Map<number, string>;    // row → id живой сессии вне комнат
```
**Consumes:** `swarmOfSession` (`packages/core/src/work/swarms.ts:141`), `isRoomArchived` (`rooms.ts:125`), `RESOURCE_WINDOW_MS` (`resource-policy.ts:21`), поля 2.1.

Правила (тексты — дословно спека 5.1–5.3):
- `checkRecipeCaller`, порядок: `caller-unavailable` (нет или `closed`); `workspace-archived`; `recipe-session` (есть `recipeStart`); `origin` (есть `origin`, текст по значению: `agent` → «another session», `swarm` → «a swarm», `engine` → «the autonomous engine», `assistant` → «the assistant», `board` → «the board», незнакомое → «<значение>»); `origin` (есть непустой `createdBy`); `swarm` (`swarmOfSession`); `recipe-room` (участник комнаты с `recipe !== null`); `role` (`!roleMayStartRecipe`).
- `roleMayStartRecipe`: `null`/нет — да; источник `parley`, `claude`, `codex` — да; `builtin` — да, кроме имён из `RECIPE_REFUSED_BUILTIN_ROLES`.
- `checkRecipeMode`: режим вне `RECIPE_STARTABLE_MODES` — `mode`.
- `checkRecipeStartRate`: счёт = число комнат со `start` и `createdAt` за `RESOURCE_WINDOW_MS` (каждая отдельно, без схлопывания по ключу) + число разных ключей сессий с `recipeStart.at` за то же окно, у которых нет комнаты с этим ключом + число ключей `inFlight`, которых нет среди двух первых; `>= 3` — `recipe-limit`.
- `recipeToolHidden`: `!roleMayStartRecipe(role)` или есть `origin`, непустой `createdBy` или `recipeStart`.
- `sessionsByStartKey`: только сессии не `closed` и не состоящие ни в одной комнате (`members`).
- `recipeStartKey`: `goal.trim()`, разделитель `\n`, `createHash('sha256')`.

- [ ] Тест: сессия человека без роли и без `origin`/`createdBy` — допуск; с ролью `parley:helper` — допуск; `builtin:planner` — допуск.
- [ ] Тест: каждая из шести запрещённых встроенных ролей у сессии человека — `role`.
- [ ] Тест: `origin: 'agent'` с ролью `builtin:feature-lead` — `origin` (ведущая роль не спасает).
- [ ] Тест: `origin: 'assistant'`, `'engine'`, `'swarm'`, `'board'` — `origin` со своими текстами.
- [ ] Тест: старая сессия без `origin`, но с `createdBy` — `origin` с id создателя.
- [ ] Тест: `recipeStart` есть — `recipe-session`; участник комнаты с рецептом, созданной человеком, — `recipe-room`; королева роя без `origin` — `swarm`.
- [ ] Тест: `checkRecipeMode` — `free` и `discussion` дают `mode`, `checklist`/`verified`/`autonomous` — `null`.
- [ ] Тест: две комнаты со `start` за 59 минут и одна упавшая попытка (сессии с `recipeStart` без комнаты) — `recipe-limit`; комната старше часа не считается; две сессии одного ключа считаются одним запуском.
- [ ] Тест: три цикла «запуск и архив» одной цели за час (три комнаты со `start` с одним ключом, две в архиве) — четвёртый `recipe-limit`.
- [ ] Тест: `recipeToolHidden` — ложно для сессии человека без роли и с `builtin:planner`; истинно для `builtin:executor`, для `origin: 'agent'`, для старой сессии с `createdBy` и для сессии с `recipeStart`.
- [ ] Тест: `roomByStartKey` не находит комнату в архиве; `sessionsByStartKey` пропускает закрытые сессии и сессии, состоящие в комнате (в том числе архивной).
- [ ] Тест: `recipeStartKey` не зависит от пробелов по краям цели и различается для разных вызывающих.
- [ ] Проверки Global Constraints.
- [ ] Commit: `feat(core): add the rules for who may start a recipe`

### Task 2.4. Поиск рецептов для агента (core)

**Files:**
- Create: `packages/core/src/recipes/agent-view.ts`, `packages/core/src/recipes/agent-view.test.ts`
- Modify: `packages/core/src/index.ts`

**Interfaces — Produces:**
```ts
export const RECIPE_SEARCH_ALIASES: readonly string[] = ['workflow', 'pipeline', 'recipe', 'recipes', 'parley workflow'];
export interface AgentRecipeRow { id: string; name: string; description: string; mode: RecipeDefinition['mode'];
  agents: Array<{ role: string; lead: boolean; worktree: boolean; status: ExpandedRecipeAgent['status'] }>;
  ready: boolean; startable: boolean }
export function agentRecipeView(catalog: RecipeCatalog, query: string):
  { recipes: AgentRecipeRow[]; invalid: Array<{ id: string; file: string; reason: string }>; partial: boolean; hint?: string };
```
**Consumes:** `RECIPE_STARTABLE_MODES` (2.3).

Правила (спека 4.2): пустой запрос или синоним (без регистра, после `trim`) — все; иначе каждое слово запроса — подстрока id, имени или описания без регистра. Имя и описание — английские (снимок встроенных берётся `builtinText(..., 'en')`). Плейбук не входит. `reason` — `entry.diagnostic.code` битой записи. `ready` — все строки `ready`; `startable` — `ready` и режим из `RECIPE_STARTABLE_MODES`. Пустой итог при непустом запросе — `hint: 'No recipe matches; list_roles {recipes: ""} lists all.'`.

- [ ] Тест: `""`, `"Workflow"`, `"PIPELINE"`, `"parley workflow"` дают все три встроенных рецепта.
- [ ] Тест: `builtin:review` — `startable: false`, `builtin:plan-build` и `builtin:debug` — `true`.
- [ ] Тест: `"review"` даёт `builtin:review` и не даёт `builtin:debug`.
- [ ] Тест: битый файл проекта попадает в `invalid` с `reason` = код диагностики.
- [ ] Тест: в ответе нет поля `playbook`; `"no-such-thing"` — пустой список и `hint`.
- [ ] Проверки Global Constraints.
- [ ] Commit: `feat(core): add an agent view of the recipe catalog with search aliases`

---

## Этап 3. Функция хоста и маршрут

### Task 3.1. Функция запуска рецепта (host) — только старшая модель

Причина: блокировка на ключ, продолжение после перезапуска хоста и бюджет до первой сессии — конкурентность и восстановление (П11).

**Files:**
- Create: `packages/host/src/recipes/start-recipe.ts`, `packages/host/src/recipes/start-recipe.test.ts`

**Interfaces — Produces:** `createRecipeStarter`, `RecipeStarter`, `RecipeStarterDeps`, `RecipeStarterKind`, `StartRecipeInput`, `StartRecipeResult` — как в спеке, раздел 3, для вида `session`. Вид `board`, поля `key` и `brief` в типах объявлены; вызов с `kind: 'board'` в этой ветке отвечает `bad_request: board starts are not available in this build.` (ветку строит план доски). Ошибки — `HostError` с `data.code` из таблицы спеки.

**Consumes:** `listRecipeCatalog` (`packages/core/src/recipes/catalog.ts:69`), `snapshotRecipe` (`catalog.ts:30`), `recipeLaunchRows` (1.1), правила 2.3, `addRecipeRoom`, `addRoomStartMessage` (1.2), `CreateSessionInput.recipeStart` (2.2), `teamStartFits`, `resourceStatus`, `recentCreations`, `roomOfSession`, `limitsFromConfig`, `ResourceDeniedError`, `deniedForAgent` (`packages/core/src/work/resource-policy.ts`), `assertRate`, `assertMessageBudget` (как `createRoom`, `packages/core/src/mcp/tools.ts:1687-1690`), `isGitRepo` (`packages/core/src/work/worktree.ts:73`), `roleFromId` (`packages/core/src/work/agents.ts:34`, на `be35db986` `:37`), `loadConfig`, `updateMap`, `readMap`.

Порядок (спека 5–6):
1. Разбор входа: `goal` 1..4096, `title` до 120. Ошибка — `bad_request`.
2. Ключ — `recipeStartKey(callerId, recipeId, goal)`.
3. Блокировка на ключ в памяти процесса (`Map<string, Promise<StartRecipeResult>>`): идёт такой же — ждать до 300 с и отдать его результат; не дождался — `starting`. Запись снимается в `finally`.
4. Свежая карта: `roomByStartKey` → ответ `existing: true` без записи. `checkRecipeCaller`; `checkRecipeStartRate(map, ключи в полёте без текущего, now)`.
5. Каталог: роли — `deps.roleCatalog(cwd)` (cwd — worktree вызывающего или проект, как `list_roles`, `tools.ts:2005-2008`); рецепт `valid` с этим id → иначе `recipe-missing`; `checkRecipeMode`; строка со статусом не `ready` → `recipe-not-ready`.
6. Строки: `recipeLaunchRows(entry, {providers, fallbackProvider})`, `providers` — из `deps.providers()`, `fallbackProvider` — `input.provider` ?? провайдер вызывающей сессии. Строка `read-only-on-grok` → `recipe-not-ready`; без доступного провайдера → `provider`.
7. Бюджет до первой сессии (спека 5.4): `N` = строки без сессии из `sessionsByStartKey`; `teamStartFits(resourceStatus(map, limits, now), N)` и `N > limits.roomConcurrent` → `concurrent` (`room`); `recentCreations(map, 'session', now) + N <= workNewSessions`; комната вызывающего (`roomOfSession`) — `recentCreations(..., room) + N <= roomNewSessions`; одно письмо — `assertRate` и `assertMessageBudget` в записи карты, которая бросает служебное исключение и ничего не пишет (образец `NothingToDeliver`, `packages/host/src/rooms/rooms-service.ts:146-165`). Отказ — `HostError` с кодом `ResourceDeniedCode` и текстом `deniedForAgent`.
8. Сессии по строкам по очереди: строка с сессией из `sessionsByStartKey` пропускается; иначе `deps.createSession({ projectPath, workId, provider, label: '', task: <текст спеки 5.5>, parent: null, requestedBy: callerId, recipeStart: {key, row, at: now ISO}, role: roleFromId(row.role), worktree: row.worktree && git, lean: config.leanAgents, model/effort — только тронутые после launchModel/launchEffort })`. `queued`/`held` собираются в результат (поля только непустые). Сбой строки k → `partial` с `data.sessionIds` и `data.failed: {row, role, message}`.
9. Одна запись карты: повторная проверка `roomByStartKey` (мог закончить другой процесс — ответ `existing`); `addRecipeRoom` с `creator` и `ownerId` = вызывающий, `mode` рецепта, снимок `snapshotRecipe`, `start: {by: callerId, key}`; `addRoomStartMessage`; письмо ведущему от вызывающего с `goal`, `kind: 'note'`, с `assertRate`/`assertMessageBudget`. Приглашений нет.
10. Ответ — `StartRecipeResult`.

- [ ] Тест: `builtin:plan-build` от сессии человека без роли создаёт 4 сессии с `recipeStart`, `origin: 'agent'` и `createdBy` вызывающего, комнату verified с владельцем-вызывающим, системную строку первой, письмо с целью ведущему, без писем-приглашений.
- [ ] Тест: `builtin:review` — `mode`, ни одной сессии.
- [ ] Тест: рецепт проекта в режиме `discussion` — `mode`; в режиме `checklist` — запускается.
- [ ] Тест: два одновременных вызова с одинаковыми вызывающим, рецептом и целью — одна комната, 4 сессии, второй ответ с тем же `roomId`.
- [ ] Тест: повтор после того, как сессии созданы, а комната нет (сессии с `recipeStart` уже в карте) — новых сессий нет, комната создана из них.
- [ ] Тест: сбой создания третьей строки — `partial` с двумя id; повтор с тем же ключом создаёт третью и четвёртую и комнату.
- [ ] Тест: комната с ключом в архиве — новый вызов создаёт новую комнату из новых сессий; старые сессии (участники архивной комнаты) не переиспользуются.
- [ ] Тест: нехватка бюджета работы, порога `roomNewSessions` комнаты вызывающего или бюджета писем — отказ соответствующим кодом, ни одной сессии в карте.
- [ ] Тест: машина в пределе — сессии создаются, ответ несёт `queued` по каждой; машина свободна — в ответе нет `queued` и `held`.
- [ ] Тест: исполнитель, созданный человеком, — `role`; сессия с `origin: 'agent'` — `origin`; карта не изменилась.
- [ ] Тест: четвёртый запуск за час — `recipe-limit`; упавший (`partial`) запуск в этом счёте занимает место.
- [ ] Тест: строка с моделью вне списка провайдера уходит без модели, а не падает `bad_request`.
- [ ] Тест: несуществующий рецепт — `recipe-missing`; рецепт с отсутствующей ролью — `recipe-not-ready`.
- [ ] Тест: `kind: 'board'` — `bad_request`.
- [ ] Проверки Global Constraints.
- [ ] Commit: `feat(host): start a recipe room from the host`

### Task 3.2. Маршрут `/agent/recipes` и подключение (host)

**Files:**
- Create: `packages/host/src/agent/recipe-endpoint.ts`, `packages/host/src/agent/recipe-endpoint.test.ts`
- Modify: `packages/host/src/host.ts` (рядом с `createSwarmEndpoint`, `:647-651`; таблица маршрутов, `:789`)

**Interfaces — Produces:** `AGENT_RECIPES_PATH = '/agent/recipes'`; `createRecipeEndpoint({ authenticate, starter })`.
**Consumes:** `RecipeStarter` (3.1); образец — `packages/host/src/agent/swarm-endpoint.ts:16-103`.

Правила:
- Стартер собирается в `host.ts` после кэша ролей и строк провайдеров: `createRecipeStarter({ createSession: (input) => sessionsService.create(input), roleCatalog: (cwd) => roleCatalog(cwd, { codex: true }), providers: listProviderRows, now: Date.now })` — `roleCatalog` из `createCachedCatalog()` (`host.ts:675`), `listProviderRows` (`host.ts:664-668`, поздняя привязка: до готовности хоста — ошибка «the host is still starting», её маршрут отдаёт как `bad_request`).
- Допустимые ключи тела — `recipe`, `goal`, `title`, `provider`; лишний — `bad_request: Unknown start_recipe argument.`. Вызывающий, работа и проект — из токена; `starter = { kind: 'session', sessionId: ref.sessionId }`.
- Ответ `result` — `StartRecipeResult` целиком.

- [ ] Тест: без токена — 401; тело больше `AGENT_LIMITS.requestBytes` — 413.
- [ ] Тест: тело с `key`, `brief` или `origin` — `bad_request`, стартер не вызван.
- [ ] Тест: успешный ответ отдаёт результат стартера как есть; `HostError` с `data.code: 'mode'` — `{ok: false, error: {code: 'mode', ...}}`.
- [ ] Тест (`packages/host/src/agent/tools-wiring.test.ts` или рядом): маршрут `/agent/recipes` подключён в хосте.
- [ ] Проверки Global Constraints.
- [ ] Commit: `feat(host): accept recipe starts on the agent channel`

---

## Этап 4. Инструменты и слой сессии

### Task 4.1. Инструмент `start_recipe` (core)

**Files:**
- Create: `packages/core/src/mcp/recipe-tools.ts`, `packages/core/src/mcp/recipe-tools.test.ts`
- Modify: `packages/core/src/mcp/tools.ts` (`agentChannelTools`, `:864-866`; диспетчер `createParleyServer`, `:2454-2470`), `packages/core/src/mcp/tools-size.test.ts`

**Interfaces — Produces:** `START_RECIPE_TOOL` (описание и схема — дословно спека 4.1), `RECIPE_START_UNAVAILABLE`, `startRecipe(agent, args, signal)`.
**Consumes:** маршрут 3.2; образец — `swarmCall` (`packages/core/src/mcp/swarm-tools.ts:54-89`).

Правила: успех — JSON результата и блоки текста спеки 4.1 в том же порядке; отказ хоста — `${code}: ${message}`; 401 и 404 — фразы `swarmCall` с `start_recipe`; сбой сети, предел времени, HTTP не 200, нечитаемый ответ — один текст спеки 4.1 (I7); без канала — `Starting recipes requires an identified Parley session with a host connection. Restart this session from an updated Parley app.` Предел времени — 300 с.

Потолки: новый `describe` в `tools-size.test.ts` для `START_RECIPE_TOOL` с `RECIPE_DESCRIPTIONS_MAX_BYTES = 544` и `RECIPE_SCHEMAS_MAX_BYTES = 1064` (если итоговый текст отличается от спеки — ровно замер, с комментарием), по образцу `:58-76`.

- [ ] Тест: `start_recipe` есть в `sessionMcpExtraToolNames()` и в списке сервера с каналом агента; без `sessionId` — нет.
- [ ] Тест: ответ хоста с `existing: true` и непустым `queued` даёт JSON и три фразы в порядке спеки; без `queued` и `held` — JSON и одна фраза.
- [ ] Тест: `{ok: false, error: {code: 'mode', message: 'x'}}` — `isError` и текст `mode: x`.
- [ ] Тест: сбой сети — текст «Call start_recipe again with the same recipe and goal…» и «Do not put these sessions in a room yourself.».
- [ ] Тест: описание содержит `"Parley workflow"`, `not your CLI's Workflow tool`, `list_roles {recipes: ""}` и не содержит слов из сторожа 2.
- [ ] Тест размера: новые потолки.
- [ ] Поправить тесты, закрепляющие список инструментов канала (сторож 4).
- [ ] Проверки Global Constraints.
- [ ] Commit: `feat(core): add the start_recipe tool`

### Task 4.2. Не объявлять `start_recipe` запрещённым ролям (core)

**Files:**
- Modify: `packages/core/src/work/mcp-config.ts` (`McpConfigParams`, `:70-71`; окружение сервера, `:141`, `:198`, `:228`), `packages/core/src/mcp/context.ts` (`:43`, `:181`), `packages/core/src/mcp/tools.ts` (`agentChannelTools`, `declaredToolNames`, `:864-878`; `createParleyServer`, `:2444`), `packages/core/src/work/launch.ts` (`:488`, `:680`), тесты рядом (`mcp-config.test.ts`, `server-profile.test.ts`, `launch.test.ts`)

**Interfaces — Produces:** `McpConfigParams.recipeTool?: 'off'` → переменная `PARLEY_RECIPE_TOOL` (и прежняя `HARNAS_RECIPE_TOOL`, через `bothEnv`) → `McpContext.recipeTool?: 'off'`.
**Consumes:** `recipeToolHidden` (2.3).

Правила: запуск ставит `recipeTool: 'off'`, когда `recipeToolHidden(session)` истинно (запрещённая роль или есть `origin`, `createdBy`, `recipeStart`; запуск строит конфигурацию по записи сессии из карты), в обоих местах сборки параметров (`launch.ts:488`, `:680`) и для файла `--mcp-config` (Claude), и для `-c` (Codex). `agentChannelTools` не включает `START_RECIPE_TOOL` при `recipeTool === 'off'`; вызов `start_recipe` по имени всё равно идёт на хост и получает отказ `role`. Скрытие — не граница прав.

- [ ] Тест: сессия с ролью `builtin:executor` получает конфиг с `PARLEY_RECIPE_TOOL=off`, список инструментов без `start_recipe`.
- [ ] Тест: сессия без роли с `origin: 'agent'` и сессия с `recipeStart` — тоже `PARLEY_RECIPE_TOOL=off`.
- [ ] Тест: скрытый `start_recipe`, вызванный по имени, уходит в канал агента и возвращает отказ хоста (`role: …` или `origin: …`), а не «unknown tool».
- [ ] Тест: сессия без роли, с `builtin:planner` и с `parley:<имя>` — без переменной, `start_recipe` в списке.
- [ ] Тест: Codex-сессия с запрещённой ролью — обе переменные (`TOOL_PROFILE=short` и `RECIPE_TOOL=off`) в `-c`.
- [ ] Поправить тест списка переменных окружения сервера (`mcp-config.ts:198`, сторож 4).
- [ ] Проверки Global Constraints.
- [ ] Commit: `feat(core): hide start_recipe from roles that may not start recipes`

### Task 4.3. Параметр `recipes` у `list_roles` (core)

**Files:**
- Modify: `packages/core/src/mcp/tools.ts` (определение `:585-587`, обработчик `:2004-2009`), `packages/core/src/mcp/tools-size.test.ts`, тест обработчика рядом с существующими тестами `list_roles` (`rg -l "list_roles" packages/core/src/mcp/*.test.ts`)

**Consumes:** `agentRecipeView` (2.4), `listRecipeCatalog` (`catalog.ts:69`).

Правила: определение — дословно спека 4.2. С `recipes` (строка) — ответ `agentRecipeView(await listRecipeCatalog({projectPath: context.projectPath, roles}), recipes)`, где `roles` — тот же каталог, что сейчас у `list_roles`. Без параметра — ответ прежний. Лишний аргумент — `list_roles accepts only recipes`. Общие потолки в `tools-size.test.ts:23-24` поднимаются ровно на замер (по спеке +67 и +158) с комментарием.

- [ ] Тест: `list_roles {}` отвечает как раньше (тот же объект).
- [ ] Тест: `list_roles {recipes: "pipeline"}` отдаёт три встроенных рецепта с `startable` и не отдаёт роли.
- [ ] Тест: `list_roles {foo: 1}` — отказ с текстом.
- [ ] Тест размера: новые общие потолки.
- [ ] Проверки Global Constraints.
- [ ] Commit: `feat(core): let list_roles list recipes for start_recipe`

### Task 4.4. Строка слоя и гид (core)

**Files:**
- Modify: `packages/core/src/work/guidance.ts` (строка `create_session`, `:128`), `packages/core/src/work/context-budget.ts` (`STABLE_POLICY_MAX_BYTES`, `:37`), `packages/core/src/work/guide.ts` (тема `rooms`, `:344`), `packages/core/src/work/guidance.test.ts`, тесты, закрепляющие текст слоя и гида (сторож 4)

Правила: фраза в конец строки `create_session` — дословно спека 4.3 (144 байта); абзац в тему `rooms` — дословно спека 4.4. `STABLE_POLICY_MAX_BYTES` поднимается ровно на длину фразы с однострочным комментарием о причине. Число строк слоя не меняется.

- [ ] Тест: стабильная часть слоя содержит фразу о `start_recipe` с `not your CLI's Workflow tool` и по-прежнему 13 строк; `guidanceBudgetProblems` пуст для профиля с навигатором.
- [ ] Тест: тема `rooms` гида называет `start_recipe`, режимы checklist/verified/autonomous, лимит 3 в час и приёмку человеком.
- [ ] Проверки Global Constraints.
- [ ] Commit: `docs(core): point a person's workflow words at start_recipe`

---

## Этап 5. Окно

### Task 5.1. «Started by» в чипе рецепта (desktop)

**Files:**
- Modify: `packages/desktop/src/renderer/components/rooms/RoomRecipeChip.tsx`, `packages/desktop/src/renderer/components/rooms/RoomRecipeChip.test.tsx`, `packages/desktop/src/renderer/components/rooms/RoomPanel.tsx` (`:608`), `packages/desktop/src/shared/catalogs/project.ts` (раздел `recipes`, en `:252`, ru `:527`)

**Interfaces — Consumes:** `Room.start` (2.1); подпись сессии — тем же способом, что подзаголовок (`labelOf`, `packages/desktop/src/renderer/components/rooms/feed-model.ts:340`).

Правила:
- `RoomRecipeChip` принимает `startedBy?: { sessionId: string; label: string | null } | 'board'` и `onOpenSession?: (id: string) => void`.
- Во всплывающем окне над плейбуком: сессия есть в карте — кнопка `S.recipes.startedBy(tag, label)` («Started by S-866 · label» / «Запустил S-866 · label»), открывающая сессию; сессии нет — текст `S.recipes.startedByGone(tag)` («Started by S-866» / «Запустил S-866») без кнопки; `'board'` — текст `S.recipes.startedFromBoard`.
- `title` чипа: `S.recipes.chipStarted(name, tag)` («Recipe: {name} · started by {tag}» / «Рецепт: {name} · запустил {tag}»); без `start` — прежний `S.recipes.chip(name)`.
- `RoomPanel` передаёт `startedBy` из `room.start` (`by === 'human'` → `'board'`), иначе ничего.
- Окно 800×500 и обе темы: длинный ярлык обрезается многоточием в строке всплывающего окна, кнопка не переносит чип.

- [ ] Тест: комната без `start` — чип и всплывающее окно как раньше.
- [ ] Тест: `start.by = 's-866'` — кнопка с тегом и ярлыком; клик вызывает `onOpenSession('s-866')`.
- [ ] Тест: `start.by` указывает на удалённую сессию — текст без кнопки.
- [ ] Тест: `start.by = 'human'` — строка доски, кнопки нет.
- [ ] Тест каталога: ключи есть в `en` и `ru`, английские без кириллицы (`locale-catalogs.test.ts` проходит).
- [ ] Снимки 800×500, светлая и тёмная темы, английский и русский — в отчёт.
- [ ] Проверки Global Constraints (окно).
- [ ] Commit: `feat(desktop): show who started a recipe room`

---

## Этап 6. Сквозной сценарий, ручная проверка и CHANGELOG

### Task 6.1. e2e, ручная проверка и CHANGELOG

**Files:**
- Modify: `packages/desktop/e2e/room-recipes.spec.ts` (новый `test`), `CHANGELOG.md` (раздел `## Unreleased`, `### Added`)
- Create: `docs/audits/<дата>/session-start-recipe-acceptance.md` (итог ручной проверки)

Сценарий e2e — фейковые провайдеры и помощник `agentTool` из `packages/desktop/e2e/swarm.spec.ts:138` (строка `STUB_MCP <tool> <json>` в терминал сессии; перенести помощник в общий файл e2e или повторить его в спеке теста):
1. Работа с одной сессией без роли, запущенной из окна (`origin` нет).
2. `agentTool(opened, s, 'start_recipe', { recipe: 'builtin:debug', goal: 'Reproduce the failing export test' })` — `isError: false`.
3. В сайдбаре под сессией появились две сессии; открылась комната в режиме checklist, в шапке чип «Debug» с подсказкой «started by S-…», первая строка ленты — «Started by @s… from recipe …».
4. Второй такой же вызов возвращает тот же `roomId`, новых сессий нет.
5. `start_recipe { recipe: 'builtin:review', … }` от той же сессии — отказ `mode`.
6. Вызов от созданной сессии-участника — отказ `recipe-session`.

Ручная проверка (шаг приёмки, не автоматический тест; тратит подписку человека, поэтому только с его согласия, спрошенного ведущим): настоящая сессия Claude Code без роли в пробном проекте получает задачу «Add a CHANGELOG line for X. Use the Parley workflow.». Записать: какой инструмент модель вызвала первым (`list_roles {recipes}`, `start_recipe`, свой Workflow или субагент), создана ли комната, текст ответа. Нет согласия — записать «not run: the human did not consent».

CHANGELOG, `### Added`:

`- **Agents can start recipes.** A session you started yourself — without a role, with your own role, or as a lead, planner or architect — can start a room recipe with the new start_recipe tool when you ask it to use "the Parley workflow". Only recipes where you accept a plan before work starts (checklist, verified and autonomous) can be started this way; others, such as the built-in Review, you start from the New session or room dialog. Parley creates the recipe's sessions and room, the session that asked becomes the room's owner, and the lead proposes a room plan for you to accept. The room header shows who started it. Sessions created by other agents, by a recipe, a swarm, the engine or the assistant cannot start recipes. Limits: three recipe starts per workspace per hour and the usual session and launch limits. Asking again with the same recipe and goal returns the same room.`

- [ ] e2e проходит дважды подряд.
- [ ] Итог ручной проверки (или запись об отсутствии согласия) лежит в аудите.
- [ ] Строка CHANGELOG — дословно.
- [ ] Проверки Global Constraints.
- [ ] Commit: `test(e2e): cover a session starting a recipe room`

---

## Not verified

- Есть ли у Codex, Kimi, Qwen, OpenCode и Grok родная функция со словами «recipe» или «pipeline»: проверен только `--help` установленных версий (codex-cli 0.174.0, Claude Code 2.1.337, kimi 2.8.1, qwen 0.27.2, opencode 2.4.3, grok 1.0.97). Совпадений с «recipe» и «pipeline» нет. Со словом «workflow» совпадений два: Claude Code перечисляет «workflows» среди настроек, которые выключает `--safe-mode`; у Qwen Code есть флаг `--workflow-mode` («persistent Workflow guidance mode»). Плагины, навыки и подкоманды CLI не просматривались; документация CLI в сети не читалась.
- Как настоящая модель отвечает на «use the Parley workflow» с новой строкой слоя, не проверено: это ручная проверка задачи 6.1.
- Сколько сессий встроенные рецепты создают против предела машины: по коду plan-build — 4, debug — 2, review — 2 (сессия его не запускает). `get_capacity` 2026-12-07: машина 11/18 живых, «canStart: 7»; работа 5/64 живых, новых за сутки 53/300 — пороги в настройках человека выше значений по умолчанию в коде; сами настройки не читал.
- Прирост размера посчитан на текстах спеки (tsx по исходникам `760d4dfc3`): 544 и 1064 байта у `start_recipe`, +67 и +158 у `list_roles`, +144 у слоя. Токены не измерены; токены в спеке — оценка 4 байта на токен.
- Что старая сборка сохраняет поле сессии `origin` при перезаписи карты, выведено из кода (`migrateSession` без белого списка), тестом на старой сборке не проверено.
- Таблица вызовов `SessionsService.create` (спека 5.1) собрана поиском по `packages/host/src` на `be35db986`; вызовы из пакетов `mobile`, `remote`, `relay` идут через методы хоста (`sessions.create`, `swarms.create`) и отдельно не просматривались.
- Не проверено, как ведёт себя модель-ведущий, получившая задачу «жди писем» до появления комнаты: в живом CLI сценарий не запускался.
- Блокировка на ключ работает в одном процессе хоста; два хоста над одной базой не рассматривались.
- Ссылки, которые критик в первом проходе назвал смещёнными, на `760d4dfc3` верны (второй проход критика это подтвердил); в редакции 2 исправлены `setLeadKey` (`:344`) и режим `builtin:review` (`recipes/builtin.ts:24`).
- Может ли агент из своего shell завести сессию через CLI `parley-core` (`packages/core/src/cli.ts:162`, без `origin`) и получить для неё канал хоста, не проверялось; спека называет это границей правила (раздел 10).
- Экономия от скрытия по происхождению (1065 байт на сессию) посчитана по размеру инструмента; доля таких сессий в реальной работе не замерена.
- Редакцию 3 независимый критик не читал.
