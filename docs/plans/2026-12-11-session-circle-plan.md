# Круг сессии: план реализации

- **Goal:** агент видит рядом только тех, с кем связан: создателя, созданные им сессии, свой рой и свои комнаты. Ложное «Your brief changed» от посторонних сессий пропадает, а настоящее называет разделы. `get_map` начинается с текущей работы. Прошлую сессию находит поиск по названию и задаче. Codex получает тот же набор инструментов Parley, что и остальные.
- **Architecture:** одна чисто картовая функция `sessionCircle` в core; её используют бриф и порядок строк `get_map`. Поиск по сессиям индексирует название и задачу. Тексты вставки и гида описывают круг вместо треда.
- **Tech Stack:** TypeScript, vitest. Меняется `packages/core`; в `packages/host` — строка отказа `request_agent_switch` и разбор `launch.toolProfile`.
- **Spec:** `docs/specs/2026-12-11-session-circle-design.md` (решения Р1–Р9). Спека и план прошли независимое ревью старшей модели.
- **База:** `origin/master` `a83f11fe8` (от `22bd3e2ad`, по которому сняты номера строк, отличается только правкой вопросов Codex в `feed/codex`). Код ищется по именам, строки только подсказка.

## Решения, принятые при планировании

| № | Решение | Почему |
|---|---|---|
| П1 | Круг — новый файл `packages/core/src/work/circle.ts`, функция только от карты, без писем | связь «дал задание» из писем ненадёжна (спека Р1); без писем функция дешёвая и детерминированная, её можно звать на каждой странице `get_map` |
| П2 | Бриф показывает связи без статуса и не отсеивает закрытые | живое состояние в бриф не входит (`brief.ts:89-90`); закрытие связанной сессии не двигает ревизию |
| П3 | Внутри ранга `get_map` — номер id по убыванию; курсор прежний | стабильный порядок не рвёт страницы; редкий пропуск при смене ранга якоря описан (спека Р5) |
| П4 | `BriefLoad.changed` необязательное и есть только при `refreshed: true` | прежние `toEqual` при `refreshed: false` не ломаются (сторож 6) |
| П5 | У записи сессии в поиске `title` — первая строка отчёта, иначе название; попадания в заголовок считаются и по названию | прежняя выдача по отчётам не меняется; сессии без отчёта не обгоняют сессии с отчётом |
| П6 | Строка `get_map` во вставке укорачивается до 183 Б, указатель на прошлые сессии уходит в `MEMORY_HINT` | при нынешних 4 579 Б из 4 583 в худшем сочетании длиннее строки не влезает (спека Р7, таблица) |
| П7 | Задача 7 (Р9) снимает профиль `short` целиком, до правки текстов в задаче 8 | человек принял Р9 2026-12-11: у Codex те же инструменты, что у всех; задача 8 пишет тексты один раз, без вариантов по профилю |
| П8 | Две дорожки. A: задачи 1 → 2 → 3 → 4 → 5 в ветке `fix/session-circle`. B: 6 → 7 → 8 в ветке `fix/session-circle-b`. Внутри дорожки строго по порядку. Потом старшая модель переносит коммиты B на A (`cherry-pick`), затем задача 9 и проверка | продуктовые файлы дорожек не пересекаются, кроме `launch.ts` (задача 3 — уведомление, задача 7 — профиль, разные места) и `launch.test.ts`; так вдвое быстрее. Решение ведущего 2026-12-11 |

## Global Constraints

**Рабочее дерево.** Дорожка A — ветка `fix/session-circle`, worktree `/Users/kalmbik61/Desktop/MY/my_harnas/.worktrees/session-circle-impl`. Дорожка B — ветка `fix/session-circle-b`, worktree `/Users/kalmbik61/Desktop/MY/my_harnas/.worktrees/session-circle-impl-b`. Обе от одного коммита со спекой и планом поверх `origin/master`; оба worktree созданы, зависимости стоят. Основной checkout стоит на старой ветке: базу от него не брать. Исполнитель работает только в своём worktree, не трогает другие checkout, запущенный Parley, `/Applications/Parley.app` и `~/.parley`. `git stash` запрещён.

**Кто что делает.** Задачи исполняют младшие модели (роль executor), по одной задаче на сессию, по порядку ниже. Исполнитель пишет код и тесты и гоняет проверки ниже, включая vitest изменённых тестовых файлов. Каждую сданную задачу проверяет старшая модель (ведущая сессия): читает дифф, сверяет со спекой, гоняет тесты задачи; переделка идёт той же сессии. Полный прогон core, типы host и desktop, e2e после задачи 9 запускает тоже она (так попросил человек 2026-12-11). Вердикт выносит старшая модель. Задач «только для старшей модели» нет: почта, права и граница записи не меняются.

**Язык.** Комментарии в коде и имена тестов — русские, как вокруг. Всё, что читает агент или человек (тексты вставки, гида, уведомления, описания инструментов, отказы хоста, CHANGELOG, коммиты), — английское.

**Сторожа репозитория.**
1. Английский текст: `packages/core/src/english-text.test.ts`, `packages/host/src/english-text.test.ts`. Кириллица в строковых литералах продуктового кода запрещена.
2. Тексты, которые попадают в аргументы запуска Codex (вставка, гид, уведомление), не содержат слов `never`, `dangerous`, `yolo`, `full-auto`, `danger-full`, `hooks` в нижнем регистре.
3. Размер описаний и схем инструментов закреплён (`packages/core/src/mcp/tools-size.test.ts`). Менять его можно только в задаче 8 (+1 Б); в остальных задачах упавший тест — стоп и сообщить. Задача 7 набор общих инструментов не меняет, она только перестаёт его урезать.
4. Потолки вставки: `guidanceBudgetProblems` по всем сочетаниям опций (`guidance.test.ts:805-815`; пять до задачи 7, четыре после). Потолок не поднимать; если не влезает — укорачивать свой текст.
5. Старые тесты закрепляют точные тексты и порядки. Перед правкой строки найти тесты, которые её закрепляют (`rg` по `*.test.ts*` во всех пакетах, включая `packages/desktop/e2e`), и поправить их с однострочной причиной в отчёте. Тест не удаляется и не ослабляется молча. Известные места перечислены в задачах; список не обязан быть полным.
6. Новое необязательное поле при отсутствии остаётся отсутствующим (иначе ломаются `toEqual` на целых объектах).
7. Ожидания в тестах выводятся из кода функции, а не из слов плана.

**Проверки (из корня worktree; результат коротко в отчёт).**
- `pnpm --filter @parley/core exec tsc -p tsconfig.json --noEmit && pnpm --filter @parley/core build`;
- `pnpm --filter @parley/host exec tsc -p tsconfig.json --noEmit`;
- `pnpm --filter @parley/core exec vitest run <изменённые тестовые файлы>` (в задаче 8 ещё `pnpm --filter @parley/host exec vitest run src/english-text.test.ts` и тесты `switch-endpoint`);
- `pnpm exec eslint <изменённые файлы>`;
- кириллица: `rg -n "[А-Яа-яЁё]" <продуктовые файлы> | rg -v "^\S*\d+:\s*(//|\*|/\*)"` — совпадений в литералах нет.

**Коммиты.** Один коммит на задачу; тема — точно как в последнем шаге задачи; тело 2–4 строки по-английски; в конце строка `Co-Authored-By` модели, писавшей коммит. В индекс — только файлы задачи. Без push.

**Расхождения с кодом.** Если имя, сигнатура или поведение в плане не совпали с исходником, исполнитель делает наименьшую правку под реальный код и пишет расхождение в отчёт. Если неверна посылка задачи — останавливается и сообщает.

**Приёмка.** Описание PR несёт карточку влияния (Goal, Behaviour, Numbers, Screens, For the human, Risk, Cost, Verdict) по PARLEY.md. Числа «после» — замер старшей модели на копии базы (спека §5); неизмеренное — «not measured» с причиной.

## Review Focus

1. **Почта и отчёты не тронуты:** `agentLetterVisible`, `agentLetterAudience`, `agentDecisions`, `threadScope`, `reportRecipients` без изменений.
2. **Круг:** таблица Р1 целиком, включая рой и `owner`. `human`, служебные отправители, чужие id и архивные комнаты не дают связей. Повторы сливаются. У неизвестной сессии круг пуст.
3. **Ревизия брифа** не меняется от посторонней сессии: создать, закрыть, переименовать, удалить.
4. **Разделы уведомления** совпадают с раскладкой брифа (спека Р4, таблица); старое имя `Thread decisions` называется `Recent decisions`.
5. **Курсоры `get_map`:** полный обход на неизменной карте без повторов и пропусков; `stale-cursor` и `invalid-cursor` как раньше.
6. **Бюджет вставки** во всех четырёх сочетаниях; тексты гида и вставки не противоречат друг другу.
7. **Профиль `short` снят без остатка** (задача 7): у Codex полный набор инструментов и те же тексты; хост принимает `launch.toolProfile` от старых MCP-серверов и не отвечает ошибкой; особенности Codex (примеры, одобрения, песочница) на месте.
8. **Поиск:** прежняя выдача по отчётам; новые попадания — по названию и задаче; `state` закрытой — `closed`; в области `all` запись памяти с попаданием в заголовок выше сессии, найденной только по задаче.

## Порядок исполнения

Дорожка A: 1 → 2 → 3 → 4 → 5. Дорожка B: 6 → 7 → 8. Дорожки идут одновременно. Затем перенос B на A → 9 → проверка → приёмка.

---

### Task 1. Функция круга (core)

**Files:**
- Create: `packages/core/src/work/circle.ts`, `packages/core/src/work/circle.test.ts`

**Interfaces — Produces:**
```ts
export type CircleTie = 'creator' | 'created' | 'swarm' | 'lead' | 'member' | 'owner' | 'owned-lead';
export interface CircleMember { id: string; ties: CircleTie[] }
/** Круг сессии (спека 2026-12-11, Р1): только карта, статус не фильтруется. */
export function sessionCircle(map: WorkMap, sessionId: string): CircleMember[];
```

Правила — таблица спеки Р1. Опора:
- `isMember`, `isRoomArchived`, `liveLead` (`rooms.ts`);
- `swarmOfSession` и поля `WorkSwarm` (`swarms.ts:21-60`: `queen`, `members`, `creator`, `endedAt`);
- `HUMAN`, `PARLEY`, `SYSTEM` (`types.ts`);
- образец обхода комнат — `reportRecipients` (`task-giver.ts:38-55`), его не менять.

- [ ] Тесты на карте из сессий без `parent`:
  - у одиночки без связей и комнат круг пуст, даже рядом с 900 посторонними сессиями;
  - у неизвестного id круг пуст;
  - каждая связь таблицы отдельно: `creator`, `created`, `swarm` (королева видит участников и создателя-сессию, трутень видит королеву, у закончившегося роя связей нет), `lead`, `member`, `owner` (только когда S — живой ведущий), `owned-lead`;
  - порядок: по первой связи в порядке таблицы, внутри — id по убыванию;
  - закрытая связанная сессия остаётся в круге;
  - `human` как участник или владелец, служебный отправитель, id не из карты и архивная комната связей не дают;
  - сессия с двумя связями — одна строка, обе связи в `ties` в порядке таблицы.
- [ ] Реализация.
- [ ] **Проверка:** общие команды.
- [ ] **Коммит:** `feat(core): compute a session's circle`

### Task 2. Бриф по кругу (core)

**Files:**
- Modify: `packages/core/src/work/brief.ts`: раздел `## Colleagues` (строки 150–185), заголовок решений (237); `packages/core/src/work/brief.test.ts`
- Modify: `packages/core/src/work/thread.ts`, `packages/core/src/work/thread.test.ts`: удалить `threadMembersOf` и его кейс (`thread.test.ts:274`) и импорт

Поведение — спека Р2 и Р3.

- [ ] Поправить тесты, которые закрепляют прежнее поведение:
  - `brief.test.ts:160-240` и `:541`: наличие раздела `## Colleagues`;
  - `:184`, `:196`, `:203`, `:784`: заголовок `## Thread decisions`;
  - `:808-816`: 12 коллег и строка «… and N more»;
  - фикстуры, делающие коллегу через `.parent = 's-01'` (`:52`, `:146`, `:811`), — заменить на `createdBy`, если тест о коллегах;
  - `:944`: проверить, что тест про старую почту семьи по-прежнему о ней.
- [ ] Новые тесты:
  - 900 сессий-одиночек, 800 из них закрыты: у сессии без связей и комнат раздела нет;
  - у исполнителя с `createdBy` одна строка `(created you)` и его комнаты;
  - у ведущего с 15 созданными сессиями 12 строк и строка `- … and 3 more: get_map {field: "sessions"}`;
  - пометки `(swarm queen)`, `(swarm member)`, `(owner of r-NN)`;
  - статуса в строках нет; закрытие связанной сессии не меняет бриф;
  - ревизия (`briefRevisions(...).recorded`) не меняется, когда постороннюю сессию добавляют, закрывают, переименовывают или удаляют;
  - заголовок `## Recent decisions`.
- [ ] Реализация. Удалить `threadMembersOf`: после правки у него нет вызовов в продукте, проверить `rg threadMembersOf packages`.
- [ ] **Проверка:** общие команды.
- [ ] **Коммит:** `fix(core): list only a session's circle in its brief`

### Task 3. Уведомление называет разделы (core)

**Files:**
- Modify: `packages/core/src/work/brief.ts` (`BriefLoad` и `reconcileBrief`, строки 254–273); `packages/core/src/work/launch.ts` (725–731); `packages/core/src/work/brief.test.ts`; `packages/core/src/work/launch.test.ts`

**Interfaces — Produces:**
```ts
export interface BriefLoad {
  text: string;
  previous: string | null;
  refreshed: boolean;
  /** Имена изменившихся разделов (спека Р4); поле есть только при `refreshed: true`. */
  changed?: string[];
}
export function briefSectionChanges(stored: string, fresh: string): string[];
```

Правило разделов — таблица спеки Р4. Раскладка брифа — `brief.ts:92-103` и дальше.

Текст уведомления: `Your brief changed (revision ${previous ?? 'none'} is outdated): ${changed.join(', ')} changed. Call get_map for the current state before continuing.` Если `changed` пуст или отсутствует, текст прежний.

- [ ] Поправить `brief.test.ts:845` (`toEqual` при `refreshed: true` теперь с `changed`). `:844` и `:852` (`refreshed: false`) не меняются.
- [ ] Тесты `briefSectionChanges`:
  - изменилась только задача → `['Task']`; только `label` → `['Task']`; только цель работы → `['Workspace']`;
  - изменилась строка в `### …` внутри `## Context` → `['Context']`;
  - круг → `['Colleagues']`;
  - решения с хвостом в скобках → `['Recent decisions']`;
  - старый бриф с `## Thread decisions` против нового с `## Recent decisions` при тех же решениях → `['Recent decisions']`;
  - раздел появился или исчез → его имя, исчезнувшие в конце;
  - разница только в строке ревизии → `[]`.
- [ ] Тест `launch.test.ts` рядом с `:2774`: прежнее регулярное выражение проходит, имена разделов есть. `:2762` и `:2791` не меняются. Kimi и Grok идут той же веткой (`launch.ts:726`).
- [ ] Реализация.
- [ ] **Проверка:** общие команды.
- [ ] **Коммит:** `feat(core): name the changed brief sections on resume`

### Task 4. Порядок сессий в `get_map` (core)

**Files:**
- Modify: `packages/core/src/work/context-pages.ts` (ветка `sessions` в `topologyRows`, 1149–1160; `note` обзора, 1258); `packages/core/src/work/context-pages.test.ts`

Поведение — спека Р5, строка `sessions`:
- круг считается внутри ветки `sessions`: `sessionCircle(map, caller)`, при `caller === null` пуст;
- ранги 0–3, внутри ранга id по убыванию;
- строка получает `createdBy`, когда это строка.

Целевой `note`: `Rows come in this order: you, your circle, live rows, then closed or archived ones; newest first inside each group. Continue sessions with get_map {field: "sessions", cursor: collections.sessions.next}; use rooms, plans, deletedSessions or unreadRooms for other collections. Omit cursor to restart, also after the map changed. Narrow with {session}, {room}, or {field: "plan", id, rev}; long session fields use {session, field}.`

- [ ] Поправить тесты:
  - `context-pages.test.ts:212-217`: ожидает, что вторая страница начинается со следующего id по возрастанию;
  - `:219-228`: обрезает `map.sessions` по длине первой страницы; при новом порядке убирать строки, идущие после якоря в новом порядке;
  - прочие ожидания «вызывающий, затем по возрастанию id» — найти `rg "mapOverview|topologyListPage|field: 'sessions'"` по тестам всех пакетов.
- [ ] Новые тесты:
  - вызывающая → незакрытый круг → прочие незакрытые → закрытые (и закрытые из круга), внутри новые первыми;
  - `createdBy` есть в строке, когда задан, и отсутствует иначе;
  - полный обход `{field: "sessions"}` курсором на неизменной карте без повторов и пропусков (образец — `:100-121`, он должен остаться зелёным);
  - `channelStats` и `unreadCount` по-прежнему вызываются один раз на обзор (`:107-111`).
- [ ] Реализация.
- [ ] **Проверка:** общие команды.
- [ ] **Коммит:** `fix(core): put the caller's circle and live sessions first in get_map`

### Task 5. Порядок комнат и планов в `get_map` (core)

**Files:**
- Modify: `packages/core/src/work/context-pages.ts` (ветки `rooms` и `plans` в `topologyRows`, 1161–1176); `packages/core/src/work/context-pages.test.ts`

Поведение — спека Р5, строки `rooms` и `plans`.

- [ ] Поправить тесты, которые закрепляют прежний порядок комнат и планов (`rg` как в задаче 4).
- [ ] Новые тесты:
  - комнаты: членство → владение → прочие неархивные → все архивные, включая свои;
  - планы: живые своих комнат → прочие живые → завершённые и отменённые;
  - внутри ранга новые первыми;
  - полный обход `{field: "rooms"}` и `{field: "plans"}` курсором без повторов и пропусков.
- [ ] Реализация.
- [ ] **Проверка:** общие команды.
- [ ] **Коммит:** `fix(core): put live rooms and plans first in get_map`

### Task 6. Поиск сессий по названию и задаче (core)

**Files:**
- Modify: `packages/core/src/work/history-search.ts`: `Rec` и комментарий `state` (строки 51, 74–78), `sessionRecords` (236–254), подсчёт попаданий в заголовок (299–306); `packages/core/src/work/history-search.test.ts`

Поведение — спека Р6.

- [ ] Тесты:
  - прежний кейс по отчёту (`history-search.test.ts:67`, `toMatchObject`) не меняется;
  - запрос по словам только из названия находит сессию; только из задачи — тоже;
  - сессия без отчёта, но с задачей находится, `title` — её название;
  - при запросе по словам из названия сессия с отчётом не ниже сессии без отчёта с тем же названием (попадание в заголовок считается и по `label`);
  - закрытая сессия — `state: 'closed'`;
  - сессия без отчёта, названия и задачи записи не заводит;
  - слова запроса, разнесённые между названием и отчётом одной сессии, находят её;
  - в области `all` запись памяти с попаданием в заголовок выше сессии, найденной только по задаче.
- [ ] Реализация.
- [ ] **Проверка:** общие команды.
- [ ] **Коммит:** `feat(core): search sessions by label and task`

### Task 7. Снять профиль `short` (core, host) — Р9, принято человеком 2026-12-11

Поведение — спека Р9: у Codex тот же набор инструментов, та же `MEMORY_HINT` и тот же гид, что у всех. Особенности Codex (`CODEX_APPROVAL_GUIDANCE`, `CODEX_TOOL_EXAMPLES`, флаги доверия, одобрений и песочницы) не трогать.

**Files (продукт):**
- `packages/core/src/work/mcp-config.ts`: комментарий и тип `ToolProfile`, `SHORT_PROFILE_HIDDEN_TOOLS` (51–56), поле `toolProfile` (70–71), его передача в окружение (126, 144, 215–218, 233)
- `packages/core/src/work/launch.ts`: `toolProfile: 'short'` для Codex (490, 678)
- `packages/core/src/mcp/context.ts`: поле и чтение `TOOL_PROFILE` (43, 183)
- `packages/core/src/mcp/remote-tools.ts`: поле и передача (56, 66)
- `packages/core/src/mcp/tools.ts`: импорт (71), опции гида (1824), фильтр инструментов (2414)
- `packages/core/src/work/guidance.ts`: тип и параметр (2, 73, 123), условие `MEMORY_HINT` в строке `read_guide` (146) — подсказка идёт всегда
- `packages/core/src/work/guide.ts`: тип и опция (1, 812), вырезание `MEMORY_PARAGRAPH` в `sectionText` (824–825); комментарий у `MEMORY_PARAGRAPH` (38–39)
- `packages/host/src/agent/tools-endpoint.ts`: разбор `launch.toolProfile` (86–89) — поле принимается и не учитывается (совместимость с MCP-серверами сессий, запущенных до обновления); ключ кэша (192) без него

**Files (тесты, закрепляющие профиль):**
- `core/src/mcp/server-profile.test.ts`, `remote-tools.test.ts`, `room-packet-tools.test.ts`, `context.test.ts`, `server.test.ts`
- `core/src/work/opencode-config.test.ts`, `mcp-config.test.ts`, `guidance.test.ts` (в том числе сочетание `{ toolProfile: 'short' }` в `:805-815` и блок `:946-960`), `guide.test.ts` (`:395-399`), `launch.test.ts`
- `host/src/agent/tools-endpoint.test.ts`, `host/src/hooks/packet-context.test.ts`

Список по `rg -l "toolProfile|SHORT_PROFILE_HIDDEN_TOOLS|TOOL_PROFILE"` на `22bd3e2ad`; перед работой повторить поиск. Тесты, проверявшие само скрытие, удаляются с однострочной причиной «profile removed by spec 2026-12-11 Р9»; остальные правятся.

- [ ] Новые тесты:
  - аргументы запуска Codex и его MCP-конфиг не содержат `TOOL_PROFILE`;
  - сервер, у которого в окружении остался `PARLEY_TOOL_PROFILE=short`, объявляет `remember`, `memory_read` и `search_history`;
  - хост принимает `launch.toolProfile: "short"` без ошибки, а инструменты отдаёт полным набором;
  - стабильная часть вставки и гид для Codex совпадают с теми же опциями у Claude.
- [ ] Замер: байты описаний и схем трёх вернувшихся инструментов — в отчёт (ожидается около 1 567 Б).
- [ ] Реализация. После правки `rg "toolProfile|SHORT_PROFILE_HIDDEN_TOOLS|TOOL_PROFILE|ToolProfile" packages` не находит ничего, кроме разбора совместимости в `tools-endpoint.ts`.
- [ ] **Проверка:** общие команды (и host: `vitest run src/agent/tools-endpoint.test.ts src/hooks/packet-context.test.ts`).
- [ ] **Коммит:** `feat(core): give Codex sessions the full Parley tool set`

### Task 8. Тексты для агента (core, host)

**Files:**
- Modify: `packages/core/src/work/guidance.ts`: строка `get_map` (126), `MEMORY_HINT` (117)
- Modify: `packages/core/src/work/guide.ts`: сводка `overview` (141), тема `tools` о `get_map` (187–190), тема `brief` (544–553), тема `letters` (693–708), предложение о `search_history` в `MEMORY_PARAGRAPH` (48–51)
- Modify: `packages/core/src/mcp/session-tools.ts`: описание `request_agent_switch` (79)
- Modify: `packages/host/src/agent/switch-endpoint.ts` (27)
- Modify: `packages/core/src/work/guidance.test.ts`, `packages/core/src/work/guide.test.ts`, тесты `switch-endpoint` и `session-tools` (найти `rg "Only the parent|only the parent"`), `packages/core/src/mcp/tools-size.test.ts` (только если не хватает 1 Б)

Тексты и байты — спека Р7. Профиля `short` к этой задаче уже нет (задача 7): тексты одни для всех.

- [ ] Поправить тесты:
  - `guidance.test.ts:822-827`: закрепляют «partial summaries» и список коллекций;
  - `guide.test.ts` — тексты тем `letters`, `brief`, `tools`, `overview` (`rg "the parent, the siblings|thread's decisions|session tree"`);
  - тесты отказа `request_agent_switch`.
- [ ] Тесты:
  - `guidanceBudgetProblems` пуст во всех четырёх сочетаниях (`guidance.test.ts:805-815`), строк 13;
  - строка `get_map` содержит `you, your circle`;
  - `MEMORY_HINT` содержит `past sessions`;
  - гид не содержит `the parent, the siblings` и `session tree`.
- [ ] Реализация. Если не влезает в потолок вставки — укоротить свою строку; потолок не трогать.
- [ ] **Проверка:** общие команды (и host: `vitest run src/english-text.test.ts` и тесты `switch-endpoint`).
- [ ] **Коммит:** `fix(core): describe the session circle and past sessions to agents`

### Task 9. Документы и CHANGELOG

**Files:**
- Modify: `docs/specs/2026-09-08-agent-conversation-design.md` (§3.4, §5.2), `docs/specs/2026-10-31-budgeted-get-map-contract.md`, `docs/specs/2026-10-21-codex-trust-policy-tools-design.md` §6.1, `CHANGELOG.md` (`## Unreleased`)

- [ ] Пометки в спеках — по спеке 2026-12-11 §6, по-русски, как вокруг.
- [ ] CHANGELOG, по-английски, в формате раздела. Каждая запись — абзац с жирной первой фразой, затем одно-два предложения пояснения, как у соседей в `## Unreleased`. Записи в `### Fixed`:
  - «A session's brief names only the sessions it works with.»
  - «Resuming a session no longer reports a changed brief when only unrelated sessions changed; a real change names the changed sections.»
  - «get_map starts with your own work.»

  Запись в `### Added`:
  - «search_history finds earlier sessions by label and task.»

  Запись в `### Changed` (если такого подраздела в `## Unreleased` нет, завести его):
  - «Codex sessions get the full Parley tool set.» Пояснение: `search_history`, `remember` и `memory_read` теперь есть и у Codex; профиль `short` снят (задача 7).
- [ ] **Коммит:** `docs: record the session circle`

### Проверка (старшая модель, после задачи 9)

- Полный `pnpm --filter @parley/core exec vitest run` и `pnpm --filter @parley/host exec vitest run src/english-text.test.ts src/agent`.
- Типы core, host и desktop (`tsconfig.node.json`, `tsconfig.web.json`).
- e2e `packages/desktop/e2e/parley-integration.spec.ts`: кейс уведомления о брифе, около строки 581. Падения, известные по бэклогу (b-086 и похожие), отделить от новых.
- Отчёт: команды, итог, перечень упавших с причиной.

### Приёмка (старшая модель)

- Ревью по Review Focus.
- Замер «после» на копии базы тем же способом, что «до» (спека §1, §5). Копия удаляется сразу после замера.
- Карточка влияния в описании PR.
