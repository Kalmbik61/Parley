# План: Grok только в нативном Terminal, Chat выключен с пометкой причины

Дата: 2026-12-04. Ветка: `fix/grok-terminal-only` (база `origin/master`, тег v0.42.0).
Решение человека: «грок включаем только в режиме терминала его нативной, без режима чат.
Пока чат выключим и пометим почему». Находка: бэклог b-066.

## Контекст (подтверждено логами и живой пробой, s-759)

В 0.42.0 (PR #284) запуск Grok на Unix требует leader-сокет TUI: хост ждёт его 5 с
(`GROK_LEADER_WAIT_MS`, `waitForGrokLeader`, `packages/host/src/sessions/sessions-service.ts:557-575`),
затем подключает ACP-подписчика (`feed.grok.open` с `leaderSocket`). xAI удалённо выключил
leader-режим (`leader_mode: false` в подписанном payload `~/.grok/settings_cache.json`
с `cli-chat-proxy.grok.com`); TUI сокет не создаёт даже с `--leader` (живая проба).
Итог: создание сессии падает `HostError('conflict', 'Grok Terminal did not create its
leader socket.')`, окно показывает общий «Couldn't create session: conflicting state.».
Так упали s-757 и s-758 (w-0054, 2026-12-04 08:22-08:23 UTC).

Сам TUI при этом стартует полностью и работает как нативный терминал. Поэтому решение —
запускать только TUI, без ожидания сокета и без ACP-подписчика; Chat для Grok выключить
в окне и показать причину.

## Прослеженные факты (не переисследовать)

- Unix-ветка grok в шаге `spawn`: `sessions-service.ts:1723-1784` (prepareGrokTerminal,
  verify, pty.start TUI, waitForGrokLeader, feed.grok.open с leaderSocket). Win32-ветка
  (~1747) — прямой ACP, её не трогаем.
- Запись старта: `sessions-service.ts:1839` —
  `startSession(..., grokOpened?.sessionId ?? plan.providerSessionId, ..., grokBinding)`.
  В terminal-only `grokOpened` нет; id беседы известен заранее: `const id =
  plan.grokAcp.savedId ?? randomUUID()` (~1758) и уходит в TUI как `--session-id`/`--resume`.
- Первый промпт: `plan.deferredPrompt` для grok задаётся всегда (`packages/core/src/work/launch.ts:775-776`,
  `subs.prompt`). Сейчас при `grokOpened === undefined` он уходит в `feed.deferFirst`
  (`sessions-service.ts:1855-1861`) — будильник печатает его в терминал, но guard
  `hookedSince`/`grokReady` без ACP не выполнится никогда (`wake-service.ts:945,1756`).
  TUI принимает начальный промпт позиционным аргументом: `grok [OPTIONS] [PROMPT]...`
  (проверено `grok --help`).
- Письма: режим `'grok'` в будильнике доставляет через `grokSubmit` (ACP) и ждёт
  `grokReady` (`wake-service.ts:1088-1099,1756`). Когда терминал владеет беседой,
  письма ждут: `recompute` early-return `grokOwnedByTerminal` → `publishWaiting('busy')`
  (`wake-service.ts:1582-1585`). `grokOwnedByTerminal` в хосте — по `grok.state(ref)?.owner`
  (`host.ts:1004-1007`). Resume спящей с письмом уже несёт промпт в запуск:
  `withPrompt` для grok true (`wake-service.ts:843-858`), `state.promptIds`/`pointed`.
- Признак Chat: хост рекламирует `GROK_CHAT_FEATURE` ('grok-chat') только при наличии
  обработчика `grok.getState` (`server.ts:373`). Обработчики grok.* регистрируются только
  если `deps.grok !== undefined` (`methods/index.ts:451-462`); `grok` передаётся в deps
  методов в `host.ts:1444`. Убрать эту передачу — методы исчезнут, признак погаснет сам.
- Окно: `feed-view.ts:49` — grok без признака → reason 'host-unsupported' →
  `effectiveView` → 'terminal'. `SurfaceLayer.tsx:131-134` для grok всегда монтирует
  feed-поверхность рядом с терминалом («Chat and Terminal share one live process»).
  Причина недоступности показывается в `ChatToolbar.tsx:279-283` (`unavailableTitle`,
  тултип выключенного сегмента Chat). Строки: `shared/catalogs/conversation.ts`
  (EN ~47, RU ~540), есть секция `S.chat.grok.*`.
- Активность grok без ACP: `eventsFor` возвращает `kimiEvents.get(key) ?? null`
  (`activity-service.ts:756`); `nativeDriven` false без событий (~1361). Проверить,
  что свёртка даёт живому TUI разумный статус (idle/unseen), а не вечный working.
- Тест-образец: `sessions-service.test.ts`, describe 'native Grok launch lifecycle'
  (~3613): стаб grok уже умеет TUI-ветку (пишет файл сокета), ветку подписчика и
  `noLeader`. Для terminal-only стаб TUI сокет НЕ пишет; трасса argv покажет
  позиционный промпт.

## Решение

### Хост

1. `sessions-service.ts`, unix-ветка grok: только TUI.
   - Оставить: проверки stopped/closing, binding/duplicate, `prepareGrokTerminal`,
     `verify`, `pty.start(ref, unixGrok.launch)`, `grokHomes.set`.
   - Убрать: `waitForGrokLeader`, `feed.grok.open` с `leaderSocket`, проверку
     `grokOpened.sessionId !== id`, `tuiAlive`. Функцию `waitForGrokLeader` и
     `GROK_LEADER_WAIT_MS` удалить (других вызовов нет).
   - Начальный промпт: если `plan.deferredPrompt !== undefined`, добавить его
     позиционным аргументом в `args` запуска TUI (после флагов). Бюджет спавна
     проверять с учётом добавленного аргумента, если проверка относится к этим args.
   - Запись старта: сохранить id беседы (`id` выше) и использовать
     `grokOpened?.sessionId ?? grokConversationId ?? plan.providerSessionId`.
   - `feed.deferFirst` для grok НЕ звать (промпт уже ушёл в TUI): условие
     `plan.deferredPrompt !== undefined && grokOpened === undefined` дополнить
     исключением grok. Для kimi/qwen/opencode путь сохраняется.
   - `feed.grok.activate` не вызовется (grokOpened нет) — существующее условие.
2. `host.ts`: убрать `grok` из deps методов (~1444) — grok.* методы не регистрируются,
   `GROK_CHAT_FEATURE` не рекламируется. Сервис `createGrokSessions` и его передача в
   sessionsService/wake остаются (win32-ветка и состояние владельца ещё используют).
3. `host.ts`, `grokOwnedByTerminal`: когда ACP-состояния нет (`grok.state(ref) === null`),
   владелец — терминал, если PTY жив (`pty.get(ref) !== undefined`). Тогда письма живой
   terminal-only сессии ждут видимо ('busy'), без вечного 'no-hooks'. Спящая (PTY нет)
   поднимается письмом обычным путём; промпт письма уходит позиционным аргументом.
4. Будильник: убедиться, что письма подъёма (`promptIds`) terminal-only grok считаются
   доставленными после старта процесса с промптом (без ACP-событий хода они иначе
   зависнут в ожидании). Минимальная правка в месте, где разрешается доставка после
   `outcome === 'started'` для grok без ACP-состояния; не ломать win32/ACP-поведение.
5. Win32-ветку запуска не менять (вне объёма; там прямой ACP продолжает работать).

### Окно

6. `feed-view.ts`: для grok без признака возвращать новый reason `'grok-chat-off'`
   (вместо 'host-unsupported'); тип `FeedUnavailableReason` дополнить.
7. `ChatToolbar.tsx`: `unavailableTitle` для 'grok-chat-off' → новая строка.
8. `SurfaceLayer.tsx`: feed-поверхность для grok монтировать только когда Chat доступен
   (`view === 'chat' || (provider === 'grok' && available)`); иначе — только терминал.
9. Строки EN+RU в `shared/catalogs/conversation.ts` (секция grok или chat, по стилю
   каталога). Смысл: «Grok Chat выключен: xAI отключил leader-режим на своей стороне,
   и Parley не может подключиться к беседе Grok. Grok работает только в нативном
   Terminal; письма живой сессии ждут.» Коротко, без обещаний сроков.
10. `CHANGELOG.md` (английский): запись о terminal-only Grok и причине.

## Критерии приёмки

Хост (vitest, `packages/host`):
1. Новый/обновлённый тест запуска: стаб TUI НЕ создаёт сокет → `launch` возвращает
   `'started'` быстрее 5 с; процесс PTY — TUI; подписчика нет; `providerSessionId`
   равен id из `--session-id`; `grokBinding` записан; задача присутствует позиционным
   аргументом в argv TUI.
2. Resume: `--resume <savedId>` и позиционный промпт письма; после старта письма
   подъёма прочитаны (не висят в ожидании/полёте).
3. Письмо живой terminal-only сессии: ожидание 'busy', ввод в TUI не печатается.
4. `hello.features` без 'grok-chat'; метод `grok.getState` отсутствует.
5. Живая terminal-only сессия имеет разумную активность (idle/unseen после старта,
   не вечный working); выход процесса → sleeping без ошибок.
6. Существующие тесты grok обновлены под terminal-only; весь пакет host зелёный;
   `pnpm --filter @parley/host build` зелёный.

Окно (vitest, `packages/desktop`):
7. `feed-view`: grok без признака → 'grok-chat-off'; с признаком → null.
8. `SurfaceLayer`: при недоступном Chat у grok нет feed-поверхности.
9. `ChatToolbar`: тултип выключенного Chat для grok — новая строка; каталоги EN/RU
   синхронны (существующие тесты строк проходят).
10. `pnpm --filter @parley/desktop test` и typecheck зелёные; eslint на изменённых
    файлах без новых замечаний.

## Вне объёма

- Возврат Chat/ACP-подписчика и leader-сокета (когда xAI включит режим — отдельная работа).
- Изменения win32-ветки запуска.
- Общий дефект текста ошибки окна (generic «conflicting state») — остаётся в b-066.
- Сборка/установка приложения, push, PR — решает человек отдельно.
- Правки `~/.grok`, `/Applications`, чужих worktree и основной рабочей копии.

## Порядок работы исполнителя

1. `pnpm install --prefer-offline` в корне worktree.
2. Реализовать пункты 1-10, двигаясь от хоста к окну; тесты по критериям.
3. Прогнать критерии 1-10; чинить своё, не чужое.
4. Коммит(ы) в ветке `fix/grok-terminal-only`, сообщения на английском, conventional,
   например: `fix(host): run Grok as native Terminal only while leader mode is off`.
   Только свои файлы; не push.
5. `report(done)` с доказательствами: хвосты вывода тестов, хеши коммитов, impact card
   (Goal, Behaviour, Numbers, Screens, For the human, Risk, Cost, Verdict; непроверенное —
   «not verified» с причиной).

## Уточнение человека при реализации (2026-12-04)

`deliveryAction` передаёт при resume указатель `Call check_inbox`, а не тело письма.
Человек выбрал: terminal-only Grok получает полные письма в argv, после успешного
старта процесса именно переданные письма отмечаются прочитанными. Новые письма,
пришедшие во время запуска, остаются непрочитанными; удержанный или неудавшийся
запуск писем не читает. ACP/win32 сохраняют прежний указатель и учёт прочтения.
