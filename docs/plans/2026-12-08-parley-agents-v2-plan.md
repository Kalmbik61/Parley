# План: агенты Parley v2

- Дата: 2026-12-08
- Спека: `docs/specs/2026-12-08-parley-agents-v2-design.md` (дальше — «спека», решения Р1–Р15)
- Макеты: `docs/design/2026-12-08-parley-agents-v2/index.html`, `shots/*.png`
- Решения человека: Д1 да, Д2 планировать сразу, Д3 да, Д4 нет (спека, шапка)
- База: master после PR #299 (этап 5). Этапы v2 нумеруются дальше этапов v1: 6–11.
- Заменяет этап 3 плана диспетчера (`docs/plans/2026-12-07-board-dispatcher-plan.md`, задачи 3.1–3.4, правила колонок): его делает этап 10 (Д3), правила и тесты задач 3.1–3.3 переносятся туда.
- Проверка плана: два независимых критика на старшей модели, 2026-12-08; их замечания внесены.
- Дополнительная сверка с макетами и кодом 2026-12-09: явно закрыты `workId` расписания, история записей диспетчера, Run now у таймера и Run агента `own` из галереи.

## Порядок и зависимости

| Этап | Что появляется у человека | Зависит от | Задач |
|---|---|---|---|
| 6 | Галерея агентов, форма без имени файла, цвет, примеры (только режим `reads`) | — | 9 |
| 7 | Режим `session` на любом провайдере: Run и Assign через карточку; агент и его ход на карточке | 6 | 11 |
| 8 | «Describe it» и «Try it» | 7 (общий контракт `agents.runNow`) | 5 |
| 9 | Runs: живые шаги, Stop, фильтры; живой статус в галерее; счётчики слева | 7 | 6 |
| 10 | Расписания по времени дня, история; расписания агентов `session`; правило колонки | 7 | 7 |
| 11 | Режим `own`: Claude (Codex — после его проверки) в отдельной копии, итог — ветка | 7 | 7 |

Каждый режим включается в конце своего этапа: хост отдаёт список готовых режимов `modesReady` (этап 6 — `reads`, этап 7 добавляет `session`, этап 11 — `own`), окно показывает только их, а хост отказывает запуску и расписанию неготового режима. Так master между этапами не показывает того, что ещё не работает.

Pull request — на этап, описание с карточкой влияния (PARLEY.md). Этапы 8, 9, 10, 11 после 7 можно вести параллельно в разных worktree, кроме задач, меняющих одни и те же файлы: ведущий сверяет списки файлов перед выдачей.

## Общие правила (для каждой задачи)

1. **Кто делает.** Исполнитель — младшая модель (Sonnet) в сессии Parley, одна задача за раз, по брифу ведущего в `.omc/reviews/2026-12-XX-v2-task-N.M-brief.md` с выдержками кода, которые задача трогает. Задачи с пометкой **старшая модель** (граница записи, безопасность, конкурентность, восстановление) делает старшая модель; ведущий называет причину в комнате до передачи (PARLEY.md — правила команды Parley в корне основной рабочей копии, в git не входят).
2. **Где.** Своя рабочая копия на этап: `.worktrees/parley-agents-v2-<этап>`, ветка `feat/parley-agents-v2-<этап>-<слово>` от master. `pnpm install` — один раз ведущим.
3. **Чистое окружение** для каждого запуска тестов: `unset $(env | grep -E '^(PARLEY_|HARNAS_|CLAUDE_|SLASH_)' | cut -d= -f1)`.
4. **Запрещено:** `git stash` без имени, `git reset`, `git commit --amend`, `git rebase`, `git clean`, `git add -A`, `git commit -a`, push; трогать основную рабочую копию, другие worktree, `~/.parley`, запущенный Parley, `/Applications/Parley.app`. Команду, которую отказала проверка разрешений, не обходить — писать в отчёт.
5. **Язык.** По-английски: сообщения коммитов (`type(scope): subject`, тело 2–4 строки, своя строка `Co-Authored-By`), записи `CHANGELOG.md`, заголовки и описания pull request, имена веток (AGENTS.md). Индексировать только свои файлы по пути.
6. **Строки окна** — в каталоге `desktop/src/shared/catalogs/collaboration.ts` (EN и RU), проверка `locale-catalogs.test.ts`. Строки хоста — `host/src/host-text.ts` (EN и RU), проверка `english-text.test.ts`.
7. **Протокол.** Новые методы — схема zod в `protocol/src`, регистрация в `methods.ts`. Телефону они закрыты: `agents.*` и `board.dispatch.*` уже в `REMOTE_FORBIDDEN` (`protocol/src/remote/allowlist.ts:169`, `:178`), новые методы — под теми же префиксами. Окно проверяет `methods.has('<метод>')`.
8. **База.** Номер миграции выдаёт ведущий при выдаче задачи, по порядку задач 7.1, 8.1, 9.1, 10.1, 11.4 от первого свободного номера master; этап, который вливается позже соседа, перенумеровывает свой шаг перед влитием; при открытии хранилище само делает `CREATE TABLE IF NOT EXISTS` и проверяет столбцы (образцы: `host/src/board/dispatch-store.ts:158-159`, `core/src/work/db.ts:367-374`). Тест миграции на пустой базе и на базе 0.43.
9. **Тесты.** vitest в своём пакете; новые функции — с тестами на краевые случаи из «Приёмки». e2e — Playwright Electron, только спека своего этапа, окно 800×500, светлая и тёмная тема, **никогда не запускает настоящий CLI** (заглушка, как `desktop/e2e/parley-agents.spec.ts`; бинарь Claude подменяется `PARLEY_CLAUDE_BIN`, образец `core/src/cli-work.test.ts:46`). Картинки e2e исполнитель копирует руками из `test-results/` в `docs/audits/<дата>/agents-v2-<этап>/`.
10. **Проверка этапа.** После последней задачи — отдельная сессия-проверяющий (младшая модель, роль verifier): `pnpm build`, `pnpm typecheck`, `pnpm lint`, `pnpm -r --workspace-concurrency=1 --no-bail run test --retry=1`, стражи (`core: english-text, tools-size, guidance, frame-check`; `host: english-text`; `desktop: locale-catalogs`; `remote: frame-boundary`), e2e этапа, описание картинок. Ведущий читает картинки сам и выносит вердикт; задачи старшей модели проверяет ещё и критик на старшей модели.
11. **Отчёт исполнителя** — `report` до 15 строк: коммит, проверки с числами, что сделано не по брифу и почему, что выглядит неверно.

---

## Этап 6. Агент: режим, цвет, имя без файла; галерея и форма

Цель: макеты 1, 2, 3 для агентов `reads`; формат файла и протокол уже знают три режима.

### 6.1 Файл агента: `mode`, `color`, `provider` во всех путях записи (core, protocol, host)

- Файлы: `core/src/parley-agents/file.ts` (пределы `:4-11`, `parseAgentFile` `:51-77`, `agentFileText` `:83-87`), `core/src/parley-agents/catalog.ts`, `protocol/src/parley-agents.ts` (`agents.save` `:13-20`, `agents.acceptProposal` `:24-33`, виды `AgentSummary`/`AgentDetail` `:55-143`), `host/src/methods/parley-agents.ts` (`summary` `:26-28`, `writeAgent` `:105-134`, `acceptProposal` `:155-158`, `get`), тесты рядом.
- Что: разбор принимает `mode` (`reads|session|own`), `color` (`clay|olive|slate|plum|ochre|teal`), `provider` (строка 1–64 знака без перевода строки). Нет ключа — `reads`, цвет `agentColor(stem)` по хешу, провайдера нет. Неизвестный провайдер файл не портит. Запись пишет ключ, только если он отличается от умолчания. `tools` для `session`/`own` принимается и не используется. `AgentSummary` и `AgentDetail` получают `mode`, `color`, `provider?`. `agents.save`, `writeAgent` и правка в `acceptProposal` принимают и пишут три ключа.
- Приёмка: файл v1 разбирается в `reads` с тем же хешем, что сегодня; неизвестный `mode` или `color` — неверный файл с причиной; круг `agentFileText` → `parseAgentFile` сохраняет агента во всех трёх режимах; агент `reads` без цвета и провайдера пишется байт в байт как в v1; правка агента `session` через `agents.save` оставляет `mode: session` в файле.

### 6.2 Имя файла из имени агента (core, host, protocol)

- Файлы: новый `core/src/parley-agents/stem.ts`; `host/src/methods/parley-agents.ts` (`writeAgent` `:105-134`, `acceptProposal`); `protocol/src/parley-agents.ts`; тесты.
- Что: `agentStemFromName(name, taken: Set<string>)`: латиница в нижнем регистре и цифры, кириллица по ГОСТ 7.79-2000 Б без диакритики (`щ→shh`, `ж→zh`, `х→x`, `ц→cz`, `ч→ch`, `ш→sh`, `ю→yu`, `я→ya`, `ё→yo`, `й→j`, `ъ`/`ь`→пусто, `ы→y`, `э→e`), прочее — `-`; дефисы сжимаются и обрезаются по краям; пусто — `agent`; занято — `-2`…`-99`, основа обрезается, чтобы с суффиксом влезть в 64; дальше — ошибка `agentStemExhausted`. Новый метод `agents.create { name, description?, mode, color?, provider?, tools, instructions }` → `{ stem }`: хост выводит `stem` по текущему каталогу и пишет через `link()` без замены; гонка — следующий суффикс, не больше трёх попыток. Пустое `description` — первая строка инструкции до 300 знаков. `agents.acceptProposal`: ответ `exists` заменяется выбором следующего свободного `stem` по имени предложения.
- Приёмка: «Commit watcher» → `commit-watcher`; «Ревьюер кода» → `revyuer-koda`; «🙂» → `agent`; второй «Commit watcher» → `commit-watcher-2`; имя из 70 латинских букв с занятой основой → 64 знака с `-2`; правка имени `stem` не меняет; предложение с занятым `stem` принимается под `<stem>-2`.

### 6.3 Режимы у провайдеров и готовые режимы (core, host, protocol)

- Файлы: новый `core/src/parley-agents/modes.ts`; `core/src/providers.ts` (`agentRunBlock` `:843-855`); `core/src/work/agents.ts` (`assertRoleDelivery` `:226-237`); `host/src/parley-agents/run-ready.ts` (`:51-57`); `host/src/methods/providers.ts` (`:212-219`); `host/src/methods/parley-agents.ts` (`checkRunTarget` `:203-218`, `runNow` `:227-236`, сохранение расписания); `protocol`.
- Что: `AGENT_MODES_READY = ['reads']` (этапы 7 и 11 дописывают). `providers.list` получает у каждой строки `agentModes: { reads, session, own }`, где каждое — `{ ok: true } | { ok: false, reason }`: `reads` — как сегодня `agentRunBlock`; `session` — `assertRoleDelivery(entry, <выбор роли источника parley>)` без исключения плюс готовность провайдера; `own` — `ok: false`, причина «Works on its own needs a check of <Provider> first». `agents.list` отдаёт `modesReady`. Хост отказывает `agents.runNow` и сохранению расписания для агента неготового режима (текст «This agent's mode comes with a later update»). Тексты — в `host-text.ts`. Поле `agentRuns` остаётся до этапа 10 (его читает форма расписания).
- Приёмка: тест на таблицу провайдеров (claude, glm, свой на CLI Claude, codex, qwen, opencode, grok, kimi, своя команда без `--append-system-prompt`) × три режима: kimi и своя команда — `session: ok: false` с причиной; запуск агента `session` в этапе 6 — отказ.

### 6.4 Примеры агентов в подпути без Node (core)

- Файлы: новый `core/src/parley-agents/templates.ts` (без импортов Node и без `file.ts`), `core/package.json` (подпуть `./parley-agent-templates`), тест `templates.test.ts`.
- Что: шесть примеров из Р14: `{ id, name, description, mode, color, tools, instructions }`, английский текст, узкие инструкции в стиле скилла `parley-agent-builder` (что смотреть, что считать находкой, что сказать, когда находок нет). Code reviewer — `session`, «do not edit files»; Bug fixer — `own`.
- Приёмка: тест проводит каждый пример через `agentFileText` и `parseAgentFile`; подпуть собирается и импортируется из окна (`desktop` typecheck); стражи английского текста проходят.

### 6.5 Вкладка Agents: разделы и галерея (desktop)

- Файлы: `desktop/src/renderer/parley-agents/AgentsView.tsx`, новые `AgentGallery.tsx`, `AgentCard.tsx`, `AgentAvatar.tsx`; `RunsList.tsx`, `ScheduleList.tsx` (переезжают в разделы без изменения поведения); `agents-store.ts`; каталог.
- Что: заголовок «Agents» с переключателем Agents / Runs / Schedules (раздел помнится, как другие вкладки), кнопка «New agent». Галерея — три колонки (две при ширине < 900): значок с буквами и цветом, имя, описание (две строки), фишки режима и провайдера, строка расписания из `agents.schedules` (как сегодня, «Every 30 min»), кнопки Run и Schedule. Неверные файлы — строкой с причиной под галереей. Строка `Folder: …` удаляется.
- Приёмка: тесты RTL: пустое состояние (плитка New agent и строка «No agents yet. Start from an example.»), карточка агента со всеми полями, неверный файл, переключение разделов.

### 6.6 Галерея: фильтры, поиск, меню, предложения (desktop)

- Файлы: `AgentGallery.tsx`, `AgentCard.tsx`, `ProposalStrip.tsx` (новый), каталог.
- Что: фильтры All и Scheduled со счётчиками (Working и Waits for you — этап 9), поиск по имени и описанию, меню ⋯ (Edit, Duplicate — форма с копией и именем «<name> copy», Delete с подтверждением). Предложения этапа 5 — по строке: кто предложил, Review (открывает форму предложения), Dismiss.
- Приёмка: тесты RTL на фильтр, поиск, Duplicate, Delete, строку предложения.

### 6.7 Создание: экран начала (desktop)

- Файлы: новый `AgentStart.tsx`, `AgentsView.tsx`, каталог.
- Что: «New agent» открывает экран начала (макет 2): сетка примеров из `@parley/core/parley-agent-templates`, только режимы из `modesReady`; «Blank agent». Блок «Describe it» появится в 8.3.
- Приёмка: тесты RTL: пример `own` не показан при `modesReady = ['reads']`; клик по примеру открывает форму с его полями.

### 6.8 Создание: форма без имени файла (desktop)

- Файлы: `AgentForm.tsx` (поле «File name» `:180-182` и Rename `:151`, `:224` удаляются), `agent-draft.ts`, каталог.
- Что: форма по макету 3: имя и шесть цветов; карточки режима — только из `modesReady` (один режим — карточки не показываются); инструкция со счётчиком и подсказкой; «What it may read» только для `reads`; «Runs on» — провайдеры, где выбранный режим `ok`, внизу строка-объяснение для остальных (макет 7); «Description (optional)»; «Advanced» со строкой `Stored in ~/.parley/agents/<stem>.md` (для нового — «after you save»). Создание — `agents.create`, правка — `agents.save` с тремя ключами, предложение — `agents.acceptProposal` с правкой.
- Приёмка: тесты RTL: имя кириллицей сохраняется; переключение режима прячет «What it may read» и меняет список провайдеров; пример заполняет форму; Save выключен только при пустом имени или инструкции; правка агента не меняет его режим и цвет.

### 6.9 e2e, картинки, CHANGELOG

- Файлы: `desktop/e2e/parley-agents.spec.ts` (новый тест рядом с прежними), `docs/audits/<дата>/agents-v2-6/`, `CHANGELOG.md` (`## Unreleased`).
- Что: агент из примера, агент с нуля с именем кириллицей; галерея показывает обоих; правка меняет имя, файл остаётся прежним. Картинки: галерея, начало, форма — в обеих темах.
- Приёмка: спека проходит; в доме e2e файлы `commit-watcher.md` и в транслите.

---

## Этап 7. Режим `session`: запуск через карточку, агент на карточке

### 7.1 Триггеры `run` и `schedule` у записи диспетчера (core, host, protocol)

- Файлы: `core/src/work/board-dispatch.ts` (типы `:28-69`, `startText` `:96`, `runVerdict` `:167-216`), `core/src/work/db.ts` (`:312-325`), `host/src/board/dispatch-store.ts`, `host/src/board/dispatcher.ts` (`delegate` `:1162-1195`), `protocol/src/board-dispatch.ts`.
- Что: триггеры `run` и `schedule` рядом с `delegate`; столбец `schedule_id` (миграция); `delegate` принимает `start: 'now' | 'countdown'` (по умолчанию `countdown`). Вердикт для `run`/`schedule` — как для `delegate`. `startText` перестаёт говорить «the person's Delegate» для этих триггеров. Подписи истории: «Started from the Agents tab», «Started by the schedule <name>».
- Приёмка: тесты вердикта на три триггера; миграция на пустой базе и на базе 0.43.

### 7.2 Run агента `session` создаёт карточку (host, protocol) — **старшая модель** (две записи без общей транзакции, старт «сейчас» и откат: порядок шагов и гонки, как задача 1.6 плана диспетчера)

- Файлы: `host/src/methods/parley-agents.ts` (`checkRunTarget` `:203-218`, `runNow` `:227-236`), `host/src/host.ts` (подключение: `createParleyAgentsHandlers` сегодня не видит диспетчер и доску), `host/src/methods/backlog.ts`, `core/src/work/backlog.ts`, `host/src/board/dispatcher.ts`, `protocol/src/parley-agents.ts` (`:36`, `:153`).
- Что: `agents.runNow { stem, projectPath, workId?, task, provider, model?, accept? }`. Для агента `reads` — прежний путь, ответ `{ kind: 'run', runId }`. Для `session`: без `accept: ['run','card']` — отказ «Update Parley to run this agent»; проверка готовности — по `agentModes.session`, а не по `reads` (`checkRunTarget` разделяется); `workId` обязателен и проверяется как в `board.dispatch.delegate` (`methods/board-dispatch.ts:61-68`); проверка 20 ждущих; один живой Run на агента (живая запись с триггером `run` и этой ролью — отказ с номером карточки); затем карточка в Backlog (заголовок — первая строка задачи до 120 знаков, текст — задача) и Delegate `parley:<stem>` с `start: 'now'`, триггером `run`, `worktree` — только если проект под git (`sessions-service.ts:2127-2128`). Delegate отказал — карточка удаляется `removeBacklogItem(projectPath, id, { expectedVersion })` (`core/src/work/backlog.ts:412`); человек успел её тронуть — карточка остаётся. Ответ `{ kind: 'card', cardId, dispatchId }`.
- Приёмка: тесты: проект без `backlog.md` получает файл тем же путём, что «New task»; отказ при `ok: false`; второй Run, пока первый жив, — отказ; отказ Delegate удаляет карточку; проект без git — сессия без worktree; запись `running` после старта (сессия-заглушка); старое окно без `accept` — отказ текстом.

### 7.3 Агент в виде записи диспетчера (host, protocol)

- Файлы: `protocol/src/board-dispatch.ts` (`DispatchView` `:32-38`), `host/src/methods/board-dispatch.ts` (`dispatchViewOf` `:29`, `:47-50`), новый кэш каталога агентов в хосте.
- Что: `dispatchViewOf` синхронный, поэтому хост держит каталог агентов в памяти (читает при старте, обновляет по `agents.changed { what: 'agents' }`). Для роли `parley:<stem>` — `agent: { stem, name, color, mode }`; агента нет или файл неверный — `agent: null`.
- Приёмка: тесты: есть / нет / неверный файл / агент переименован — вид меняется после события.

### 7.4 Kimi: инструкция агента в канале инструкций Kimi (core, host) — **старшая модель** (доставка роли меняет то, что сессия получает до и во время каждого хода)

- Файлы: `core/src/work/agents.ts` (`assertRoleDelivery` `:226-237`, `:244-250`), `core/src/work/launch.ts` (`:351`, `:619-623`, `kimiInstructions` `:776-781`), `host/src/sessions/sessions-service.ts` (`:1705`, `:2116`), `host/src/host.ts` (`:777-784`), `host/src/board/dispatcher.ts` (`:373-386`), `core/src/parley-agents/modes.ts`.
- Что: для роли источника `parley` на Kimi проверка доставки проходит, а блок роли (`roles/catalog.ts:156-159`) идёт в `kimiNative.instructions` вместе со слоем сессии; хост уже повторяет его в `additionalContext` каждого `UserPromptSubmit`. Остальные источники на Kimi отказывают, как сегодня. Диспетчер: `RoleChoiceError` → сразу `failed` с текстом причины, без повторов. `agentModes.session` у Kimi → `ok`, подсказка «Instructions ride with every message».
- Приёмка: тесты: запуск Kimi с ролью `parley` — `kimiNative.instructions` содержит блок роли, аргументов роли нет; продолженная сессия получает его снова; роль `builtin` на Kimi — прежний отказ; на доске отказ роли даёт `failed` с первой попытки.

### 7.5 Карточка доски: агент и живая строка (desktop)

- Файлы: `desktop/src/renderer/board/BoardCardView.tsx` (`:52-54`), `dispatch-text.ts`, `dispatch-live.ts`, `target-info.ts`, `AgentAvatar.tsx` из 6.5, каталог.
- Что: строка агента (значок, имя, провайдер, режим) для записей с `agent`; живая строка по Р7: `Starts in m:ss` с полосой; `Working · <время> · <вид шага>` из `feed.progress.current.category` (`read` → «reading files», `edit` → «editing files», `execute` → «running a command», `search` → «searching», `delegate` → «delegating», `other` и нет шага → без хвоста); `Waits for you · <need.detail>` (`core/src/work/stuck.ts:17-31`); итог. `feed.progress` читает один читатель окна (Р7): один запрос в полёте, только записи `running` видимых карточек и не больше шести, каждая не чаще раза в 10 с и только после смены активности её сессии; открытая панель (7.8) — первой в очереди. Остров делит с окном одно соединение и тот же предел 4 вызова в секунду (`host/src/feed/feed-service.ts:3830-3847`). Карточка Backlog без записи — пунктирная «Assign an agent» (открывает Delegate).
- Приёмка: тесты на каждое состояние; без `need.detail` и без текущего шага строка без хвоста; ответ `feed.progress` с отказом по частоте (`island-progress-rate-limit`) — строка без хвоста, повтор после `retryAfterMs`; роль не агента — как сегодня.

### 7.6 Delegate: свои агенты первыми (desktop)

- Файлы: `desktop/src/renderer/board/DelegateDialog.tsx` (`providersFor` `:37-40`, роли `:66`, `:152-158`).
- Что: блок «Your agents» (значок, имя, режим) — агенты готовых режимов, кроме `reads`; в «Roles» роли `parley:*` больше не показываются; выбор агента ставит его провайдер; провайдеры — где `agentModes[mode].ok`, остальные — строкой-объяснением; строка «Reads-and-reports agents run from the Agents tab».
- Приёмка: тесты: агенты первыми; Qwen доступен агенту `session`; агента `reads` и `parley:*` в «Roles» нет.

### 7.7 Открытая карточка — боковая панель (desktop)

- Файлы: `desktop/src/renderer/board/CardDialog.tsx` (история `:38-47`), стили, каталог.
- Что: панель справа 372 px поверх доски (макет 4б): номер и колонка, заголовок, текст, блок агента с живой строкой, кнопки Open session, Back to backlog, Change agent; «Activity» — история записи. Escape и клик мимо закрывают панель.
- Приёмка: тесты RTL на агента, на роль, на запись без сессии, на закрытие.

### 7.8 Панель карточки: шаги сессии и Stop (desktop)

- Файлы: `CardDialog.tsx`, новый `CardActivity.tsx`, каталог.
- Что: в «Activity» после истории — до 20 последних шагов `feed.progress.recent` сессии записи (вид, состояние `done`/`failed`/`rejected`, время) через читателя 7.5, обновление по событию активности; «Waits for you: <need.detail>» отдельной строкой. Stop: для `waiting`/`starting` — `board.dispatch.cancel` (`dispatcher.ts:1196-1201`), для `running`/`needs-you` — `sessions.close` сессии записи (`protocol/src/methods.ts:211`) с подтверждением «The session stops; the card goes back to Backlog».
- Приёмка: тесты RTL: шаги без текста команды; `availability: 'unavailable'` — строка «No steps yet»; Stop выбирает метод по состоянию.

### 7.9 Run агента `session` во вкладке Agents (desktop)

- Файлы: `RunNowForm.tsx`, `RunTargetFields.tsx` (`useRunTarget`, `:49-79`), `AgentCard.tsx`, каталог.
- Что: форма Run для `session`: проект, рабочее пространство (по умолчанию правило `dialogWorkOf`, `DelegateDialog.tsx:45`; у проекта нет живого — «New workspace», создающая пространство «Agents» через `works.create`), провайдер по `agentModes`, задача; строка «Parley creates a card on the board and starts it now»; `accept: ['run','card']`. Ответ-карточка — уведомление «Card b-031 created · starting» с кнопкой «Open board». Для `reads` — как сегодня.
- Приёмка: тесты на обе ветки ответа, на «New workspace», на отказ «already working on b-…».

### 7.10 Open as session и включение режима (desktop, core)

- Файлы: `AgentCard.tsx`, `desktop/src/renderer/store/ui.ts` (`openNewSessionDialog` `:189`, `:331`), `NewSessionOrRoomDialog.tsx`, `core/src/parley-agents/modes.ts`.
- Что: `openNewSessionDialog` получает необязательную предустановку `{ role, provider }`; кнопка «Open as session» у агентов `session` открывает диалог с ролью `parley:<stem>` и провайдером агента. `AGENT_MODES_READY` += `session`; пример Code reviewer появляется в начале.
- Приёмка: тест: диалог открыт с этой ролью и провайдером; у агента `reads` кнопки нет.

### 7.11 e2e, картинки, CHANGELOG

- Что: агент `session` на провайдере-заглушке: Run из вкладки → карточка в In progress со строкой агента; Assign an agent на другой карточке → отсчёт; панель карточки; картинки доски, панели и Delegate в обеих темах. Kimi в e2e не запускается — покрыт юнит-тестами 7.4.

---

## Этап 8. «Describe it» и «Try it»

### 8.1 Пробный запуск по черновику (core, host, protocol)

- Файлы: `core/src/work/db.ts` (`agent_runs` `:290-299`: столбец текста черновика, миграция), `protocol/src/parley-agents.ts` (`agents.runNow`), `host/src/methods/parley-agents.ts` (`runNow` `:227-236`, `aliveManual` `:230`), `host/src/parley-agents/run-executor.ts`, `runs.ts`.
- Что: `agents.runNow { draft: { name, instructions, tools }, projectPath, task, provider }` только для `reads`. Хост собирает текст `agentFileText`, проверяет `parseAgentFile`, кладёт текст в запись; столбец `agent` = `~draft` (вне правила `stem`). Исполнитель берёт инструкцию из записи вместо файла. Один пробный запуск за раз на машину (живая запись `~draft` — конфликт). Минуты засчитываются в суточный счёт.
- Приёмка: тесты: неверный черновик — отказ до очереди; второй пробный — конфликт; запуск черновика не трогает файлы агентов; список запусков показывает `(draft)`; ручной запуск агента по-прежнему ограничен одним на агента (`host/src/parley-agents/runs.ts:580-582`), пробный — одним за раз.

### 8.2 Try it в форме (desktop)

- Файлы: `AgentForm.tsx`, новый `TryPanel.tsx`, каталог.
- Что: панель справа (макет 3) для `reads`: проект, задача, «Try it», итог (состояние, длительность, число вызовов, текст итога), «See the steps». Ссылка открывает этот запуск через существующий `RunDetails`: до этапа 9 там `toolRefs`, после задачи 9.4 — живые шаги без второй реализации в `TryPanel`. Для `session`/`own` панели нет.
- Приёмка: тесты RTL; кнопка выключена, пока имя или инструкция пусты; «See the steps» открывает именно пробный запуск в Runs.

### 8.3 Describe it (desktop, core)

- Файлы: `core/src/parley-agents/templates.ts` (текст задачи builder), `AgentStart.tsx`, `agents-store.ts`, каталог.
- Что: блок «Describe it» (макет 2): слова человека (до 2000 знаков), проект и рабочее пространство (правило 7.9), провайдер. «Write the agent» → `sessions.create` с меткой `Agent builder` и задачей из `templates.ts`: загрузить скилл `parley-agent-builder`; задать человеку не больше одного вопроса, только если без него агента не написать; вызвать `propose_agent` один раз; затем `report(done)`. Окно ждёт предложение с `by.workId` и `by.sessionId` этой сессии: перечитывает `agents.proposals` при смене её активности и раз в 10 с, не дольше 10 минут. Нашлось — форма предложения; нет — «The builder did not propose an agent» и «Open session». После Add / Dismiss — «Close the builder session?» (`sessions.close`).
- Приёмка: тесты на ожидание: найдено, таймаут, сессия закрыта до предложения, предложение другой сессии не подхватывается; текст задачи проходит страж английского текста.

### 8.4 Скилл `parley-agent-builder` под v2 (core)

- Файлы: `core/src/work/agent-builder-skill.ts` (`:36`), `agent-builder-skill.test.ts`, `skill-install.test.ts`.
- Что: скилл говорит, что у агента есть режим, его выбирает человек в форме, а предложение описывает работу агента; строки «No other keys are allowed» и «A run does not change files» уточняются (ключи `mode`, `color`, `provider` пишет форма; «A Reads-and-reports run does not change files»).
- Приёмка: тесты скилла и его установки проходят; размер в пределе стража.

### 8.5 e2e и картинки

- Что: Try it на заглушке (итог в панели); Describe it — предложение кладёт сам тест через `propose_agent` с `by` созданной сессии, окно его находит. Картинки формы с итогом пробы и ожидания builder в обеих темах.

---

## Этап 9. Runs: живые шаги, Stop, фильтры; статус в галерее; счётчики

### 9.1 Таблица и журнал шагов (core)

- Файлы: `core/src/work/db.ts` (схема `:288-309`), новый `core/src/parley-agents/run-steps.ts`.
- Что: `agent_run_steps` по Р6 (ссылка на `agent_runs` с `ON DELETE CASCADE`). Журнал шагов: один выдаёт `seq` на запуск и пишет; `beginTool`, `endTool`, `addNote`, `listSteps(runId, afterSeq)`; обрезка входа 1 КБ, выхода 2 КБ, заметки 1 КБ по байтам UTF-8 без разрыва символа, не больше 50 заметок.
- Приёмка: тесты обрезки, порядка `seq` при двух писателях, каскадного удаления вместе с запуском.

### 9.2 Хост пишет шаги (host, protocol) — **старшая модель** (файлы — граница запуска `reads`: `run-endpoint.ts:4-12`, `run-executor.ts:7-14`)

- Файлы: `host/src/parley-agents/run-endpoint.ts` (`:31-36`, `:108-112`), `run-tokens.ts` (`:31-37`, `:114-118`), `run-executor.ts` (`:92-113`, `:163`, `:313`), `stream.ts` (`:61-67`), `runs.ts`, `host/src/host.ts` (`:1306`), `protocol/src/parley-agents.ts` (событие `:168-170`).
- Что: журнал 9.1 приходит маршруту и исполнителю зависимостью. Порядок проверок маршрута не меняется; 401/403 шага не пишут; ранний 429 пишет шаг без входа с выходом «limit». Шаг `tool`: начало до исполнения (вход), конец после ответа (выход, `ok`, длительность). Заметки: куски текста ассистента из потока Claude копятся до следующего вызова или конца хода, проходят `scrub` итога. Событие `agents.changed { what: 'run-steps', runId }` не чаще раза в секунду на запуск. Метод `agents.runSteps { runId, afterSeq? }`. Сбой записи шага запуск не валит (строка в журнал хоста).
- Приёмка: тесты: шаги видны до конца запуска; 401 — шагов нет; 429 — шаг «limit»; заметка между двумя вызовами одна и очищена; событие сглажено.

### 9.3 Лента своих агентов: `agents.activity` (host, protocol)

- Файлы: `host/src/methods/parley-agents.ts`, `host/src/board/dispatch-store.ts`, `protocol`.
- Что: объединение запусков `reads` и записей диспетчера с ролью `parley:*`: `{ kind: 'run' | 'card', id, agent, title, source: { kind: 'run' | 'schedule' | 'card' | 'rule', name? }, state: 'queued' | 'running' | 'waits' | 'done' | 'nothing' | 'failed' | 'cancelled', startedAt, endedAt?, cardId?, sessionRef? }`, новые сверху, `limit` до 200, фильтр `state`; счётчики `{ running, waits, failed }` за 24 часа.
- Приёмка: тесты сведения состояний (`needs_human` и `needs-you` → `waits`; `skipped` не попадает; `~draft` — с агентом `(draft)`).

### 9.4 Раздел Runs (desktop)

- Файлы: `RunsList.tsx`, `RunDetails.tsx` (`:38-49`, `:88-125`), новые `RunSteps.tsx`, `CardRunDetails.tsx`, каталог.
- Что: макет 5: фильтры со счётчиками, группы Now / Today / Yesterday / дата, строка (значок состояния, задача, агент, источник, длительность). Запуск `reads`: шапка со значком агента, состояние, «step N of at most 200 · M of 10 min», Stop (бывшая Cancel); источник; вкладки Result / Steps / Task; Steps — строки с полосой времени, раскрытие показывает вход и выход; обновление по `run-steps`. Запись карточки: карточка, Open session, история.
- Приёмка: тесты RTL: новые шаги не сбрасывают раскрытую строку; Stop; запись карточки.

### 9.5 Живой статус в галерее и счётчики слева (desktop)

- Файлы: `AgentCard.tsx`, `AgentGallery.tsx`, `desktop/src/renderer/sidebar/AgentsNavItem.tsx` (`:14-27`), `parley-agents/schedule-text.ts` (`:37-45`).
- Что: у карточки агента — последняя запись `agents.activity` этого агента (Working / Waits for you / итог); фильтры Working и Waits for you; слева два счётчика из `agents.activity` (`running`, `waits`), расписания на паузе сторожа — в `waits`.
- Приёмка: тесты на счётчики; хост без метода — прежнее поведение.

### 9.6 e2e и картинки

- Что: запуск заглушки `reads` с несколькими вызовами — шаги появляются до конца запуска; Stop; Runs с запуском и записью карточки; картинки Runs и галереи с живым статусом в обеих темах.

---

## Этап 10. Расписания: время дня, история, агенты `session`, правило колонки

### 10.1 Хранение `when`, имени, вида и срока (core, host, protocol)

- Файлы: `core/src/work/db.ts` (`agent_schedules` `:301-307`), `host/src/parley-agents/schedule-rules.ts` (`:12-23`, `:88-107`, `:117-123`), `schedules.ts` (`:10-12`, `:76-77`), `scheduler.ts` (`:22-26`, `:146-151`, фильтр тика `:254`), `host/src/methods/parley-agents.ts` (вызовы `nextDue` `:292`, `:330`), `host/src/board/dispatch-store.ts`, `protocol`.
- Что: столбцы `when_json`, `name`, `kind` (`timer` | `column`), `column_key`, `work_id`, `expires_days` (7 или 30), `start_without_me`. Старые строки читаются как `{ every: every_minutes }` с `work_id = NULL`. Строкам `{ at }` в `every_minutes` пишется 1440, правилам колонок — 0 (старая сборка их не запускает). `nextDue(when, now)` по местному времени через `Date` без библиотек: дни по ISO (1 — понедельник), несуществующее время — первая минута после перевода, повторяющееся — первое вхождение. `nextRuns(when, now, 3)` для окна. Тик и `hasUsableNumbers` знают `kind`: правила колонок тиком не запускаются, не истекают и не входят в предел 20. `agents.saveSchedule` и `ScheduleView` получают `workId`: он обязателен для `session`/`own` и правил колонок, работа должна принадлежать тому же проекту; у архивной работы расписание встаёт на паузу `workspace-archived`. Новый метод `agents.scheduleHistory { scheduleId, limit? }` возвращает `{ runs, dispatches }`: первые — тем же путём, что `agents.runs { scheduleId }`, вторые — записи диспетчера по `schedule_id` через `dispatchViewOf`, новые сверху; окно проверяет метод через `methods.has`.
- Приёмка: тесты: будни, понедельники, полночь, перевод часов вперёд и назад (пояс через `TZ` в тесте), старые строки, срок 30 дней, правило колонки вне предела 20; `workId` сохраняется и чужая работа отклоняется; история не смешивает два расписания и содержит оба вида записей.

### 10.2 Тик расписания агента `session` создаёт карточку (host) — **старшая модель** (единственный запуск полной сессии без человека; конкурентность тика и диспетчера)

- Файлы: `scheduler.ts`, `schedule-rules.ts` (`SKIP_REASONS` `:34`, `:163-190`), `host/src/methods/parley-agents.ts` (снятие с паузы `:327-332`), путь 7.2, `host-text.ts`.
- Что: для агента `session` тик идёт путём 7.2 с триггером `schedule`, `start: 'countdown'`, `schedule_id` и сохранённым `workId` расписания. Сохранение требует частоты не чаще раза в день и `start_without_me = true`. Новая причина пропуска `previous-card-open` — живая запись диспетчера с этим `schedule_id`. Отказ диспетчера и `failed` записи — пауза расписания после первой неудачи; `needs-you` — пауза с причиной `needs-you`. Пространство в архиве — пауза `workspace-archived`. На каждом тике и при снятии с паузы перепроверяются режим агента, `agentModes` провайдера, частота и хеш файла. Суточный предел 180 минут к таким расписаниям не применяется. `agents.schedules` получает необязательные `lastDispatch` и `aliveDispatchId` из записей с `schedule_id`, чтобы таблица показывала последний итог и живую работу `session`/`own` и правил колонок, не подменяя их `AgentRunView`. Агент `own` идёт тем же путём, когда его режим готов (этап 11).
- Приёмка: тесты: прошлая запись жива — пропуск; карточка прошлого тика вернулась в Backlog и записи нет — тик идёт; первая неудача — пауза; агент стал `own` — пауза; снятие с паузы при частоте 30 минут — отказ; `lastDispatch` и `aliveDispatchId` относятся к нужному расписанию.

### 10.3 Чистые правила колонок (core)

- Файлы: `core/src/work/board-dispatch.ts`, тесты.
- Что: из задачи 3.1 плана диспетчера: `ruleOnMove(rule, { from, to, by: 'human' | 'agent' })` → `{ start: true } | { start: false, offer: boolean }` (ход агента никогда не даёт `start`); `reviewTask(card, prompt, handedIn)` — текст правила, текст карточки, `Handed in by <label>: <первые 2000 знаков отчёта>`, всего до 8000 знаков; `RULE_PROMPT_MAX = 4096`.
- Приёмка: тесты задачи 3.1: ход агента — `start: false, offer: true`; ход человека с правилом — `start`; без правила — ничего; обрезка `reviewTask`.

### 10.4 Правила колонок в диспетчере (host, protocol) — **старшая модель** (порядок событий доски и диспетчера, гонка хода человека и отчёта агента, граница «нет цепочек»)

- Файлы: `host/src/methods/backlog.ts` (`backlog.move`, `cardChanged` `:197-202`), `core/src/work/board.ts` (`boardMove` `:71`, `:79-103`), `host/src/board/dispatcher.ts` (`delegate` `:1180`, тик `:708`, `afterCreate` `:413`, `reconcile` `:1151`, `:1154`), `desktop/src/renderer/board/board-actions.ts` (`:70`), `protocol/src/board-dispatch.ts` (`board.dispatch.startRule`), `schedules.ts`.
- Что: Р12. Правило — расписание `kind: 'column'`, одно на (проект, колонка); In progress — агент `session` (и `own` после этапа 11), Review — только `session`. Хук правила Review — явный вызов в обработчике `backlog.move` с `from` из `boardMove`, только для хода человека (не из `returnCard` и не из `cardChanged`). Запись `rule:review` не берёт и не двигает карточку; задача — `reviewTask` с отчётом сессии из `taken`. Обе записи `rule:*` получают `schedule_id` своего правила и используют его сохранённый `workId`, чтобы история и последний итог правила работали. Ветки по триггеру в `delegate`, тике, `afterCreate` и `reconcile`: для `rule:review` карточка в Review — норма, ушла из Review до старта — отмена. `board.dispatch.startRule { cardId }` — для кнопки; отказ, пока у карточки жива запись `own` (`capturing`). Хеш файла агента сверяется при срабатывании: изменён — правило на паузе.
- Приёмка: тесты задачи 3.2 плана диспетчера плюс: `returnCard` правило не запускает; тик и `reconcile` не отменяют запись `rule:review` карточки в Review; ход человека и отчёт агента в одну секунду дают одну запись; два правила на колонку — отказ; правило на агента `reads` — отказ; `agents.scheduleHistory` видит запись правила.

### 10.5 Раздел Schedules (desktop)

- Файлы: `ScheduleForm.tsx` (`:50`, `:92-118`), `ScheduleList.tsx`, новый `ScheduleHistory.tsx`, `schedule-text.ts`, каталог.
- Что: макет 6: таблица (кто, когда, следующий, последний итог из `lastRun` или `lastDispatch`, выключатель, ⋯ — Run now, Edit, History, Delete); история открывает `agents.scheduleHistory` и объединяет оба вида записей по времени. Форма: агент, имя, вид (On a timer / When a card enters a column), пресеты и «Other…», время, дни недели, проект и рабочее пространство с сохранением `workId`, задача, провайдер по `agentModes`, срок 7/30 дней, строка трёх ближайших запусков; для `session`/`own` — отметка «Start without me» и только частоты от раза в день; для `column` — колонка и текст правила. Поле `agentRuns` больше не читается. Run now есть только у `timer`: для `reads` — прежний вызов, для `session`/`own` — путь 7.2 с `workId`, `accept: ['run','card']` и уведомлением-ссылкой на созданную карточку; у `column` ручной запуск без карточки не предлагается.
- Приёмка: тесты RTL: «Weekdays» + 9:00 → `{ at: '09:00', days: [1,2,3,4,5] }`; агент `reads` не видит вид `column`; агент `session` не сохраняется без отметки и с «Every hour»; Run now таймера `session` передаёт `workId` и открывает карточку; у правила колонки Run now нет; история показывает запуски `reads` и записи диспетчера.

### 10.6 Правило на доске (desktop)

- Файлы: `desktop/src/renderer/board/BoardColumn.tsx`, `BoardView.tsx`, `BoardCardView.tsx`, `desktop/src/renderer/layout/dnd.ts`, каталог.
- Что: из задачи 3.3 плана диспетчера: над колонкой с правилом — «<Agent> starts here» (клик — форма правила); пункт меню колонки «Column rule…» только у In progress и Review; карточка Backlog перетаскивается на In progress с правилом (без правила бросок не принимается) и имеет пункт меню «Start <agent>»; карточка Review без записи правила — кнопка «Start <agent>»; строка `Review run failed: …` под карточкой при сбое.
- Приёмка: тесты RTL: чип и меню только у двух колонок; бросок на In progress с правилом — `delegate`; без правила — не принимается; кнопка — `startRule`.

### 10.7 e2e, картинки, CHANGELOG

- Что: расписание «Weekdays at 9:00» — строка ближайших запусков; Run now таймера агента `session` из меню создаёт карточку в сохранённом пространстве (часы хоста в e2e не подменяются: правила тика покрыты юнит-тестами 10.1–10.2); история показывает запись диспетчера; правило Review: «Move to Review» запускает агента-заглушку и его запись видна в истории правила; отчёт заглушки с карточкой даёт кнопку, а не старт. Картинки таблицы, формы и доски с плашкой в обеих темах.

---

## Этап 11. Режим `own`: отдельная копия, итог — ветка

Все задачи этапа — **старшая модель**: граница записи и безопасность (PARLEY.md). Порядок строгий: 11.0 → 11.1 → 11.2 → 11.3 → 11.4 → 11.5 → 11.6.

### 11.0 Проверка границы записи — ведущий, с согласия человека

- Что: прогон по образцу `scripts/gates/write-boundary.sh` и `docs/audits/2026-12-07/agent-run-confinement.md` на текущей версии CLI Claude с флагами Р10 в копии: запись вне копии через Bash и отдельно через Write/Edit под `--permission-mode auto`; в `$HOME`, `~/.parley`, проект-источник, `/tmp`; через символическую и жёсткую ссылку; `git -C <проект>`; `git push` с учётными данными окружения, через `credential.helper` и связку ключей, через `gh` и ключи SSH; вызов инструментов Parley вне списка; выбор режима одобрений (`auto` с запретами или `dontAsk` с разрешениями внутри копии) и точная форма правил `permissions.deny`. Запись — `docs/audits/<дата>/own-copy-confinement.md` с версией CLI и выводом. Живые запуски тратят подписку: только с согласия человека, самой дешёвой моделью, минимум прогонов. Codex — отдельным прогоном, когда это станет возможно; до того Codex в допуск не входит.
- Приёмка: каждый пункт — «запрещено» или «разрешено» с выводом CLI; хоть одно «разрешено» вне копии — Claude не допускается, ведущий пишет человеку.

### 11.1 Модуль копии (host)

- Файлы: новый `host/src/agents-copy/own-copy.ts`, тесты на временных хранилищах git.
- Что: `makeCopy({ projectPath, root, recordId, attempt })` → `{ gitDir, clonePath, base }`: голое `engine.git` хоста (`fetch` коммита HEAD проекта), клон из него без жёстких ссылок, `checkout --detach base`, `.parley-tmp`; все команды git хоста — частный HOME, `GIT_CONFIG_GLOBAL=/dev/null`, без системной настройки, пустой `core.hooksPath`, `core.fsmonitor=false`, `commit.gpgsign=false` (`autonomous-engine.ts:240-248`, `:413-423`). `captureCopy({ gitDir, clonePath, base, message })` → коммит или `null`: только `--git-dir=<engine.git>` и `GIT_WORK_TREE=<clone>`, временный индекс, исключения `autonomous-engine.ts:62` и `.git`, ссылки — как ссылки. `publishBranch({ projectPath, gitDir, commit, branch })`: `fetch` из `engine.git` в `refs/parley/agent-copies/<id>` проекта, затем `git update-ref refs/heads/<branch> <commit> <нулевой id>` (отказывает, если ветка есть), без checkout; ветка есть — коммит остаётся под `refs/parley/…`, ответ `branch-exists`. Все команды git хоста — ещё и с `GIT_CONFIG_NOSYSTEM=1`. `removeCopy(path)` — только внутри `<root>/agent-copies/`. Проект не под git — отказ. После `checkout` — отказ `hardlink`, если в копии есть файл с числом ссылок больше одной (`docs/audits/2026-12-11/own-copy-hardlink.md`: песочница проверяет путь, а не inode).
- Приёмка: тесты: копия не видит незакоммиченных файлов проекта; захват игнорирует исключения; **хук, `filter.*.clean` и `core.fsmonitor`, записанные в `.git/config` и `.git/hooks` клона, при захвате и публикации не исполняются**; ветка появляется в проекте, рабочее дерево и HEAD проекта не меняются; повторная публикация — `branch-exists`, существующая ветка не сдвинута, коммит под `refs/parley/…`; уборка не выходит за свою папку и не идёт по ссылкам; клон с подложенной жёсткой ссылкой на файл вне копии — отказ `hardlink`, сессия не создаётся; пара жёстких ссылок внутри копии захватывается как два обычных файла.

### 11.2 Сессия `own`: допуск, запуск, настройки, окружение (core, host)

- Файлы: `host/src/sessions/sessions-service.ts` (`:2076-2077`, `providerLaunchEnv` `:1651`, проверка `.mcp.json` `:1310`), `host/src/methods/parley-agents.ts` (путь `agents.runNow` из 7.2), `core/src/work/launch.ts` (`:340-360`, `:541-549`, `:812`, `:826-837`), `core/src/work/settings-file.ts` (`:279`, `:284`, `:288-290`), `core/src/providers.ts` (шаблон запуска `reads` `:828-829`; новые `OWN_COPY_PROVIDERS`, `OWN_COPY_MIN_VERSIONS`, `OWN_ENV_ALLOW`), тесты.
- Что: `workspace` назначает движок **или** `launchBy: 'board'` для роли агента `own` на допущенном провайдере (`claude`, `codex` по id, встроенные аргументы, версия не ниже минимальной, проверка 11.0 записана); `worktree` — всегда `false`. `agents.runNow` из 7.2 допускает `own` по `agentModes.own`: создаёт карточку тем же путём, но никогда не просит обычный worktree; копию и `workspace` назначает диспетчер в 11.4. Claude: `--setting-sources ''`, файл настроек Parley с песочницей и `permissions.deny` для `Edit`, `Write`, `NotebookEdit` вне копии (форма и режим одобрений — по записи 11.0), без `enabledMcpjsonServers`, `--strict-mcp-config` с одним сервером Parley, явный список встроенных инструментов `--tools` (`Read`, `Write`, `Edit`, `NotebookEdit`, `Bash`, `ToolSearch` — имена сверить с `system/init.tools` версии 2.1.345; без `Task`, `Workflow`, `RemoteTrigger`, `CronCreate`, `SendMessage`, `WebSearch`, `WebFetch`, `Monitor`, `PushNotification` — они действуют мимо песочницы Bash). Минимальная версия Claude для `own` — `2.1.345` (запись 11.0 от 2026-12-11). Окружение — список разрешённых переменных `OWN_ENV_ALLOW` поверх того, что ставит запуск сессии (`launch.ts:826-836`), плюс `GIT_CONFIG_GLOBAL=/dev/null`, `GIT_CONFIG_NOSYSTEM=1`, `GIT_TERMINAL_PROMPT=0`. Сессия `own` не продолжается и не будится.
- Приёмка: тесты: доска без `own` назначить `workspace` не может; GLM и своя запись на CLI Claude — отказ до создания карточки; Run агента `own` идёт через карточку с `worktree: false`; аргументы Claude содержат `--setting-sources ''` и `--strict-mcp-config`; файл настроек без `enabledMcpjsonServers` и с запретами; окружение без `SSH_AUTH_SOCK`, `GIT_ASKPASS` и токенов окна при их наличии у хоста; продолжение — отказ; аргументы Claude содержат `--tools` с точным списком; версия ниже `2.1.345` — отказ.

### 11.3 Инструменты Parley для сессии `own` (core, host)

- Файлы: `core/src/mcp/tools.ts` (`report` `:1087` и другие инструменты, которые пишут сами), `core/src/work/mcp-config.ts` (профили `:51-70`), методы хоста, которые сессия зовёт через MCP, тесты.
- Что: сначала — список инструментов, исполняемых внутри процесса MCP без хоста. Граница — запись сессии (`own`), а не окружение: хост отказывает сессии `own` во всех методах, кроме нужных `report`, `progress`, `check_inbox`, `wait_for`; инструменты внутри процесса MCP проверяют то же правило по записи сессии. Профиль `own` вдобавок прячет остальные инструменты из списка.
- Приёмка: тесты: `create_session`, `send_message`, `mcp_call`, браузер и доска от сессии `own` — отказ, даже если профиль подменён в окружении; `report(done)` работает.

### 11.4 Диспетчер ведёт запись `own` (core, host, protocol, desktop)

- Файлы: `core/src/work/board-dispatch.ts` (шаг `capturing`; `OWN_COPY_MAX_MINUTES = 60`; причины `asked-approval`, `asked-question`, `sign-in`, `limit`, `time-limit`, `capture-failed`, `branch-exists`, `interrupted`), `protocol/src/board-dispatch.ts` (перечни zod), `desktop/src/renderer/board/dispatch-text.ts` (тексты новых состояний и причин), `core/src/work/db.ts` (столбцы пути копии и `base`), `host/src/board/dispatch-store.ts`, `host/src/board/observe.ts`, `host/src/board/dispatcher.ts` (`runStart` `:350-371`, `reconcile` `:1151-1154`, восстановление), `core/src/mcp/tools.ts` (`markBoardReview` `:1087`).
- Что: старт — `makeCopy`, путь и `base` в запись, затем сессия. Итог `report(done)`: карточка уже в Review (MCP), запись → `capturing`: остановить сессию, дождаться выхода процесса, `captureCopy`, `publishBranch('agent/<card>-<attempt>')`, строка ветки в карточку, `removeCopy`, `done`; изменений нет — `Nothing changed`. Любое `need` из свёртки активности хоста в момент события (не из карты, которая ждёт 120 с) — остановка и `failed` с причиной по виду, карточка в Backlog. 60 минут по часам тика — остановка, `failed: time-limit`. Любой выход из живых состояний, включая отмену человеком через `reconcile`, — остановка, ожидание выхода процесса, затем удаление копии. Восстановление после перезапуска: `capturing` повторяется; копии живых записей остаются, прочие удаляются.
- Приёмка: тесты на сессии-заглушке: полный путь до ветки; `Nothing changed`; вопрос одобрения и вопрос человеку — остановка до того, как карта о них узнает; предел времени; отмена человеком во время работы; сбой хоста посреди `capturing` и повтор; `branch-exists` сохраняет коммит.

### 11.5 Окно: режим `own`, ветка на карточке (desktop, core)

- Файлы: `BoardCardView.tsx`, `CardDialog.tsx`, `DelegateDialog.tsx`, `AgentForm.tsx`, `RunNowForm.tsx`, `AgentCard.tsx`, `core/src/parley-agents/modes.ts`, каталог.
- Что: строка `Branch agent/b-014-1 · 3 files changed` с копированием имени ветки (число файлов хост пишет в строку карточки при публикации); «Collecting the changes…» в `capturing`; у живой записи `own` нет «Open session», только «Stop»; режим `own` в форме и Delegate там, где `agentModes.own.ok`; вместо флажка worktree — «Works in a separate copy of the project». Run в галерее открывает форму 7.9 для `own` и идёт через карточку, с той же подписью о separate copy. `AGENT_MODES_READY` += `own`; пример Bug fixer появляется в начале.
- Приёмка: тесты RTL на строки ветки и `capturing`; `own` не выбирается без допущенного провайдера; Run из галереи вызывает `agents.runNow` с `workId` и `accept: ['run','card']`, ответ ведёт на доску.

### 11.6 e2e, картинки, CHANGELOG

- Что: Run агента `own` из галереи на заглушке через `PARLEY_CLAUDE_BIN` (id провайдера `claude`, встроенные аргументы, версия заглушки не ниже минимальной), которая пишет файл в копию и сдаёт `report(done)`: создаётся карточка, ветка появляется в проекте e2e, рабочее дерево не меняется, карточка в Review со строкой ветки. Картинки в обеих темах.

---

## Что не входит

- Свой цикл агента на ключе API (Д4 — нет).
- `@agent` в сообщении комнаты; уведомления в Telegram и на телефон; агенты в папке проекта; новые группы инструментов `reads` (спека v1, «Группы инструментов после первой версии»).
- Ограничение сети для `own` сверх песочниц CLI.
- Исправление счёта сбоев `limit` (`schedule-rules.ts:143-145`) — отдельной карточкой бэклога.

## Не проверено

- Макеты не проверялись на окне шириной 800 px; e2e каждого этапа снимает 800×500.
- Что `feed.progress` сообщает вид шага у Qwen Code, OpenCode, Grok Build и Kimi Code, не замерялось.
- Доставка роли Kimi через `additionalContext` и проверка границы записи (11.0) вживую не проводились.
- Цена чтения `feed.progress` доской и её влияние на остров не замерялись.
