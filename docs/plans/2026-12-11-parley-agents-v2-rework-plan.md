# План доводки этапов 6–10 агентов Parley v2

- Дата: 2026-12-11. Ведущий — сессия s-986 (Claude Opus).
- Основание: ревью `docs/audits/2026-12-11/agents-v2-6-10-review.md` (дальше — «ревью»), план
  `docs/plans/2026-12-08-parley-agents-v2-plan.md` (дальше — «план v2», лежит в `.worktrees/parley-agents-v2`).
- Где: рабочая копия `.worktrees/parley-agents-v2-11`, ветка `feat/parley-agents-v2-11-own`, от `05d3bab1b`. Все задачи
  коммитят сюда по очереди. Зависимости уже поставлены (`pnpm install` сделан ведущим).
- Этап 11 (режим `own`) этот план не трогает: он ждёт решения человека по 11.0 (ревью, раздел «11.0»).

## Общие правила

Действуют общие правила плана v2 (строки 27–39), с уточнениями:

1. Одна задача — одна сессия, порядок строгий: Д1 → Д2 → Д3 → Д4 → Д5 → Д6. Задачу не расширять; замеченное вне
   задачи — в отчёт.
2. Тесты **запускать обязательно**: свой пакет целиком (`pnpm --filter @parley/<пакет> test`) и `pnpm lint` перед
   коммитом. Чистое окружение: `unset $(env | grep -E '^(PARLEY_|HARNAS_|CLAUDE_|SLASH_)' | cut -d= -f1)`. Если пакет
   зависит от сборки соседних — `pnpm build` сначала. Отложить проверки нельзя.
3. Запрещено: `git stash` без имени, `git reset`, `git commit --amend`, `git rebase`, `git clean`, `git add -A`,
   `git commit -a`, push; трогать `.gate-runs/` (там одноразовые ключи fixtures), основную рабочую копию, другие
   worktree, `~/.parley`, запущенный Parley. Индексировать только свои файлы по пути.
4. Коммиты по-английски, `type(scope): subject`, тело 2–4 строки, строка `Co-Authored-By` своей модели.
5. Тест, который падает, чинится по смыслу приёмки плана v2: сначала выяснить, прав код или тест; приёмку не ослаблять.
6. Отчёт — `report(done)` до 15 строк: коммит, проверки с числами (было/стало), что сделано не по задаче и почему.

## Д1. Миграции и хранилища (core, host) — младшая модель

- Файлы: `core/src/work/db.ts` (шаги 19–22, `:440-488`), `core/src/work/db.test.ts`,
  `core/src/parley-agents/run-steps.ts`, `host/src/host.ts` (`:636`, создание журнала шагов),
  `host/src/parley-agents/schedules.ts` (открытие хранилища), тесты рядом.
- Что:
  - Шаг 22 идемпотентен: каждый `ADD COLUMN` — только если столбца нет (`PRAGMA table_info`, как шаги 19 и 20).
  - SQL таблицы `agent_run_steps` — одна константа для шага 21 и для открытия хранилища шагов; хранилище при
    открытии выполняет `CREATE TABLE IF NOT EXISTS`. Хранилище расписаний при открытии досоздаёт столбцы шага 22 тем
    же помощником (правило 8 плана v2, образец `host/src/board/dispatch-store.ts:158-167`).
  - Сбой создания журнала шагов в `startHost` не роняет хост: строка в журнал хоста и журнал-заглушка.
  - `db.test.ts`: починить «шаг 22 …» (`open is not defined` — взять помощник файла), «шаг 17 …» (проверять только
    объекты шага 17). Добавить: свежая база содержит `draft_text`; база 0.43 (схема 18) со строками в `agent_runs`,
    `agent_schedules`, `board_dispatch` → последняя схема: строки целы, `kind='timer'`, `work_id` NULL,
    `every_minutes` прежний; повтор шагов 19–22 на готовой базе не падает.
- Приёмка: `pnpm --filter @parley/core test` и `pnpm --filter @parley/host test` без новых падений, пять падений
  `db.test` из ревью исправлены; тест: база с `user_version = 22` без таблицы `agent_run_steps` — хост и хранилище
  открываются, шаг пишется.

## Д2. Диспетчер, правила, расписания (host) — **старшая модель**

Причина: конкурентность тика и диспетчера, порядок событий доски, единственный запуск полной сессии без человека
(задачи 7.2, 10.2, 10.4 плана v2 помечены как задачи старшей модели).

- Файлы: `host/src/board/dispatcher.ts`, `host/src/methods/backlog.ts` (`:168-174`, `:213-214`),
  `host/src/methods/parley-agents.ts`, `host/src/parley-agents/scheduler.ts`, `host/src/parley-agents/run-endpoint.ts`,
  тесты рядом (`dispatcher.test.ts`, `dispatch-store.test.ts`, `methods/parley-agents.test.ts`,
  `methods/board-dispatch.test.ts`, `scheduler.test.ts`).
- Что:
  1. **Дефект e2e**: Run агента `session` из вкладки Agents создаёт карточку, но запись остаётся `waiting` со строкой
     «Starts in 0:00» дольше 30 с (`desktop/e2e/parley-agents.spec.ts:357`). Найти причину (журнал хоста e2e,
     `startDue`/`tryStart`, `start: 'now'`, `arm(0)`), исправить, закрепить юнит-тестом, который без исправления
     падает.
  2. `backlog.move`: сбой `startRule` после записи хода не меняет ответ метода; `notify`/`cardChanged` вызываются;
     причина — строка в журнал хоста и запись правила/уведомление по образцу прочих сбоев диспетчера.
  3. Тик расписания агента `session` не проходит через `checkAgentRun` (правило «один живой Run на агента» — только для
     триггера `run`); живой ручной Run того же агента не ставит расписание на паузу. Тест.
  4. Правило колонки находится по всем путям проекта (как у доски), проверка «одно правило на колонку» — тоже.
     Тест на проект с псевдонимом.
  5. Снятие с паузы `agent-changed` у таймера `session` принимает новый файл после перепроверки режима,
     `agentModes`, частоты — как у `reads` и как обещает текст паузы.
  6. Шаги «limit» не растут без предела: после первого шага «limit» подряд идущие отказы по пределу новых шагов не
     пишут (граница `reads` 9.2 не меняется: порядок проверок маршрута, 401/403 без шагов).
  7. Тесты из ревью: `dispatcher.test` «Schedule сохраняет ссылку …» (без ручного `ADD COLUMN name`, с
     `updated_at`), `dispatch-store.test` «repairs …» (снять индекс `board_dispatch_schedule` перед `DROP COLUMN`),
     `parley-agents.test` «лимит 20 …» (довести расписание до проверки предела).
- Приёмка: `pnpm --filter @parley/host test` — падают только `providers.test` ×2, если падают и на базе
  `abe49f407` (проверить и записать в отчёт); e2e `parley-agents.spec.ts:357` проходит; новые тесты на пункты 1–6.

## Д3. Тексты хоста (host, core) — младшая модель

- Файлы: `host/src/host-text.ts` (EN и RU), `host/src/methods/parley-agents.ts` (`:93`, `:278`, `:426`, `:558`),
  `host/src/methods/board-dispatch.ts` (`:85`), `host/src/board/dispatcher.ts` (`:318-320`, `:1177`, `:1271`),
  `host/src/parley-agents/agent-modes.ts` (`:58`), тесты; номера строк — по `05d3bab1b`, после Д2 сверить по тексту.
- Что: все строки отказов и подсказок этих мест — ключи `host-text.ts` на двух языках; отказ второго Run — по плану v2
  7.2: «<Agent> is already working on <card>» с номером карточки; отказ роли — человеческий текст причины вместо
  кода `role-permissions-unavailable`; метка `(draft)` — ключ текста.
- Приёмка: страж `host: english-text` проходит; тесты на RU-тексты новых ключей; `pnpm --filter @parley/host test`
  без новых падений.

## Д4. Окно (desktop) и CHANGELOG — младшая модель

- Файлы: `desktop/src/renderer/board/CardDialog.tsx`, `CardDialog.test.tsx`, `BoardSync.tsx`,
  `desktop/src/renderer/parley-agents/{AgentAvatar,AgentForm,AgentStart,AgentGallery,AgentsView.test,ScheduleForm.test,ScheduleList,ScheduleList.test}.tsx`,
  `desktop/src/shared/catalogs/collaboration.ts`, `core/src/work/agent-builder-skill.test.ts`,
  `host/src/parley-agents/scheduler.test.ts` (только lint), `CHANGELOG.md`.
- Что:
  1. `pnpm lint` чистый (4 файла из ревью).
  2. Цвета агента — буквальные имена `var(--agent-colour-N)` через таблицу, `tokens.test` проходит.
  3. `CardDialog`: закрытие кликом мимо — выяснить, код или тест, и исправить; «Change agent» на `running`/`needs-you`
     спрашивает, как Stop («The session stops; the card goes back to Backlog»), закрывает сессию записи
     (`sessions.close`) и только потом назначает нового агента. Тест на оба состояния.
  4. `ScheduleForm.test`, `ScheduleList.test`: привести к форме 10.5; пункт приёмки 10.5 «Run now таймера `session`
     передаёт `workId` и открывает карточку через уведомление» должен проходить на коде, не на ослабленном тесте.
  5. `AgentGallery`: строка расписания — `scheduleWhenText` (правило колонки, «Weekdays 9:00»), тест.
  6. `BoardSync`: на `agents.changed { what: 'agents' }` перечитать `board.dispatch.list`, тест.
  7. Текст причины пропуска `previous-card-open` (EN и RU, `runs.reasons`).
  8. `CHANGELOG.md`: без кириллицы (пример имени — только транслит `revyuer-koda.md`), `release-docs.test` проходит.
- Приёмка: `pnpm --filter @parley/desktop test` и `pnpm lint` без падений, кроме не относящихся к этапам (назвать).

## Д5. e2e и картинки — младшая модель

- Файлы: `desktop/e2e/parley-agents.spec.ts`, `parley-agent-run.spec.ts`, `parley-agent-schedule.spec.ts`,
  `docs/audits/2026-12-11/agents-v2-{7,8,9,10}/`.
- Что: обновить устаревшие проверки (пять примеров с Code reviewer после 7.10; расписания — в разделе Schedules,
  форма 10.5 без `Unit`); выяснить, почему в форме New schedule нет агента «Release reviewer» (`:163`), и исправить
  код, если дефект в коде (тогда — отдельным коммитом и тестом); все три спеки проходят; картинки этапов 7–10 в обеих
  темах скопировать в `docs/audits/2026-12-11/agents-v2-<этап>/`. Запуск — только
  `pnpm --filter @parley/desktop exec playwright test e2e/<спека>.ts`, настоящий CLI не запускается.
- Приёмка: три спеки — все тесты проходят; список скопированных картинок в отчёте; ведущий смотрит картинки сам.

## Д6. Независимая проверка — проверяющий (младшая модель, роль verifier)

- Что: правило 10 плана v2 на вершине после Д5: `pnpm build`, `pnpm typecheck`, `pnpm lint`,
  `pnpm -r --workspace-concurrency=1 --no-bail run test --retry=1`, стражи, три спеки e2e; сверка каждого пункта ревью
  «важно» — исправлен / нет, с тестом; ничего не исправлять.
- Приёмка: отчёт PASS / FAIL / NOT VERIFIED по пунктам; вердикт ведущему.

## Поставка

Ветки этапов сложены друг на друга, тесты ранних этапов ломаются миграцией этапа 10, поэтому отдельные PR на этап
потребовали бы своих правок в каждой ветке. Предложение ведущего: один PR «Parley agents v2, stages 6–10» с вершины после
Д6 с карточкой влияния (PARLEY.md). Push и PR — только по слову человека.
