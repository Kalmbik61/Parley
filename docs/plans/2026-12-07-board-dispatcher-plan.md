# Диспетчер доски: план реализации

- **Goal:** человек ставит на карточку Delegate (роль или рецепт), Parley после паузы 120 с сам создаёт сессию или комнату тем же путём, что диалог, ведёт запись запуска с арендой и попытками и никогда не оставляет карточку «In progress» без состояния и причины; затем — правила колонок In progress и Review.
- **Architecture:** записи — таблицы `board_dispatch`, `board_dispatch_starts`, `board_rules` в `parley.db`; чистые правила — `packages/core/src/work/board-dispatch.ts`; диспетчер — служба хоста `packages/host/src/board/` (тик 60 с с веткой «машина спала»; старт через `SessionsService.create` с `launchBy: 'board'` и `deferLaunch`, взятие общей функцией `takeCard`, подъём `launch` с `{ by: 'board' }`; аренда по активности, письмам и отчётам самой сессии; восстановление при старте); окну — методы `board.dispatch.*`, `board.rules.*`, событие `board.dispatch.changed`, локальный флаг хоста `board-dispatch`; снимок бэклога и инструменты агентов не меняются.
- **Tech Stack:** TypeScript, Node (хост), Electron + React + zustand (окно), zod (протокол), SQLite (`node:sqlite`), vitest, Playwright.
- **Spec:** `docs/specs/2026-12-07-board-dispatcher-design.md`, ревизия 2 (Р1–Р13, вопросы В1–В5).
- **Ревизия 1:** по критику s-871 и решениям ведущего (`.omc/reviews/2026-12-07-sg56-revision-1.md`): B1, I1–I11, M1–M10 приняты; часть sg-98 для доски (поле `launchBy: 'board'`, ветка `board` функции запуска рецепта) перешла в этот план.
- **Ревизия 2:** по второму проходу критика (`.omc/reviews/2026-12-07-sg56-revision-2.md`): порядок «сначала sg-98, доска поверх неё для всех этапов»; N2 (отказ бюджета при подъёме — повтор с пределом), N3 (уборка сессий рецепта), M1–M7.
- **Связанная работа:** sg-98, `docs/specs/2026-12-07-session-start-recipe-design.md` (раздел 3 — контракт), `docs/plans/2026-12-07-session-start-recipe-plan.md`.
- **Код:** ссылки — по `.worktrees/parley-agents-verify`, `760d4dfc3`, пути от `packages/`; база работы — вершина `feat/session-start-recipe` (sg-98; сама она от `be35db986`: плюс источник роли `parley`, `sessions-service.ts` не менялся). Номера строк — подсказка, код ищется по именам.

## Решения, принятые при планировании

| № | Решение | Почему |
|---|---|---|
| Д1 | Delegate на роль и запись с арендой — один этап | без аренды карточки застревали бы «In progress» (спека, Р3) |
| Д2 | Сначала sg-98, затем вся доска поверх неё (решение ведущего) | поле `origin` пишется один раз при создании: сессия этапа 1, созданная до sg-98, навсегда читалась бы как сессия человека и смогла бы звать `start_recipe` |
| Д3 | Записи в `parley.db`; миграция с номером плюс `CREATE TABLE IF NOT EXISTS` при открытии хранилища | `board.json` старая сборка переписывает по белому списку (`core/src/work/board-meta.ts:16`, `:22-47`); номера 17 и 18 заняты невлитыми ветками, `runMigrations` пропускает шаг молча (`core/src/work/db.ts:433`) |
| Д4 | Снимок бэклога не трогаем; новые методы, событие, флаг — отдельно; флаг — только в локальном `hello` | снимок строгий (`protocol/src/backlog.ts:26-32`); `HOST_FEATURES` уходит и удалённым клиентам (`host/src/server.ts:373`) |
| Д5 | Поле `CreateSessionInput.launchBy: 'board'` вводит этот план (задача 1.5); контракт — sg-98, раздел 3 | ведущий снял эту задачу с плана sg-98 |
| Д6 | Отметку `origin: 'board'` получает каждая сессия доски, всегда; поле и разбор вводит sg-98 (её задача 2.2) | нет цепочек: `start_recipe` отказывает таким сессиям при любой роли (спека, Р8) |
| Д7 | Тело `backlog.take` выносится в `takeCard` хоста | доска не заводит свой путь взятия |
| Д8 | Мёртв — только `closed` (и комната в архиве); `failed`, `wakeBlocked`, тишина — `needs-you` без движения карточки | вторая сессия не стартует, пока первая жива (спека, Р13) |
| Д9 | Любой сбой после взятия сначала возвращает карточку, потом пишет состояние; возврат повторяется до 5 раз | карточка не остаётся у закрытой сессии (B1, спека Р12) |
| Д10 | Каждый цикл диспетчера имеет названный предел: повторы 5 на попытку (включая отказы бюджета при подъёме), попытки 3, ожидание 24 ч, возврат карточки 5 (свой счётчик) | правило человека «никогда бесконечный цикл» |
| Д11 | Только старшая модель: 1.5, 1.6, 1.7, 2.1, 2.3, 3.2 | 1.5 и 2.1 — допуск запусков и бюджет (граница записи); 1.6 — порядок шагов и гонки (конкурентность); 1.7 и 2.3 — аренда и восстановление; 3.2 — граница «нет цепочек» (PARLEY.md, Roles) |
| Д12 | Таймеры — только по ответу человека на В3, до этапа 3 | спека, Р5 |

## Global Constraints

Действуют общие ограничения плана агентов (`docs/plans/2026-12-07-parley-agents-plan.md`, «Global Constraints»: рабочее дерево, язык, сторожа 1–8, проверки, коммиты, расхождения с кодом). Дополнительно:

**Ветки.** `feat/board-dispatcher` от вершины `feat/session-start-recipe` (sg-98) — для всех этапов; раньше sg-98 работа не начинается. Задача — отдельный worktree от вершины ветки, слияние — ведущий.

**План и спека** — `docs/plans/2026-12-07-board-dispatcher-plan.md`, `docs/specs/2026-12-07-board-dispatcher-design.md`. Пока шла работа, оба документа лежали в основном checkout вне git; исполнитель их не меняет. С 2026-12-08 вся работа трёх планов (агенты Parley, запуск рецепта сессией, диспетчер доски) лежит в одной ветке `feat/parley-agents-and-board-dispatcher` поверх `origin/master` (влит дважды: `7353e4677`, затем `e469f927a`).

**Номер миграции.** Перед задачей 1.2 исполнитель находит последний шаг: `rg -n "version: \d+" packages/core/src/work/db.ts` на вершине своей ветки и `git log --all --oneline -S "user_version" -- packages/core/src/work/db.ts | head`; берёт следующий свободный в своей ветке и пишет в отчёт найденные чужие номера. Ведущий сверяет номер при каждом перебазировании и при встрече с master.

**Строки.** Окно — блок `board.dispatch` (этап 3 — `board.rules`) в `desktop/src/shared/catalogs/collaboration.ts`, en рядом с `board` (`:471-533`), ru — в `ru.board` (`:949`). Тексты хоста — английские, через `hostText` (`host/src/host-text.ts`). Тексты причин и пределов — дословно из спеки (Р6, «Что видит человек»); тест закрепляет каждый.

**Время.** Сроки считаются от `Date.now()` через внедряемый `now()`, не от длительности таймера.

**Пределы циклов.** Каждый цикл и повтор в диспетчере ссылается на константу из `board-dispatch.ts`; цикл без константы ревью не проходит.

## Review Focus

1. **Возврат карточки** (1.6, 1.7, 2.3): после взятия любой сбой сначала возвращает карточку; ни одна ветка не пишет `failed` или `cancelled`, оставив карточку у закрытой сессии; при `!takenByRun` карточка не трогается.
2. **Бюджет до подъёма** (1.6): предпроверка до `create` и до `launch`; отказ `resource-budget` в `launch` закрывает сессию, возвращает карточку и даёт `retries + 1`; попытка возвращается только при первом отказе; пятый — `failed: retries-used`, шестого `create` нет.
3. **Допуск `launchBy: 'board'`** (1.5, 2.1): класс `agent`, без превышения потолка; маршруты агента поле не принимают; `deferLaunch` — только `ENGINE` и `launchBy: 'board'`.
4. **Отмена во время старта** (1.6): проигранная условная запись после `create` закрывает созданную сессию; после взятия — ещё и возвращает карточку.
5. **Нет залпа** (1.7): после перезапуска и после сна просроченные больше 30 минут — `expired`, остальные — с полной паузой и разводкой.
6. **Признаки жизни** (1.7): только активность, письма и отчёты самой сессии; запись карты работы — не признак.
7. **Ложная смерть** (1.1, 1.7): `failed`, `wakeBlocked`, тишина, согласие, ожидание человека — не смерть.
8. **Восстановление** (1.7, 2.3): поиск по `board record <id>-<попытка>` в задаче сессии, не по метке; рецепт не пересоздаёт комнату, отправленную человеком в архив.
12. **Уборка рецепта** (2.3): отказ от старта рецепта закрывает все сессии с ключом попытки и архивирует комнату до записи итога.
9. **Нет цепочек** (3.2): правило Review стартует только из метода окна; `origin: 'board'` у каждой созданной сессии.
10. **Пределы циклов**: у каждого повтора — константа (Д10).
11. **Совместимость** (1.2, 1.8): снимок бэклога, `backlog_list` и удалённый `hello` не меняются.

## Порядок исполнения

- До всего: sg-98 реализована, ветка доски — от её вершины.
- Этап 1: 1.1 → (1.2, 1.4, 1.5 параллельно) → 1.3 → 1.6 → 1.7 → 1.8 → 1.9 → 1.10 → 1.11.
- Этап 2 — после приёмки этапа 1: 2.1 → 2.2 → 2.3 → 2.4 → 2.5.
- Этап 3 — после этапа 1 и ответа человека на В3: 3.1 → 3.2 → 3.3 → 3.4.
- Этап 4 — только при ответе «да» на В3.

---

## Этап 1. Delegate на роль, запись запуска, аренда

### Task 1.1. Типы, числа и чистые правила диспетчера (core)

**Files:**
- Create: `packages/core/src/work/board-dispatch.ts`, `packages/core/src/work/board-dispatch.test.ts`
- Modify: `packages/core/src/index.ts` (экспорт)

**Interfaces — Produces:**
```ts
export const BOARD_START_DELAY_MS = 120_000;
export const BOARD_STARTS_PER_HOUR = 6;            // начатых попыток на работу за скользящий час
export const BOARD_RUNS_ALIVE_MAX = 3;
export const BOARD_WAITING_MAX = 20;
export const BOARD_WAIT_MAX_MS = 24 * 60 * 60_000;
export const BOARD_ATTEMPTS_MAX = 3;
export const BOARD_RETRIES_MAX = 5;                // сбои старта и отказы бюджета при подъёме в одной попытке
export const BOARD_RETURN_TRIES_MAX = 5;           // попыток вернуть карточку
export const BOARD_START_SPACING_MS = 30_000;
export const BOARD_LEASE_IDLE_MS = 2 * 60 * 60_000;
export const BOARD_TICK_MS = 60_000;
export const BOARD_WAKE_DELAY_MS = 60_000;
export const BOARD_REPORT_GRACE_MS = 10 * 60_000;
export const BOARD_OVERDUE_MAX_MS = 30 * 60_000;
export const BOARD_BRIEF_MAX = 4096;

export type DispatchState = 'waiting' | 'starting' | 'running' | 'needs-you' | 'returning' | 'done' | 'failed' | 'cancelled' | 'expired';
export type DispatchTrigger = 'delegate' | 'rule:in-progress' | 'rule:review';
export type DispatchTarget = { kind: 'role'; role: string } | { kind: 'recipe'; recipeId: string };
export type DispatchReason =
  | 'limit-hour' | 'limit-alive' | 'limit-work' | 'spacing'
  | 'start-failed' | 'provider-unavailable' | 'role-missing' | 'recipe-gone' | 'taken-elsewhere' | 'card-gone' | 'work-unavailable'
  | 'session-closed' | 'room-archived'
  | 'reported-failed' | 'cannot-wake' | 'silent' | 'room-no-lead' | 'plan-cancelled'
  | 'done-without-card' | 'overdue' | 'waited-too-long' | 'attempts-used' | 'retries-used' | 'return-failed';
export interface DispatchRow { /* поля — спека, «Запись»: id вида bd<n>, returnTo, returnTries, seenResult, seenSummaryHash */ }
export function recordTag(rowId: string, attempt: number): string;                                       // 'board record bd7-1' — в задаче сессии
export function aliveRunsText(cards: readonly { cardId: string; needsYou: boolean }[]): string;          // 'Waits: 3 board runs are already working: b-004, b-007 (waits for you), b-011'

export const ALIVE_STATES: ReadonlySet<DispatchState>;   // waiting, starting, running, needs-you, returning
export function sessionLabel(cardId: string, roleTitle: string, rowId: string, attempt: number): string;  // 'b-012 · Executor · bd7-1'
export function startText(card: CardText, attempt: number): string;
export function recipeBrief(card: CardText): string;
export function recipeKey(cardId: string, rowId: string, attempt: number): string;                         // 'board:b-012:bd7-1'

export interface StartGate { now: number; startsLastHour: number; aliveRuns: number; lastStartAt: number | null; budgetFits: boolean }
export function startDecision(row: DispatchRow, gate: StartGate): { start: true } | { start: false; reason: DispatchReason };

export interface RunObservation {
  card: 'backlog' | 'in-progress' | 'review' | 'done' | 'missing';
  takenByRun: boolean;
  session: { lifecycle: 'pending' | 'active' | 'sleeping' | 'closed'; result: 'done' | 'failed' | null; resultAt: string | null;
             summaryFirstLine: string; wakeBlockedSince: string | null; waitsForHuman: boolean } | null;
  room: { archived: boolean; liveLead: boolean; plan: 'none' | 'proposed' | 'active' | 'completing' | 'completed' | 'cancelled' } | null;
  lastSignAt: number | null;      // активность или письмо; смена итога и отчёта — ниже
  reportChanged: boolean;         // result или хэш summary отличаются от seenResult / seenSummaryHash записи
}
export type RunVerdict =
  | { kind: 'keep'; seenAt: number | null }
  | { kind: 'done' }
  | { kind: 'review-without-card' }
  | { kind: 'dead'; reason: 'session-closed' | 'room-archived'; returnCard: boolean }
  | { kind: 'needs-you'; reason: 'reported-failed' | 'cannot-wake' | 'silent' | 'room-no-lead' | 'plan-cancelled'; detail: string }
  | { kind: 'cancelled' };
export function runVerdict(row: DispatchRow, seen: RunObservation, now: number): RunVerdict;
export function catchUp(row: DispatchRow, gap: { from: number; to: number }, index: number): Partial<DispatchRow> | null;   // перезапуск и сон; gap — когда хост не тикал
```

Правила:
- `startDecision` по порядку: попытки (`attempts >= BOARD_ATTEMPTS_MAX` → `attempts-used`), часовой предел, живые запуски, пауза между стартами, бюджет (`budgetFits` считает вызывающий). Срок `startAt` и 24 часа ожидания проверяет вызывающий.
- `runVerdict` для `running` и `needs-you`, по порядку:
  1. `trigger: 'delegate'` или `'rule:in-progress'` и `!takenByRun` → `cancelled` (карточку увели; не трогать);
  2. карточка `review` (для `rule:review` — итог сессии `done`) или `done` → `done`;
  3. сессия `closed` → `dead: session-closed`; комната в архиве → `dead: room-archived`; `returnCard` — `true` только для `delegate` и `rule:in-progress`, для `rule:review` всегда `false`;
  4. итог `done`, карточка ещё `in-progress`, прошло `BOARD_REPORT_GRACE_MS` от `resultAt` → `review-without-card`;
  5. итог `failed` с `resultAt` позже `ackAt` → `needs-you: reported-failed` (`detail` — первая строка отчёта до 200 знаков); `wakeBlockedSince` позже `ackAt` → `cannot-wake`; комната без живого ведущего → `room-no-lead`; план `cancelled` → `plan-cancelled`;
  6. `waitsForHuman` (ожидание человека, согласие, план `proposed`) → `keep` с `seenAt = now`;
  7. `reportChanged` → `keep` с `seenAt = now`; иначе `now - max(lastSeenAt, ackAt, lastSignAt) > BOARD_LEASE_IDLE_MS` → `needs-you: silent`;
  8. иначе `keep`; для записи уже в `needs-you` с той же причиной — `keep` без смены.
- `catchUp` меряет разрыв, а не возраст `startAt`: `gap.to - gap.from > BOARD_OVERDUE_MAX_MS` и `gap.from <= startAt <= gap.to` → `expired: overdue`; `waiting` со сроком до `gap.from` (ждала предела) — без изменений; созревшая в коротком разрыве → `startAt = gap.to + BOARD_START_DELAY_MS + index * BOARD_START_SPACING_MS`; `running`, `needs-you` → `lastSeenAt = gap.to`; `starting`, `returning` → `null` (решает хост).
- `startText`: первая строка заканчивается `recordTag` (`…attempt 1 of 3, board record bd7-1).`).
- `startText`: `Started from the board by the person's Delegate (attempt N of 3, board record bd7-1).`, пустая строка, `boardCardMessage` (`core/src/work/board-card.ts:11-16`).
- `recipeBrief`: `boardCardMessage`; длиннее `BOARD_BRIEF_MAX` — первые 3900 знаков и `The card continues on the board: read it with backlog_list.`

- [ ] Тесты `startDecision`: каждый предел — своя причина; порядок; бюджет не помещается — `limit-work`.
- [ ] Тесты `runVerdict` по пунктам 1–8: увели карточку — `cancelled`; смерть проверяющего — `returnCard: false`; `failed` и `wakeBlocked` — `needs-you`, не `dead`; тот же `failed` после «Keep waiting» — не `needs-you`; `sleeping` без итога — жива; ожидание согласия — аренда не тикает; ровно `BOARD_LEASE_IDLE_MS` — `keep`, на 1 мс больше — `silent`.
- [ ] Тесты `catchUp`: разрыв 29 мин — новый срок с разводкой; разрыв 31 мин со сроком внутри — `expired`; запись ждала предела 40 мин, разрыв 5 мин — не `expired`; `running` — `lastSeenAt = gap.to`.
- [ ] Тесты `runVerdict`: смена `result` или `summary` (`reportChanged`) — `keep`, не `silent`; `aliveRunsText` называет карточки и помечает `needs-you`.
- [ ] Тесты текстов: метка и `recordTag` уникальны для разных записей одной карточки; id одной формы `bd<n>`; ключ по форме `^[A-Za-z0-9:_-]{1,200}$`; обрезка `recipeBrief` на 4096.
- [ ] Реализация.
- [ ] **Проверка:** общие команды для core.
- [ ] **Коммит:** `feat(core): add board dispatch rules and limits`

### Task 1.2. Таблицы `board_dispatch` и `board_dispatch_starts` (core)

**Files:**
- Modify: `packages/core/src/work/db.ts` (схема и шаг `MIGRATIONS`, `:331-421`), тест шагов миграции (`rg "WORK_DB_SCHEMA_VERSION" packages/*/src`)

**Interfaces — Produces:**
```ts
export const SCHEMA_BOARD_DISPATCH = `
CREATE TABLE IF NOT EXISTS board_dispatch (
  id TEXT PRIMARY KEY, card_project_path TEXT NOT NULL, work_project_path TEXT NOT NULL, card_id TEXT NOT NULL,
  work_id TEXT NOT NULL, trigger TEXT NOT NULL, target_json TEXT NOT NULL, provider TEXT NOT NULL, model TEXT,
  worktree INTEGER NOT NULL, prompt TEXT NOT NULL DEFAULT '', state TEXT NOT NULL, reason TEXT, detail TEXT NOT NULL DEFAULT '',
  start_at TEXT NOT NULL, attempts INTEGER NOT NULL DEFAULT 0, retries INTEGER NOT NULL DEFAULT 0, label TEXT, run_ref TEXT,
  return_to_json TEXT, return_tries INTEGER NOT NULL DEFAULT 0, seen_result TEXT, seen_summary_hash TEXT,
  last_seen_at TEXT, ack_at TEXT, done_at TEXT, created_at TEXT NOT NULL, updated_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS board_dispatch_card ON board_dispatch (card_project_path, card_id, created_at);
CREATE INDEX IF NOT EXISTS board_dispatch_state ON board_dispatch (state, start_at);
CREATE TABLE IF NOT EXISTS board_dispatch_starts (row_id TEXT NOT NULL, work_id TEXT NOT NULL, attempt INTEGER NOT NULL, at TEXT NOT NULL);
CREATE INDEX IF NOT EXISTS board_dispatch_starts_work ON board_dispatch_starts (work_id, at);
CREATE TABLE IF NOT EXISTS board_dispatch_clock (id INTEGER PRIMARY KEY CHECK (id = 1), ticked_at TEXT NOT NULL);`;
```

Правила: образец — `SCHEMA_AGENT_RUNS` (`core/src/work/db.ts:289-310`), состояния без `CHECK` (`:288`). Номер шага — по правилу Global Constraints. Константа схемы экспортируется: её же выполняет хранилище при открытии (1.3).

- [ ] Тест: после `runMigrations` на пустой базе три таблицы и индексы есть; база прошлой версии поднимается на один шаг.
- [ ] Тест: база с `user_version`, уже равным номеру шага, но без таблиц, после `db.exec(SCHEMA_BOARD_DISPATCH)` получает таблицы (проверка страховки 1.3 на уровне схемы).
- [ ] Реализация.
- [ ] **Проверка:** общие команды для core.
- [ ] **Коммит:** `feat(core): store board dispatch rows in parley.db`

### Task 1.3. Хранилище записей (host)

**Files:**
- Create: `packages/host/src/board/dispatch-store.ts`, `packages/host/src/board/dispatch-store.test.ts`

**Interfaces — Produces:**
```ts
export interface DispatchStore {
  insert(row: Omit<DispatchRow, 'id' | 'createdAt' | 'updatedAt'>): DispatchRow;
  update(id: string, patch: Partial<DispatchRow>, expect?: { state: DispatchState }): DispatchRow | null;   // null — состояние уже другое
  get(id: string): DispatchRow | null;
  aliveFor(cardProjectPath: string, cardId: string, trigger: DispatchTrigger): DispatchRow | null;
  listProject(cardProjectPath: string): DispatchRow[];      // живые и последние 20 завершённых на карточку
  listByState(states: readonly DispatchState[]): DispatchRow[];
  noteStart(rowId: string, workId: string, attempt: number, at: string): void;
  startsSince(workId: string, sinceIso: string): number;    // по board_dispatch_starts
  aliveRuns(workId: string): { cardId: string; needsYou: boolean }[];   // starting + running + needs-you + returning
  tickedAt(): string | null; markTick(at: string): void;   // board_dispatch_clock
  waiting(workId: string): number;
  lastStartAt(): string | null;
  prune(keepPerCard: number): void;                         // строки starts старше суток удаляются
}
export function createDispatchStore(db: DatabaseSync, now?: () => number): DispatchStore;
```

Правила:
- При создании хранилище выполняет `SCHEMA_BOARD_DISPATCH` (1.2): `CREATE TABLE IF NOT EXISTS` страхует базу, чей `user_version` уже поднят другой веткой (`db.ts:433`); образец страховки — индекс отправителя (`db.ts:525-527`).
- Образец обёртки — `host/src/parley-agents/schedules.ts:104-154`. Строка с неизвестным состоянием или битым `target_json` читается как `cancelled: start-failed` (как `schedules.ts:73-94`).
- `update` с `expect` — `WHERE id = ? AND state = ?`.

- [ ] Тесты на `openMemoryDb()`: база без таблиц, но с высоким `user_version` — хранилище открывается и пишет; условное `update` с чужим состоянием — `null` без записи; `startsSince` считает попытки, а не записи (одна запись с тремя попытками за час — 3); `aliveRuns` и `waiting` по разным работам; битая строка — `cancelled`; `prune` не трогает живые записи.
- [ ] Реализация.
- [ ] **Проверка:** общие команды для host.
- [ ] **Коммит:** `feat(host): add the board dispatch store`

### Task 1.4. Общая функция взятия карточки (host)

**Files:**
- Create: `packages/host/src/backlog/take-card.ts`, `packages/host/src/backlog/take-card.test.ts`
- Modify: `packages/host/src/methods/backlog.ts` (`take`, `:105-133`; `knownMap`, `:29-38`)

**Interfaces — Produces:**
```ts
export type TakeTarget = { projectPath: string; workId: string } & ({ sessionId: string } | { roomId: string });
export async function takeCard(input: { projectPath: string; id: string; version?: string; target: TakeTarget }): Promise<SharedDiagnostic[]>;
```

Правила:
- Тело — без изменения поведения: проверки цели (`methods/backlog.ts:110-126`; живость сессии — `lifecycle === 'closed'` на `:122`, поэтому `pending` уже проходит), повтор «уже взята этой целью» (`:131`).
- `projectPath` — путь карточки, `target.projectPath` — путь работы; проверка общего проекта (`:107-108`) остаётся.
- Без `version` берётся текущая версия документа (как `boardTake`, `core/src/work/board.ts:48`).

- [ ] Тест: прежние тесты `backlog.take` проходят без правок.
- [ ] Тесты: цель — сессия `pending` — принимается; закрытая — `not_found`; взятая другой целью — конфликт; цель под путём worktree той же копии проекта — принимается.
- [ ] Реализация.
- [ ] **Проверка:** общие команды для host.
- [ ] **Коммит:** `refactor(host): share the board card take between the window and the host`

### Task 1.5. `launchBy: 'board'` и отложенный подъём (host) — только старшая модель

Причина: допуск запусков и бюджет — граница, которую не должен обойти никто без человека (PARLEY.md, «security or the write boundary»).

**Files:**
- Modify: `packages/host/src/sessions/sessions-service.ts` (`CreateSessionInput`, `:182-200`; `:2032-2034`; выбор `by`, `:2066-2071`; `createdBy`, `:2113-2114`; ветка допуска, `:2138-2160`), `packages/host/src/sessions/sessions-service.test.ts` (или файл, где закреплены `engineDeferLaunch` и `callerUnavailable`: `rg "engineDeferLaunch|callerUnavailable" packages/host/src`)
- Modify (только тесты): `packages/host/src/agent/session-endpoint.test.ts`, тест маршрута роя

**Interfaces — Produces:** `CreateSessionInput.launchBy?: 'board'`; с ним `create` всегда пишет `origin: 'board'` (поле `origin` и правило его вывода — sg-98, спека 5.1).

**Первый шаг — проверка базы.** `rg -n "origin" packages/core/src/work/types.ts packages/core/src/work/map.ts packages/host/src/sessions/sessions-service.ts`: есть `WorkSession.origin`, его разбор в карте и вывод `origin` в `create`. Нет хотя бы одного — остановиться и сообщить ведущему, ничего не меняя.

Правила (контракт — спека sg-98, раздел 3; спека диспетчера, Р11):
- `launchBy` вместе с `requestedBy` — `bad_request`.
- С `launchBy: 'board'`: `LaunchChoice.by = 'board'` (класс `agent` по `launchClassOf`, `core/src/work/machine-capacity.ts:30-35`); задача обязательна (как `agentSessionNeedsTask`, `:2034`); работа в архиве — отказ; пороги `workNewSessions` по `recentCreations(map, 'session', now)` без комнаты; `noteCreation(map, 'session', null, now)`; проверок вызывающего и роя нет; `createdBy` не ставится; `origin: 'board'` — всегда (в правило вывода sg-98 добавляется ветка `launchBy === 'board' → 'board'`).
- `deferLaunch` разрешён для `requestedBy: ENGINE` и для `launchBy: 'board'`; иначе прежний отказ (`:2033`). С ним резерв запуска при создании не берётся (`:2152-2156`); его берёт `launch(ref, 'launch', { by: 'board' })` через `reserveLaunch` (`:1300-1301`) с актором `board`. `workspace` — по-прежнему только `ENGINE` (`:2032`).
- Маршруты агента (`/agent/sessions`, `host/src/agent/session-endpoint.ts:48-49`; `/agent/swarms`) поле не принимают: списки их ключей не меняются.

- [ ] Тест: `launchBy: 'board'` при занятой машине ставит запуск в очередь классом `agent`, позади запуска человека, вставшего позже.
- [ ] Тест: `launchBy: 'board', deferLaunch: true` — `pending` с `origin: 'board'`, без `createdBy` и без резерва; создание учтено.
- [ ] Тест: сессия с `origin: 'board'` и ролью `builtin:planner` зовёт `start_recipe` — отказ `origin` (sg-98, 5.1).
- [ ] Тест: исчерпан `workNewSessions` — `ResourceDeniedError('new-sessions', 'work', …)`, сессии в карте нет.
- [ ] Тест: `launch` с `{ by: 'board' }` при исчерпанном `workConcurrent` — `HostError` с `code: 'resource-budget'` (`:808-810`); это поведение закрепляется, на нём держится 1.6.
- [ ] Тест: `launchBy` с `requestedBy` — `bad_request`; пустая задача — отказ; `deferLaunch` с `requestedBy: 's-12'` — отказ.
- [ ] Тест: `/agent/sessions` с `launchBy` в теле — поле не принимается.
- [ ] Реализация.
- [ ] **Проверка:** общие команды для host.
- [ ] **Коммит:** `feat(host): launch board-started sessions in the agent class`

### Task 1.6. Диспетчер: ожидание и старт (host) — только старшая модель

Причина: порядок шагов, условные записи и гонки с человеком (конкурентность).

**Files:**
- Create: `packages/host/src/board/dispatcher.ts`, `packages/host/src/board/dispatcher.test.ts`, `packages/host/src/board/budget.ts`, `budget.test.ts`

**Interfaces — Consumes:** 1.1, 1.3, 1.4, 1.5; `SessionsService.create`, `launch`, `close` (`host/src/sessions/sessions-service.ts:311-329`); `readBoardItems`, `boardMove` (`core/src/work/board.ts:22-27`, `:68-107`); `readMap`; `resourceStatus`, `teamStartFits`, `recentCreations`, `limitsFromConfig` (`core/src/work/resource-policy.ts:219`, `:562`, `:630`); `roleFromId` (`core/src/work/agents.ts:37-43` на `be35db986`).

**Interfaces — Produces:**
```ts
// budget.ts
export function budgetFits(map: WorkMap, limits: ResourceLimits, team: number, now: number): boolean;   // та же арифметика, что reserveAttempt
// dispatcher.ts
export interface BoardDispatcher {
  delegate(input: { cardProjectPath: string; workProjectPath: string; cardId: string; workId: string; target: DispatchTarget;
    provider: string; model: string | null; worktree: boolean; trigger?: DispatchTrigger; prompt?: string }): Promise<DispatchRow>;
  cancel(rowId: string): DispatchRow | null;          // waiting и starting → cancelled
  startNow(rowId: string): DispatchRow | null;        // waiting: startAt = now
  retry(rowId: string): DispatchRow | null;           // failed / expired / cancelled → waiting, startAt = now + BOARD_START_DELAY_MS
  keepWaiting(rowId: string): DispatchRow | null;     // needs-you → running, ackAt = now
  clear(rowId: string): DispatchRow | null;           // failed / expired → cancelled
  cardChanged(cardProjectPath: string, cardId: string): void;
  list(cardProjectPath: string): DispatchRow[];
  onChanged(listener: (cardProjectPath: string) => void): () => void;
  tick(): Promise<void>;
  start(): void; stop(): void;
}
export function createBoardDispatcher(deps: {
  store: DispatchStore;
  sessions: Pick<SessionsService, 'create' | 'launch' | 'close'>;
  take: typeof takeCard;
  readCards(cardProjectPath: string): Promise<BoardItem[]>;
  moveCard(cardProjectPath: string, cardId: string, to: 'backlog'): Promise<void>;
  readMap(workProjectPath: string, workId: string): Promise<WorkMap>;
  limits(): Promise<ResourceLimits>;
  roleTitle(workProjectPath: string, role: string): Promise<string | null>;
  leanAgents(): Promise<boolean>;
  notify(notice: { cardId: string; text: string }): void;
  now?(): number; tickMs?: number; log?(line: string): void;
}): BoardDispatcher;
```

Правила:
- `delegate`: карточка в Backlog, без `taken`, с номером, не «Входящие»; живой записи с тем же входом нет; ждущих на работу меньше `BOARD_WAITING_MAX`. Запись `waiting`, `startAt = now + BOARD_START_DELAY_MS`.
- Тик: таймер `unref()`, шаг `BOARD_TICK_MS`, без повторного входа (образец `host/src/parley-agents/scheduler.ts:115-154`, `:247-266`). Созревшие `waiting` по `startAt`, по одной. `waiting` старше `BOARD_WAIT_MAX_MS` от `createdAt` — `expired: waited-too-long`.
- Проверки перед стартом: карточка (иначе `cancelled: card-gone`), работа активна (иначе `cancelled: work-unavailable`), роль есть (иначе `failed: role-missing`), `startDecision` с `budgetFits(map, limits, 1, now)`. Не прошло — `waiting` с причиной.
- Шаги старта (спека, «Старт»), каждый переход — условной записью:
  1. `starting`, `attempts + 1`, `retries = 0`, `label = sessionLabel(...)`, `noteStart`;
  2. `create({ projectPath: workProjectPath, workId, provider, label, task: startText(...), parent: null, launchBy: 'board', deferLaunch: true, role: roleFromId(role), worktree, lean, ...(model ? { model } : {}) })`;
  3. `runRef` — условная запись; проиграна → `close(ref)`, запись не трогается (её уже перевели в `cancelled`);
  4. карточка перечитывается; не в Backlog или взята → `close(ref)`, `failed: taken-elsewhere`; `take(...)`; конфликт → то же;
  5. `budgetFits` ещё раз; не помещается → возврат карточки (правило ниже), `close(ref)`, `waiting: limit-work`, `attempts - 1`;
  6. `launch(ref, 'launch', { by: 'board' })`: `started`, `queued`, `held` — дальше; `HostError` с `code: 'resource-budget'` → возврат карточки, `close(ref)`, `retries + 1`; при `retries === 1` — `attempts - 1` и `waiting: limit-work`; при `retries >= BOARD_RETRIES_MAX` — `failed: retries-used` с уведомлением; иначе `waiting: limit-work` без возврата попытки; прочая ошибка → возврат карточки, `close(ref)`, повтор (`retries + 1`, `waiting`, новая пауза) или `failed: start-failed`, если `retries >= BOARD_RETRIES_MAX`;
  7. `running`, `lastSeenAt = now` — условная запись; проиграна → возврат карточки, `close(ref)`.
- Сбой шага 2: `ResourceDeniedError` — `waiting: limit-work`, `attempts - 1`; провайдер не готов и прочее — повтор (`retries + 1`) или `failed` при `BOARD_RETRIES_MAX`. Уведомление — только при `failed`.
- **Возврат карточки** (спека, Р12): `moveCard(..., 'backlog')` только если `taken` карточки — `runRef` записи; не вышло — запись `returning` с `returnTo` (куда дальше: `waiting: limit-work`, `cancelled` или `failed` с причиной) и `returnTries = 1` (её доводит тик 1.7); итоговое состояние пишется только после возврата.
- `cancel` для `starting` — только смена состояния; уборку делает шаг старта на следующей проигранной условной записи.
- `cardChanged`: `waiting` — снять, если карточка ушла из колонки или пропала; `running`, `needs-you` — `cancelled`, если `taken` карточки больше не `runRef` (карточку не двигать).

- [ ] Тесты (поддельные `sessions`, `take`, часы): Delegate → через 120 с `create` с `launchBy` и `deferLaunch`, затем взятие, затем `launch`, запись `running`; «Start now»; «Cancel» до срока — `create` не зовётся.
- [ ] Тест B1: `launch` бросает `resource-budget` — сессия закрыта, карточка в Backlog (`moveCard` зван до записи состояния), запись `waiting: limit-work`, `attempts` прежний, `retries = 1`.
- [ ] Тест N2: пять отказов `resource-budget` подряд — пять `create`, затем `failed: retries-used` и одно уведомление; шестого `create` нет; попытка возвращена только после первого отказа.
- [ ] Тест: предпроверка бюджета не проходит — `create` не зовётся, причина `limit-work`.
- [ ] Тест: `moveCard` бросает — запись `returning` с `returnTo: waiting/limit-work`, не `waiting`.
- [ ] Тест I8: `cancel` во время `await create` — созданная сессия закрыта, `launch` не зван, запись `cancelled`; `cancel` во время `await launch` — карточка возвращена, сессия закрыта.
- [ ] Тест гонки: `take` бросает конфликт — `close` зван, `launch` нет, `failed: taken-elsewhere`.
- [ ] Тесты пределов: седьмая попытка за час — `limit-hour` (три попытки одной записи считаются за три); четвёртый живой — `limit-alive`, текст называет три карточки и помечает `needs-you`; `spacing`; ожидание дольше суток — `expired`.
- [ ] Тест: шестой сбой провайдера подряд в одной попытке — `failed: retries-used` и одно уведомление.
- [ ] Тест: `retry` ставит `startAt = now + 120 с`.
- [ ] Тест: `cardChanged` для `running`, чью карточку переотправили, — `cancelled`, `moveCard` не зван.
- [ ] Реализация.
- [ ] **Проверка:** общие команды для host.
- [ ] **Коммит:** `feat(host): start delegated board cards after a visible delay`

### Task 1.7. Диспетчер: аренда, признаки жизни, сон и восстановление (host) — только старшая модель

Причина: решение «жив ли запуск» и восстановление (PARLEY.md, «recovery»).

**Files:**
- Modify: `packages/host/src/board/dispatcher.ts`, `dispatcher.test.ts`
- Create: `packages/host/src/board/observe.ts`, `observe.test.ts`, `packages/host/src/board/signs.ts`, `signs.test.ts`
- Modify: `packages/host/src/host.ts` (подключение признаков жизни рядом со сборкой диспетчера)

**Interfaces — Produces:**
```ts
// observe.ts
export function observeRun(row: DispatchRow, input: { cards: BoardItem[]; map: WorkMap | null; activity: SessionLive | undefined;
  lastSignAt: number | null }): RunObservation;
// signs.ts
export function wireSigns(deps: { activity: Pick<ActivityService, 'onChange'>; letters: { lastFrom(ref: SessionRef): number | null };
  dispatcher: Pick<BoardDispatcher, 'sign'>; watched(): SessionRef[] }): () => void;
// dispatcher.ts, дополнение
export interface BoardDispatcher { recover(): Promise<void>; sign(ref: SessionRef, at: number): void }
```

Правила:
- `observeRun`: `waitsForHuman` — активность `blocked`, или `held` у сессии (согласие), или вопрос человеку от неё; `wakeBlockedSince` — `wakeBlocked.since` (`core/src/work/types.ts:381`); `summaryFirstLine` — первая непустая строка `summary` до 200 знаков; `takenByRun` — `taken` карточки равен `runRef`.
- Признаки жизни (спека, Р13): `activity.onChange` по ref отслеживаемой сессии (`host/src/activity/activity-service.ts:167`); последнее письмо `from` этой сессии (чтение базы писем работы, как `letters.query({ from, newestFirst: true, limit: 1 })`, образец вызова — `core/src/mcp/tools.ts:1107`); отчёт — тик читает строку сессии в карте, сравнивает `result` и хэш `summary` с `seenResult` / `seenSummaryHash` записи, при отличии ставит `reportChanged` и записывает новые значения. Запись карты работы — не признак: `onMapWritten` для аренды не используется.
- Тик для `running` и `needs-you`: наблюдение → `runVerdict` → действие:
  - `done` — `done`;
  - `review-without-card` — `markBoardReview(cardProjectPath, [cardId], [runRef])` (`core/src/work/board.ts:111-136`), `done`, `detail = 'Reported done without naming the card'`;
  - `dead` с `returnCard` — возврат карточки (1.6), затем `failed` с причиной, уведомление `Card <id> stopped: <текст>.`; без `returnCard` — `failed` без движения карточки;
  - `needs-you` — запись `needs-you` с причиной, без уведомления, карточка не двигается;
  - `cancelled` — `cancelled`.
- `returning`: возврат на каждом тике, `returnTries + 1`; удался — переход в `returnTo` (`waiting: limit-work` с возвращённой попыткой, `cancelled` или `failed` с причиной); `returnTries >= BOARD_RETURN_TRIES_MAX` — `failed: return-failed` и уведомление. Счётчик `retries` возврат не трогает.
- Ошибка чтения карты или бэклога — запись не меняется; три подряд по одной работе — `needs-you: silent` с `detail = 'The workspace could not be read'`.
- **Сон машины**: каждый тик пишет `markTick(now)`. Разрыв между срабатываниями таймера больше `2 * BOARD_TICK_MS` — следующий тик через `BOARD_WAKE_DELAY_MS` (образец `host/src/parley-agents/scheduler.ts:140-154`), и этот тик начинается с `catchUp` (1.1) с `gap = { from: прошлый тик, to: now }` для всех живых записей.
- **`recover()`** до первого тика (хост зовёт после чтения работ, как `agentScheduler.start()`, `host/src/host.ts:1792-1799`): `catchUp` с `gap = { from: tickedAt(), to: now }` для `waiting`, `running`, `needs-you` (нет `tickedAt` — разрыв нулевой); `starting` — поиск сессии, в чьей задаче (`WorkSession.task`) есть `recordTag(id, attempts)`; метку человек может переименовать, поэтому по ней не ищут: `pending` и карточка не взята — шаги 4–7 (1.6); `pending` и взята ею — шаги 5–7; поднята — `running`; не найдена или `closed` — `waiting`, `attempts - 1` (карточка, если взята этой меткой, сначала возвращается); `returning` — продолжить возврат по `returnTo`. Записи этого экземпляра хоста не трогаются (образец `host/src/parley-agents/runs.ts:630-652`).

- [ ] Тесты `observeRun`: `sleeping` без итога — жива; `held` — `waitsForHuman`; `wakeBlocked` переносится.
- [ ] Тесты `wireSigns` и тика: смена активности отслеживаемой сессии зовёт `sign`; запись карты другой сессией той же работы — не зовёт; письмо от сессии — признак; новый `summary` в строке сессии без активности — признак (через сравнение с прошлым тиком).
- [ ] Тесты тика: закрыта — карточка в Backlog, затем `failed`, одно уведомление; `report(failed)` — `needs-you`, карточка в In progress, `taken` прежний; «Keep waiting» — `running`, тот же `failed` больше не переводит; 2 часа тишины при частых записях карты другими сессиями — `needs-you: silent`; `rule:review` с закрытым проверяющим — карточка в Review не двигается; `returning` пять неудач — `failed: return-failed`, `retries` не изменился; `returning` с `returnTo: cancelled` после удачного возврата — `cancelled`.
- [ ] Тесты сна: разрыв 2 часа с `waiting`, просроченной на 90 минут, — `expired`, `create` не зван; просроченной на 5 минут — новый срок через 120 с плюс разводка; `running` после сна — не `silent`.
- [ ] Тесты `recover`: `starting` без сессии — `waiting`, попытка возвращена; `starting` с `pending` сессией своей метки — без второго `create`; сессия прошлого Delegate (`board record bd3-1`) не связывается с записью `bd7`; переименованная человеком сессия своей записи находится по задаче, второй `create` не зовётся; простой хоста 31 минута со сроком внутри — `expired`; запись, ждавшая предела час, после простоя 5 минут — не `expired`.
- [ ] Реализация.
- [ ] **Проверка:** общие команды для host.
- [ ] **Коммит:** `feat(host): watch board runs with a lease and recover them after a restart or sleep`

### Task 1.8. Методы, событие, флаг и подключение (protocol, host, desktop)

**Files:**
- Create: `packages/protocol/src/board-dispatch.ts`, `board-dispatch.test.ts`
- Modify: `packages/protocol/src/methods.ts` (рядом с `...backlogMethodSchemas`, `:126`), `packages/protocol/src/events.ts` (рядом с `'backlog.changed'`, `:33`), `packages/protocol/src/types.ts` (`NoticeKind`, `:249`, рядом с `'agent-schedule-paused'`, `:308`), `packages/protocol/src/index.ts`
- Create: `packages/host/src/methods/board-dispatch.ts`, `board-dispatch.test.ts`
- Modify: `packages/host/src/methods/index.ts` (`:318`), `packages/host/src/methods/backlog.ts` (после успешных `move`, `remove`, `transfer`, `take`, `update` — `cardChanged`), `packages/host/src/server.ts` (флаг — только в локальной ветке `hello`, `:373-377`), `packages/host/src/host.ts` (сборка рядом с планировщиком агентов, `:1296`; `recover` и `start` после чтения работ, `:1792-1799`; `stop`), `packages/host/src/host-text.ts`
- Modify (окно — записи нового вида уведомления, без них не соберётся): `packages/desktop/src/shared/strings.ts` (`Record<NoticeKind, string>`, `:443`; список видов со своим текстом, `:518`), `packages/desktop/src/shared/catalogs/system.ts` (`:271`)

**Interfaces — Produces:**
```ts
export const BOARD_DISPATCH_FEATURE = 'board-dispatch';
export const boardDispatchMethodSchemas = {
  'board.dispatch.list': z.strictObject({ projectPath }),
  'board.dispatch.delegate': z.strictObject({ projectPath, workProjectPath: projectPath, cardId, workId, target, provider,
    model: z.string().nullable(), worktree: z.boolean() }),
  'board.dispatch.cancel': z.strictObject({ rowId }),
  'board.dispatch.startNow': z.strictObject({ rowId }),
  'board.dispatch.retry': z.strictObject({ rowId }),
  'board.dispatch.keepWaiting': z.strictObject({ rowId }),
  'board.dispatch.clear': z.strictObject({ rowId }),
};
export interface BoardDispatchEvents { 'board.dispatch.changed': { projectPath: string } }
// NoticeKind: | 'board-start-failed'
```

Правила:
- `DispatchView` — строгий объект записи без внутренних полей (`retries`, `ackAt`); в этапе 1 `delegate` с `recipe` — `bad_request` `Recipes are not available on this host yet.`
- `projectPath` карточки приводится к каноническому (`core/src/work/store.ts:1431-1445`); `workProjectPath` — как есть, но должен быть путём известной работы с тем же каноническим проектом.
- Флаг `board-dispatch` — только в локальном `hello`; удалённые `methods` и `features` не меняются (`server.ts:370-377`); `board.dispatch.*` не входят в `REMOTE_METHODS` (`protocol/src/remote/allowlist.ts:18-63`).
- Уведомление: `host.notice`, `kind: 'board-start-failed'`, `ref: null`, текст диспетчера; образец — `scheduleNotice` (`host/src/methods/parley-agents.ts:71-76`); в окне вид получает запасную фразу в обоих каталогах и попадает в список видов со своим текстом (`strings.ts:518`).
- Событие — `handle.context.broadcast('board.dispatch.changed', …)` при каждой смене записи (как `agents.changed`, `host/src/host.ts:1289`).
- Методы бэклога зовут `cardChanged` только после успешной записи; его сбой ответ метода не меняет.

- [ ] Тесты схем: лишнее поле — отказ; неверный `target` — отказ.
- [ ] Тесты методов: `delegate` пишет `waiting` и шлёт событие; чужая запись — `not_found`; `delegate` с рецептом — `bad_request`; `retry` после трёх попыток — `All 3 attempts are used. Clear Delegate to start over.`
- [ ] Тест: `backlog.move` ждущей карточки в Done — запись `cancelled`.
- [ ] Тест: локальный `hello` содержит `board-dispatch`; удалённый — нет, и `board.dispatch.list` удалённо закрыт.
- [ ] Тест окна: у `board-start-failed` есть запасная фраза в en и ru; уведомление показывает текст хоста без подписи сессии.
- [ ] Реализация.
- [ ] **Проверка:** общие команды для protocol, core, host и окна.
- [ ] **Коммит:** `feat(host): expose board dispatch methods to the window`

### Task 1.9. Карточка: состояния диспетчера (desktop)

**Files:**
- Create: `packages/desktop/src/renderer/board/dispatch-store.ts`, `dispatch-store.test.ts`, `packages/desktop/src/renderer/board/dispatch-text.ts`, `dispatch-text.test.ts`
- Modify: `packages/desktop/src/renderer/board/BoardCardView.tsx` (`:69-102`), `BoardCardView.test.tsx`, `CardDialog.tsx` (`:33-40`), `CardDialog.test.tsx`, `BoardSync.tsx`, `packages/desktop/src/shared/catalogs/collaboration.ts`

**Interfaces — Produces:**
```ts
export const useDispatchStore: UseBoundStore<StoreApi<{ supported: boolean; rows: Map<string, DispatchView[]>;
  refresh(bridge: BoardBridge, projectPath: string): Promise<void> }>>;
export function cardDispatch(rows: readonly DispatchView[], cardId: string | null): { alive: DispatchView | null; last: DispatchView | null };
export function dispatchLine(row: DispatchView, now: Date, map: WindowWorkMap | null): string;
export function dispatchHistory(rows: readonly DispatchView[], now: Date): string[];
```

Правила (тексты — спека, «Что видит человек», этап 1):
- Без флага карточка как сегодня.
- Backlog: `waiting` — `Starts in m:ss · <роль> · <провайдер>`, причина ожидания строкой ниже, кнопки `Start now`, `Cancel` вместо «Send to…»; `starting` — `Starting…` без кнопок; последняя `failed`, `expired`, `cancelled` с причиной — строка причины `· attempt N of 3`, `Start again` (выключена при трёх попытках, с подсказкой), `Clear`.
- In progress: `From the board · attempt N of 3`; `Queued: the machine is at its limit`; `Waits for you: <что>` (ожидание человека, согласие); `needs-you` — `Waits for you: <причина>` или `No activity for 2 h` и `Keep waiting` рядом с «Back to backlog»; `returning` и `failed: return-failed` — `Failed: … The card could not be returned; move it back by hand.` и «Back to backlog».
- История в открытой карточке — `dispatchHistory` после имеющихся строк.
- Отсчёт обновляется раз в секунду только у видимых карточек; длинные имена ролей — `truncate` и `title`.

- [ ] Тесты `dispatchLine`: по тексту на каждое состояние и причину, включая `starting` и `return-failed`; отсчёт 1:58 при сроке через 118 с.
- [ ] Тесты карточки: без флага кнопок нет; `waiting` — «Start now» и «Cancel» зовут свои методы; `needs-you` — «Keep waiting» и «Back to backlog»; три попытки — «Start again» выключена.
- [ ] Тест каталогов: ключи `board.dispatch` в en и ru.
- [ ] Реализация.
- [ ] **Проверка:** общие команды для окна; кириллица.
- [ ] **Коммит:** `feat(desktop): show board dispatch state on cards`

### Task 1.10. Форма Delegate (desktop)

**Files:**
- Create: `packages/desktop/src/renderer/board/DelegateDialog.tsx`, `DelegateDialog.test.tsx`
- Modify: `packages/desktop/src/renderer/board/BoardCardView.tsx` (`:99`), `board-send.ts` (общая функция `dialogWorkOf(project, entries, activeKey)` из правила `SendToMenu.tsx:26-34`), `SendToMenu.tsx`, `packages/desktop/src/shared/catalogs/collaboration.ts`

Правила:
- Поля: роль (`roles.list`, `protocol/src/methods.ts:170`; id вида `источник:имя`, включая `parley:<имя>`; по умолчанию `builtin:executor`), провайдер (`providers.list`, только доступные, подходящие роли), работа (`dialogWorkOf`; запрос несёт и путь карточки, и путь работы — `entry.projectPath`), `Own worktree` (только в git-проекте). Модель и усилие не спрашиваются.
- Строка `Parley starts it in 2 minutes. You can still edit or cancel the card.`
- «Delegate»: `ensureId` (`board-actions.ts:20`), затем `board.dispatch.delegate`; конфликт — тост `S.board.changed` и перечитывание (`board-send.ts:75-83`).
- «Входящие»: кнопка выключена, `Move the card to a project first.`; нет провайдера — `No provider is available.`
- Ширина до 360 px; 800×500 в обеих темах.

- [ ] Тесты: «Delegate» зовёт `ensureId`, затем `delegate` с путём карточки и путём работы; работа под путём worktree — путь работы её; «Входящие» — выключена; роль `parley:<имя>` из списка уходит как есть; тесты `SendToMenu` проходят без правок.
- [ ] Реализация.
- [ ] **Проверка:** общие команды для окна; кириллица.
- [ ] **Коммит:** `feat(desktop): delegate a board card to a role`

### Task 1.11. e2e этапа 1 и CHANGELOG

**Files:**
- Create: `packages/desktop/e2e/board-dispatch.spec.ts`
- Modify: `CHANGELOG.md`

Образцы: заглушка CLI и пользовательский провайдер — `packages/desktop/e2e/custom-providers.spec.ts`, `stub-echo-agent.mjs`; запись данных через `@parley/core` — `parley-agent-schedule.spec.ts`.

- [ ] Сценарий: «Delegate…» → отсчёт → «Cancel» → снова «Delegate…» → «Start now» → In progress, `From the board · attempt 1 of 3`, сессия `b-001 · Executor · bd1-1` слева → итог `failed` записан через `@parley/core` → `Waits for you: the session reported failed…`, карточка в In progress → сессия закрыта методом окна → карточка в Backlog, `Failed: the session was closed…` → «Start again» → отсчёт заново.
- [ ] Сценарий бюджета: в карте работы занят `workConcurrent` (запись через `@parley/core`) → «Start now» → карточка остаётся в Backlog с `Waits: the workspace launch budget is full`, сессии нет.
- [ ] Сценарий перезапуска: `waiting` со сроком 40 минут назад записана в базу, хост перезапущен — `Not started: …`, сессии нет.
- [ ] Снимки 800×500 в двух темах: отсчёт, `needs-you`, `failed`, форма.
- [ ] CHANGELOG, `Added`: `Board cards can be delegated to a role: Parley starts the session after a two-minute delay, tracks it, and returns the card with a reason if the session is closed before handing it in.`
- [ ] **Проверка:** e2e запускает проверяющий.
- [ ] **Коммит:** `test(desktop): cover board delegation end to end`

**Приёмка этапа 1** (живой Claude, с согласия человека — расход подписки): Delegate на `Executor` стартует через 2 минуты, исполнитель сдаёт с карточкой — Review; вторая карточка — сессия закрыта, карточка в Backlog с причиной; Mac уснул с ждущей карточкой на час — после пробуждения старта нет. Числа для карточки влияния: старты, причины, попытки из `board_dispatch` и `board_dispatch_starts`.

---

## Этап 2. Delegate на рецепт

Начинается после приёмки этапа 1. База — та же вершина sg-98: функция `createRecipeStarter(deps).start(input)` (`packages/host/src/recipes/start-recipe.ts`, спека sg-98, раздел 3) и поле `origin` должны существовать. Расхождение их входа или кодов с разделом «Интерфейс с sg-98» спеки диспетчера — остановка и сообщение ведущему.

### Task 2.1. Ветка `board` функции запуска рецепта (host) — только старшая модель

Причина: бюджет всей команды до первой сессии и допуск запусков (граница записи).

**Files:**
- Modify: `packages/host/src/recipes/start-recipe.ts`, `start-recipe.test.ts`; `packages/host/src/sessions/sessions-service.ts` (запись `origin: 'board'` при `launchBy: 'board'`, если 1.5 этого не сделала)

Правила (спека диспетчера, «Интерфейс с sg-98»):
- `starter.kind === 'board'`: без проверок роли, глубины, роя и режима; `key` обязателен и по форме `board:<cardId>:<id записи>-<попытка>` (`board:b-012:bd7-1`).
- Бюджет писем (`messages`, `fanout`) ветка `board` не проверяет: приглашения и цель идут от `human`, а такие письма бюджет писем не считает и не блокирует (`core/src/work/resource-policy.ts:493-497` на `be35db986`). Если эти коды всё же пришли, диспетчер читает их как `limit-work` (таблица кодов спеки).
- До первой сессии: работа в архиве — `workspace-archived`; `teamStartFits(resourceStatus(map, limits, now), N, limits.roomConcurrent)` и `recentCreations(map, 'session', now) + N <= limits.workNewSessions` (`core/src/work/resource-policy.ts:219`, `:562`, `:630`), иначе `ResourceDeniedError` соответствующего кода. `N` — строки без живой сессии с этим ключом.
- Сессии — `launchBy: 'board'`, `origin: 'board'`, `recipeStart: { key, row }`, без `requestedBy`; комната — `creator: 'human'`, `ownerId: null`; строка ленты `Started from board card <cardId> with recipe <name>`; цель — письмом ведущему от `human`.
- `free` и `discussion` рецепты для доски разрешены (для сессии их запрещает sg-98).

- [ ] Тест: доска, `plan-build` — 4 сессии с `launchBy`, `origin: 'board'`, `recipeStart`, без `createdBy`; комната `human`/`null`; задачи содержат `brief`.
- [ ] Тест: `workNewSessions` вмещает 3, а команда — 4 — отказ `new-sessions`, ни одной сессии.
- [ ] Тест: работа в архиве — `workspace-archived` до первой сессии.
- [ ] Тест: исчерпан `workMessages` работы — ветка `board` всё равно создаёт комнату и шлёт цель ведущему.
- [ ] Тест: доска запускает `free` рецепт; сессия с той же ролью — отказ (правило sg-98 не тронуто).
- [ ] Тест: сессия с `origin: 'board'` вызывает `start_recipe` — отказ при роли `builtin:planner`.
- [ ] Реализация.
- [ ] **Проверка:** общие команды для host.
- [ ] **Коммит:** `feat(host): start recipe rooms for the board within the workspace budget`

### Task 2.2. Наблюдение за комнатой (host)

**Files:**
- Modify: `packages/host/src/board/observe.ts`, `observe.test.ts`

Правила:
- `runRef` вида `<workId>/r-NN`: `archived` — `isRoomArchived` (как `host/src/methods/backlog.ts:117-119`); `liveLead` — `liveLead(map, room) !== null` (`core/src/work/rooms.ts:130`); `plan` — статус плана комнаты, предложенный (`room.proposal?.plan`) — `proposed`.
- `session` — ведущий; признаки жизни — от любого участника; `held` любого участника — `waitsForHuman`.

- [ ] Тесты: в архиве; ведущего нет; план предложен — аренда не тикает; план отменён.
- [ ] Реализация.
- [ ] **Проверка:** общие команды для host.
- [ ] **Коммит:** `feat(host): observe rooms started from board cards`

### Task 2.3. Старт по рецепту и его восстановление (host) — только старшая модель

Причина: повтор по ключу, частичный сбой, восстановление.

**Files:**
- Modify: `packages/host/src/board/dispatcher.ts`, `dispatcher.test.ts`, `packages/host/src/methods/board-dispatch.ts`, `packages/host/src/host.ts` (тот же экземпляр `RecipeStarter`, что у `/agent/recipes`)

Правила:
- Вход: `projectPath: workProjectPath`, `goal` — заголовок карточки, `brief` — `recipeBrief`, `key` — `recipeKey`, `provider` — из записи.
- Шаги: проверки и предел (как 1.6) → `starting` → карточка перечитывается → `start` → `runRef` → перечитывание карточки и `takeCard` с целью-комнатой → `running`.
- Коды ошибок — по таблице спеки (включая `messages`, `fanout` → `limit-work`). `starting`, `partial`, `provider` — повтор тем же ключом через `BOARD_START_SPACING_MS`, `retries + 1`.
- **Уборка** (спека, «Интерфейс с sg-98»): доска отказывается от старта — проиграно взятие или `retries >= BOARD_RETRIES_MAX` после `partial` / `starting`. До записи итога: закрыть все сессии карты работы с `recipeStart.key === key` (не `closed`), затем отправить в архив комнату с `start.key === key`, если она есть; затем `failed: taken-elsewhere` или `failed: retries-used` с уведомлением. Сбой закрытия — повтор на следующем тике, до `BOARD_RETRIES_MAX`.
- `recover` для `starting` с рецептом: есть комната с этим ключом в архиве (`Room.start.key`, sg-98, 6.1) — `cancelled`, `start` не зовётся; иначе повтор `start` тем же ключом (`existing: true` — та же комната), затем взятие.
- `board.dispatch.delegate` принимает `recipe`; рецепт проверяется по `recipes.list` хоста до записи.

- [ ] Тесты на поддельном `RecipeStarter`: успех — `running` с `runRef` комнаты; `recipe-limit` и `fanout` — `waiting: limit-work`; `recipe-missing` — `failed: recipe-gone`.
- [ ] Тест N3: взятие проиграно — все 4 сессии с ключом закрыты, комната в архиве, затем `failed: taken-elsewhere`; `partial` пять раз с двумя созданными сессиями — обе закрыты, комнаты нет, `failed: retries-used`; ни одна сессия с ключом не осталась открытой.
- [ ] Тесты `recover`: `starting` — `start` с тем же ключом, вторая комната не создана; комната с ключом в архиве — `cancelled`, `start` не зван.
- [ ] Реализация.
- [ ] **Проверка:** общие команды для host.
- [ ] **Коммит:** `feat(host): start recipe rooms from delegated board cards`

### Task 2.4. Рецепт в форме и комната на карточке (desktop)

**Files:**
- Modify: `packages/desktop/src/renderer/board/DelegateDialog.tsx`, `DelegateDialog.test.tsx`, `dispatch-text.ts`, `dispatch-text.test.ts`, `packages/desktop/src/shared/catalogs/collaboration.ts`

Правила:
- `Role` / `Recipe`; рецепты — `recipes.list` (`NewSessionOrRoomDialog.tsx:274`) с составом и статусами; не-`ready` строка — рецепт недоступен с подсказкой.
- Под списком: `The board can start any recipe, including free and discussion rooms: your Delegate is the Go.`
- На карточке: `Waits for you: the room plan` (кнопка открывает комнату); `Failed: the room was archived`; `Waits for you: the room has no live lead`; `Waits for you: the room plan was cancelled`.

- [ ] Тесты: рецепт уходит как `{ kind: 'recipe', recipeId }`; `role-missing` — недоступен; строка про `free` и `discussion` видна; строки комнаты.
- [ ] Реализация.
- [ ] **Проверка:** общие команды для окна; кириллица.
- [ ] **Коммит:** `feat(desktop): delegate a board card to a recipe`

### Task 2.5. e2e этапа 2 и CHANGELOG

**Files:**
- Modify: `packages/desktop/e2e/board-dispatch.spec.ts`, `CHANGELOG.md`

- [ ] Сценарий: Delegate на `builtin:review` провайдером-заглушкой → «Start now» → комната, первая строка ленты `Started from board card b-001 with recipe …`, карточка с целью-комнатой → комната в архив → карточка в Backlog, `Failed: the room was archived`.
- [ ] Снимки 800×500 в двух темах.
- [ ] CHANGELOG, `Added`: `Board cards can also be delegated to a recipe: Parley starts the room after the same delay, and the room's plan still waits for your acceptance.`
- [ ] **Проверка:** e2e запускает проверяющий.
- [ ] **Коммит:** `test(desktop): cover recipe delegation from the board`

**Приёмка этапа 2:** на живом Claude `builtin:plan-build` с карточки — комната, план ждёт человека (`Waits for you: the room plan`), принят, ведущий сдаёт с карточкой — Review.

---

## Этап 3. Правила колонок In progress и Review

Начинается после ответа человека на В3 (спека).

### Task 3.1. Таблица и чистые правила (core, host)

**Files:**
- Modify: `packages/core/src/work/db.ts` (схема `board_rules`, новый шаг по правилу Global Constraints), `packages/core/src/work/board-dispatch.ts`, `board-dispatch.test.ts`, `packages/host/src/board/dispatch-store.ts` (выполнить схему при открытии), тесты

**Interfaces — Produces:**
```sql
CREATE TABLE IF NOT EXISTS board_rules (
  project_path TEXT NOT NULL, column_key TEXT NOT NULL, target_json TEXT NOT NULL, provider TEXT NOT NULL,
  prompt TEXT NOT NULL, worktree INTEGER NOT NULL, updated_at TEXT NOT NULL, PRIMARY KEY (project_path, column_key)
);
```
```ts
export type RuleColumn = 'in-progress' | 'review';
export interface ColumnRule { column: RuleColumn; target: DispatchTarget; provider: string; prompt: string; worktree: boolean }
export const RULE_PROMPT_MAX = 4096;
export function ruleOnMove(rule: ColumnRule | null, move: { from: BacklogState; to: BacklogState; by: 'human' | 'agent' }):
  { start: true } | { start: false; offer: boolean };
export function reviewTask(card: CardText, prompt: string, handedIn: { label: string; summary: string } | null): string;
```

Правила: ход агента никогда не даёт `start` (только `offer`); `reviewTask` — текст правила, `boardCardMessage`, `Handed in by <label>: <первые 2000 знаков отчёта>`, всего до 8000 знаков.

- [ ] Тесты: ход агента — `start: false, offer: true`; ход человека с правилом — `start`; без правила — ничего; обрезка `reviewTask`.
- [ ] Реализация.
- [ ] **Проверка:** общие команды для core и host.
- [ ] **Коммит:** `feat(core): add board column rules`

### Task 3.2. Правила в диспетчере и методы (protocol, host) — только старшая модель

Причина: граница «нет цепочек» (Review Focus 9).

**Files:**
- Modify: `packages/protocol/src/board-dispatch.ts` (`board.rules.get`, `board.rules.set`, `board.dispatch.startRule`), `packages/host/src/methods/board-dispatch.ts`, `packages/host/src/methods/backlog.ts` (`backlog.move` человеком в Review → `dispatcher.ruleEntered`), `packages/host/src/board/dispatcher.ts`, тесты рядом

Правила:
- Правило Review стартует только из `backlog.move` (`host/src/methods/backlog.ts:201-202`) и из `board.dispatch.startRule` (кнопка). Review, замеченный наблюдением (отчёт агента), ничего не стартует.
- Запись `rule:review`: шаг взятия пропускается, `taken` не меняется; задача — `reviewTask` с отчётом сессии из `taken`; смерть проверяющего карточку не двигает (1.1, `returnCard: false`); `done` — по итогу `done` проверяющего.
- Правило In progress — `delegate` с целью и текстом правила (`prompt` дописывается к `startText`).
- Карточка ушла из колонки правила до старта — `cardChanged` снимает запись.

- [ ] Тесты: «Move to Review» при правиле — `waiting` с `rule:review`; Review от записи `report` в обход методов — записи нет; `startRule` — запись есть; карточка вернулась до срока — `cancelled`; проверяющий стартует без смены `taken`; его закрытие — карточка остаётся в Review.
- [ ] Реализация.
- [ ] **Проверка:** общие команды для protocol, host.
- [ ] **Коммит:** `feat(host): start column rules on the person's moves only`

### Task 3.3. Правила в окне (desktop)

**Files:**
- Modify: `packages/desktop/src/renderer/board/BoardColumn.tsx`, `BoardView.tsx` (`:131-143`), `BoardCardView.tsx`, `packages/desktop/src/renderer/layout/dnd.ts`, `packages/desktop/src/shared/catalogs/collaboration.ts`
- Create: `packages/desktop/src/renderer/board/ColumnRuleDialog.tsx`, тесты рядом

Правила: чип `Rule: <роль>` и `Column rule…` только у In progress и Review; In progress с правилом — цель перетаскивания карточек Backlog; карточка Review, пришедшая отчётом агента, при правиле — `Start Reviewer`; смерть проверяющего — строка `Review run failed: …` под карточкой Review.

- [ ] Тесты: чип и меню только у двух колонок; бросок на In progress с правилом — `delegate`; без правила бросок не принимается; `Start Reviewer` — `startRule`.
- [ ] Реализация.
- [ ] **Проверка:** общие команды для окна; кириллица.
- [ ] **Коммит:** `feat(desktop): set column rules on the board`

### Task 3.4. e2e этапа 3 и CHANGELOG

**Files:**
- Modify: `packages/desktop/e2e/board-dispatch.spec.ts`, `CHANGELOG.md`

- [ ] Сценарий: правило Review → «Move to Review» → отсчёт → «Cancel»; Review записан через `@parley/core` (как `report`) → отсчёта нет, есть `Start Reviewer` → нажатие → отсчёт.
- [ ] Снимки 800×500 в двух темах.
- [ ] CHANGELOG, `Added`: `The In progress and Review columns can carry a rule: a card you move there starts a session with the rule's role; a card an agent hands in only offers the start.`
- [ ] **Проверка:** e2e запускает проверяющий.
- [ ] **Коммит:** `test(desktop): cover board column rules end to end`

**Приёмка этапа 3:** на живом Claude правило Review запускает проверяющего по ходу человека; отчёт исполнителя с карточкой даёт кнопку, а не старт.

---

## Этап 4 (только при ответе «да» на В3). Таймер создаёт карточку

Не планируется без ответа человека. Форма, если «да»: вид расписания `card` в существующем планировщике агентов (`host/src/parley-agents/scheduler.ts`, `schedule-rules.ts`): тик только создаёт карточку с Delegate через `board.dispatch.delegate`; интервал от 1 дня; в форме подтверждение `Start without me`; пауза после первой неудачи старта. Три задачи: правила и хранилище вида `card` (host), ветка тика (host, только старшая модель), форма (desktop) и e2e.

## Not verified

- Раздел 3 и п. 5.1 sg-98 сверены с её ревизией (файл от 2026-12-07 23:17): распределение работ, `launchBy`, `origin: 'board'`, ключ `board:<cardId>:<dispatchRowId>-<attempt>` совпадают с этим планом. Код sg-98 ещё не написан; задача 1.5 проверяет поле первым шагом.
- Что `create` хранит задачу в строке сессии без изменений (`sessions-service.ts:2111` на `be35db986` её передаёт; нормализация не прослежена): на этом держится поиск записи в `recover`.
- Не меняется ли активность простаивающей сессии сама по себе: если меняется, аренда не истечёт.
- Номер миграции нужно сверить заново при встрече ветки с master: невлитые ветки телефона (`parley/w-0054/s-485…s-615`) и агентов добавляют свои шаги; страховка `CREATE TABLE IF NOT EXISTS` от этого не освобождает.
- Как хост выбирает модель и усилие по роли без них: прослежено только, что `create` берёт переданное (`sessions-service.ts:2066-2071`).
- Как `sessions.close` закрывает `pending`-сессию без процесса — без писем ли; на этом держатся шаги 3–7 задачи 1.6.
- Что в базе писем есть дешёвый запрос «последнее письмо от сессии» для признаков жизни: образец вызова (`tools.ts:1107`) фильтрует по `from`, индекс отправителя есть (`db.ts:525-527`), но время запроса на большой работе не мерилось.
- В e2e нет способа сдать настоящий `report` с `backlog`: сценарии пишут итог и Review через `@parley/core`. Сквозного теста доски проекта на `760d4dfc3` нет: задача 1.11 первая.
- Может ли помощник острова в автономном режиме звать `backlog.move`: на `760d4dfc3` нет.
- Числа пределов не замерены; живых прогонов на настоящем CLI не было.
