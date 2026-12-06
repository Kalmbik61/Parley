# План: ответы агентам Qwen, Kimi, Codex, Grok из Telegram и чата

Дата: 2026-12-06. Интеграционная ветка: `fix/answer-delivery-telegram`
(база `origin/master` 72867fab6 + влитый PR #290 `fix/agent-delivery-three-fixes` 211efff3e).
Диагноз: сессия s-794, 2026-12-05 (журнал Telegram, лог хоста, запуск кода).

Жалобы человека:

1. В чате у Qwen, Codex, Kimi иногда не получается ответить на вопрос, приходится отвечать в терминале.
2. Qwen: при выборе Other карточка пропадает, вопрос виден, поле Other заполнено, ответ не уходит.
3. Telegram: кнопки подтверждения работают только у Claude; у Codex, Kimi, Qwen, Grok — ошибка.

## Что уже исправлено и входит в базу

- PR #291 (в master, не выпущен): диалоги разрешений Qwen с неизвестной строкой и перенесённым заголовком
  теперь распознаются и приходят карточкой с кнопками.
- PR #290 (открыт, влит в интеграционную ветку локально): длинный ответ Qwen Other (поле 50 колонок),
  разбор второй страницы вопросов Codex («Answer not sent»), запуск Grok только в Terminal.

Этот план закрывает то, что остаётся после них.

## Причины, которые закрывает план

| № | Причина | Где | Задача |
|---|---|---|---|
| 1 | Telegram шлёт решение по разрешению без `optionId`; Qwen, Kimi и Grok принимают решение только с ним. Каждое нажатие даёт `applied:false, state:'pending'` и тост «Агент пока не готов принять ответ». | `telegram/cards.ts` `feedDecisionFor`; `feed/qwen-prompt.ts` (поиск по `decision.optionId`), `kimi/native-session.ts` ~632, `feed/grok-feed.ts` `grokAnswer` | T1 |
| 2 | Telegram шлёт ответ на вопрос без `values`; карточки с полем (`field`) читают ответ из `values[field.id]`. | `telegram/cards.ts`; `kimi/native-session.ts` ~642 | T1 |
| 3 | Telegram показывает кнопки на карточках, на которые ответить не может. | `telegram/cards.ts` `feedKeyboard` | T1 |
| 4 | Ответ Codex, уже набранный и ждущий подтверждения (`awaitingConfirmation`), Telegram показывает как «не готов, попробуйте ещё раз». | `telegram/service.ts` `applyFeedDecision` ~672-679 | T2 |
| 5 | Qwen Other: если после набора текста Enter не нажат (эхо не дождались, всплыл опрос Qwen), наблюдатель экрана закрывает карточку как «отвечено в терминале», повтор невозможен. | `feed/feed-service.ts` `refresh` ~2080-2100, `decideQwen` ~2114; `feed/qwen-prompt.ts` `typeOther` | T3 |
| 6 | Kimi: отпечаток показанной карточки (`pending.shown`) записывается один раз. Любой ввод в терминале или изменение размера PTY увеличивает `inputRevision`, и все решения по карточке после этого возвращают `stale` или `pending`. | `kimi/native-session.ts` `publishRequests` ~195, ~202; `stable()` ~624; `pty/pty-manager.ts` `input`, `resize` | T4 |
| 7 | Сообщение чата, которое хост отклоняет как `blocked` или `busy`, повторяется раз в секунду без предела, показывается как «Sending…» и не убирается. В логе хоста 1441 такая попытка, до 683 с подряд (сессии Kimi). | `desktop/src/renderer/lib/outbox.ts`, `chat/chat-outbox.ts` ~289-297, `chat/FeedList.tsx`, `chat/items/PromptItem.tsx` | T5 |

## Общие правила для исполнителей

- Одна задача — одна дорожка: свой git worktree и своя ветка от интеграционной. Работать только в своём
  worktree. Основную папку проекта, чужие worktree и интеграционную ветку не трогать. Не делать push.
- Сначала тест, который падает на неизменённом коде, потом правка. Если тест на воспроизведение
  проходит на неизменённом коде или условие задачи нельзя выполнить как написано — остановиться и
  сообщить, а не додумывать.
- Править только файлы из задачи. Соседний код не улучшать. `CHANGELOG.md` не трогать (задача T6).
- Новые строки интерфейса добавлять на английском и русском в тех же каталогах, что и соседние.
- Коммиты на английском, по одной законченной правке на коммит.
- Перед сдачей: указанные в задаче тесты, проверка типов пакета и ESLint по изменённым файлам.
  В отчёте — карточка влияния (Goal, Behaviour, Numbers, Screens, For the human, Risk, Cost, Verdict)
  и раздел Not verified.

Команды (из корня своего worktree):

- host: `pnpm --filter @parley/host exec vitest run <пути>`, `pnpm --filter @parley/host exec tsc -p tsconfig.json --noEmit`
- desktop: `pnpm --filter @parley/desktop exec vitest run <пути>`, `pnpm --filter @parley/desktop typecheck`
- ESLint: `pnpm exec eslint <изменённые файлы>`

## T1. Telegram: кнопки по вариантам провайдера и значения полей

Файлы: `packages/host/src/telegram/cards.ts`, `callbacks.ts`, `service.ts`; тесты `cards.test.ts`,
`callbacks.test.ts`, `service.test.ts`, новый `provider-decisions.test.ts`.

Образец поведения — окно: `desktop/src/renderer/chat/cards/PermissionCard.tsx` (кнопка на каждый
`permissionOptions`, решение `{ kind: 'permission', behavior, optionId }`) и `QuestionCard.tsx`
(`values[field.id] = option.value ?? option.label`, «Other» скрыт у вопроса с `field`).

Поведение:

1. Карточка разрешения с непустым `permissionOptions`:
   - клавиатура — по одной кнопке в строке на каждый показываемый вариант, текст — `name` варианта
     (обрезка существующей `label`), код кнопки `x<index>`, где `index` — номер варианта в
     `card.permissionOptions`; в `CALLBACK_CODES` добавить `permissionOption(index)`;
   - показываются все варианты, кроме одного случая: у карточек с `cardId`, начинающимся на `kimi:`,
     вариант с `kind === 'reject_always'` не показывается (это «Reject with feedback», хост намеренно
     оставляет его терминалу);
   - `feedDecisionFor(card, 'x<index>')` возвращает
     `{ kind: 'permission', behavior: kind начинается с 'allow_' ? 'allow' : 'deny', optionId }`;
   - для такой карточки коды `a`, `A`, `d` дают `null`; `x<index>` вне диапазона, на скрытый вариант
     или на карточку без `permissionOptions` — `null`.
2. Карточка разрешения без `permissionOptions` — без изменений (существующие тесты не менять).
3. Вопрос с `field`:
   - кнопки «Other» у такого вопроса нет;
   - итоговое решение несёт `values`: для каждого вопроса с `field` —
     `values[field.id] = option.value ?? option.label` того варианта, чей `label` равен собранному
     ответу; `answers` остаются как сейчас. Сделать чистой функцией в `cards.ts` и применить в
     `applyFeedDecision` к итоговому решению перед `deps.feed.decide` — и для одного вопроса, и для
     нескольких. У карточек без `field` поле `values` не добавляется.
   - у карточек с `cardId` на `kimi:` последний вариант с подписью `Other` не показывается, его код даёт
     `null`: это добавленная хостом строка экрана Kimi (`kimi/native-screen.ts` `kimiQuestionMenu`), по
     ней хост только открывает редактор в терминале (`native-session.ts` ~650), а у телефона терминала нет.
4. Карточка, на которую Telegram ответить не может, уходит без кнопок (существующая ветка
   `buttons: false`, текст `waitingAtMac`). Чистая функция в `cards.ts`, учитывается в обоих местах
   вызова `sendFeedCard` в `service.ts` (сейчас там только `decisions !== 'terminal'`). Не может:
   - вопрос с `field`, у которого `type !== 'choice'` или `multiSelect === true`;
   - карточка плана с `review !== undefined`;
   - карточка разрешения с `permissionOptions`, у которой после отбора не осталось вариантов.

Приёмка:

- `cards.test.ts`: карточка в форме Qwen (варианты `1 allow_once`, `2 allow_always`, `3 allow_always`,
  `4 reject_once`) даёт 4 кнопки `x0..x3`; `x0` → allow с `optionId: '1'`; `x3` → deny с
  `optionId: '4'`; `a` → `null`. Карточка `kimi:approval_…` с 4 вариантами, включая `reject_always`,
  даёт 3 кнопки, код скрытого варианта → `null`. Вопрос `kimi:` с вариантами `Alpha`, `Beta`, `Other`
  даёт 2 кнопки, код `q2` → `null`; тот же вопрос без префикса `kimi:` даёт 3 кнопки. Вопрос с `field`: кнопки Other нет, значения берутся
  из `value`, когда оно отличается от `label`. Все случаи «без кнопок».
- `provider-decisions.test.ts` — настоящие функции провайдеров, чтобы форма решения больше не
  разошлась молча:
  - Grok: карточка из `grokCard` по запросу `session/request_permission`; для каждой кнопки клавиатуры
    `grokAnswer(card, request, feedDecisionFor(card, code), at)` определён, а `respond` получает
    `optionId` этого варианта;
  - Qwen: `recogniseQwenPrompt` на экране подтверждения shell из `feed/qwen-prompt.test.ts`
    (тест с «Allow execution of: 'touch'?», ~405-450; экран скопировать в новый тест);
    `answerQwenPrompt(prompt, feedDecisionFor(prompt.card, 'x0'), io)` возвращает `true` и пишет `'1'`.
- `service.test.ts`: нажатие кнопки варианта вызывает `feed.decide` с `optionId` и закрывает карточку
  квитанцией «разрешено»/«запрещено»; вопрос с `field` (id `answer`, варианты `A`, `B`), нажатие `q1`
  → `feed.decide` получает `{ kind: 'question', answers: { <вопрос>: 'B' }, values: { answer: 'B' } }`;
  карточка, на которую ответить нельзя, отправлена без клавиатуры.
- `pnpm --filter @parley/host exec vitest run src/telegram` — зелёный; типы и ESLint чистые.

## T2. Telegram: «ответ отправлен, ждём подтверждения»

Делается после T1 в той же дорожке (те же файлы).

Файлы: `packages/host/src/telegram/service.ts`, `texts.ts`; тесты `service.test.ts` или
`codex-round-trip.test.ts`.

Поведение: в `applyFeedDecision`, когда `deps.feed.decide` вернул
`{ applied: false, state: 'pending', awaitingConfirmation: true }`:

- запись аудита — `result: 'submitted (awaiting confirmation)'`;
- у записи карточки снимается `wait` (если был), чтобы следующий текст не ушёл в эту карточку;
- карточка не закрывается: её закроет дельта ленты (ответ подтверждён — квитанция «отвечено», ход
  кончился — «срок истёк»), как сейчас;
- возвращается новый текст `answerSubmitted`: EN «Answer sent. Waiting for the agent to confirm.»,
  RU «Ответ отправлен. Ждём подтверждения агента.»; `onApplied` не вызывается.

Остальные ветки, включая `notReadyYet` для `pending` без флага, не меняются.

Приёмка:

- тест: `feed.decide` возвращает результат с `awaitingConfirmation` → в ответе на нажатие новый текст,
  не `notReadyYet`; запись карточки на месте; в аудите `submitted (awaiting confirmation)`;
- тест: тот же результат на текстовый ответ (путь Other) → `wait` снят, владельцу ушло одно сообщение
  с новым текстом;
- тест: последующая дельта ленты с отвеченной карточкой закрывает её квитанцией;
- `pnpm --filter @parley/host exec vitest run src/telegram src/english-text.test.ts src/locale.test.ts`
  — зелёный; типы и ESLint чистые.

## T3. Qwen: восстановимый ответ Other

Файлы: `packages/host/src/feed/qwen-prompt.ts`, `packages/host/src/feed/feed-service.ts` (только
`decideQwen` и `refresh` ожидания Qwen); тесты `qwen-prompt.test.ts`, `feed-service-qwen.test.ts`.

Сейчас: `typeOther` нажимает цифру своей строки, печатает текст, ждёт эхо и жмёт Enter. Если после
набора Enter не нажат, `decideQwen` возвращает `pending`, а `refresh` видит выбранную свою строку,
считает, что человек печатает в терминале, закрывает карточку как `elsewhere` и ставит
`decisions: 'terminal'`. Повторить ответ из чата нельзя.

Поведение:

1. `answerQwenPrompt(prompt, decision, io, options?: { resume?: boolean })`. При `resume: true`, свой
   ответ на вопрос с одним выбором, своя строка уже выбрана:
   - в строке пустая подсказка (`customLabel`) → напечатать текст без нажатия цифры, дальше как сейчас;
   - в строке текст, для которого выполняется нынешнее правило эха (видимая часть непуста и ответ
     оканчивается ею) → ничего не печатать, дождаться устойчивого эха и нажать Enter;
   - иначе → `false`, в PTY ничего не уходит.
   Без `resume` поведение ровно прежнее (существующие тесты не менять). Мультивыбор под `resume`
   не поддерживается.
2. `decideQwen`: помнить на ожидании, что редактор своей строки оставила неудачная попытка хоста —
   попытка писала клавиши, вопрос с одним выбором, после неудачи экран показывает тот же вопрос
   (тот же отпечаток) с выбранной своей строкой. Привязать отметку к объекту `prompt`. Следующая
   попытка по этому `prompt` идёт с `resume: true`. Отметка снимается при успехе и при смене или
   снятии вопроса.
3. `refresh`: пока отметка стоит и экран показывает тот же вопрос с выбранной своей строкой, карточка
   остаётся `pending`, `decisions` остаётся `window`. Редактор, открытый человеком (отметки нет),
   закрывает карточку как сейчас.
4. Ожидание эха после набора текста — до 3 с (сейчас 24 × 40 мс). Остальные ожидания не менять.
5. Отметка действует, только пока в терминал никто не печатал: вместе с ней запоминается
   `rawInputRevision` PTY на момент конца неудачной попытки. Если значение изменилось, отметка снимается:
   редактор в руках человека, `refresh` закрывает карточку как сейчас, повтор с `resume` не идёт.
   Причина: правило эха сверяет только видимый хвост текста, и чужой текст, совпавший с хвостом ответа,
   ушёл бы вместо ответа.

Приёмка:

- `qwen-prompt.test.ts`:
  - `resume`, в редакторе весь короткий ответ → пишется только `\r`, результат `true`;
  - `resume`, в редакторе хвост длинного ответа (50 колонок) → только `\r`;
  - `resume`, редактор пуст → текст и `\r`, цифра не нажимается;
  - `resume`, в редакторе чужой текст → `false`, ничего не пишется;
  - без `resume`, редактор открыт → `false`, ничего не пишется (существующий тест);
  - эхо, появившееся через 1,5 с после набора, принимается.
- `feed-service-qwen.test.ts`:
  - попытка не дождалась эха → `decide` вернул `{ applied: false, state: 'pending' }`; после `refresh`
    карточка `pending`, не `elsewhere`; `decisions` — `window`;
  - повторный `decide`, когда экран показывает набранный текст → в PTY уходит Enter, карточка
    `answered`, результат `applied: true`;
  - после неудачной попытки человек отправил ответ в терминале (диалог исчез) → карточка `elsewhere`;
  - редактор открыл человек, попытки хоста не было → карточка `elsewhere` (как сейчас);
  - после неудачной попытки в терминал пришёл ввод (`rawInputRevision` вырос), в редакторе текст,
    совпадающий с хвостом ответа → карточка `elsewhere`, `decisions` — `terminal`, в PTY ничего не уходит.
- `pnpm --filter @parley/host exec vitest run src/feed/qwen-prompt.test.ts src/feed/feed-service-qwen.test.ts`
  — зелёный; типы и ESLint чистые.

## T4. Kimi: карточка не устаревает после ввода в терминале и изменения размера

Файлы: `packages/host/src/kimi/native-session.ts`; тесты — новый файл
`packages/host/src/kimi/native-session-card-refresh.test.ts`. Стенд собрать из существующих:
запрос одобрения через wire — как в `native-session-activity.test.ts`; подмена `inputRevision` и
`rawInputRevision` у `pty.manager.get`, помощники `raw()` и `resize()` — как в `fixture` из
`native-cache-hint.test.ts`. Существующие тесты не менять.

Сейчас: `publishRequests` записывает `pending.shown` один раз (`??=`, строки ~195 и ~202): поколение
PTY, `inputRevision` и отпечаток меню. `decide` требует, чтобы `inputRevision` и отпечаток совпадали
с записанными. `inputRevision` растёт при каждом вводе из терминала и при каждом изменении размера
PTY (`pty-manager.ts`, `input` и `resize`); отпечаток меню включает маркер выбранной строки. После
любого такого события решение по карточке возвращает `stale` или `pending` навсегда.

Шаг 0 — воспроизведение. Тест: карточка одобрения показана, затем изменение размера PTY и перерисовка
того же меню, затем `decide` с верным `optionId`. На неизменённом коде результат
`{ applied: false, state: 'stale' }`. Если тест на неизменённом коде проходит — остановиться и
сообщить: диагноз неверен.

Поведение: пока запрос не `acted` и его меню распознано на текущем экране, `publishRequests`
обновляет `pending.shown` текущими значениями (поколение, `inputRevision`, отпечаток) при каждом
вызове, а не только в первый раз. `decide` не меняется: он по-прежнему перечитывает меню, сверяет с
`shown`, а `stable()` защищает промежуток между последним чтением экрана и записью клавиши.

Приёмка:

- одобрение: изменение размера и перерисовка → `decide` применён, в PTY ушла цифра варианта;
- одобрение: в терминале сдвинули выбор на другую строку (отпечаток изменился), экран перечитан →
  `decide` применён;
- вопрос: изменение размера и перерисовка → `decide` применён (цифра, экран проверки, Enter);
- защита сохранена: `inputRevision` вырос, а экран после этого не перечитывался → `stale`;
- запрос с `acted` не обновляется и карточкой не публикуется (как сейчас);
- `pnpm --filter @parley/host exec vitest run src/kimi` — зелёный; типы и ESLint чистые.

## T5. Чат: ожидающее сообщение можно убрать

Файлы: `packages/desktop/src/renderer/lib/outbox.ts`, `chat/ChatView.tsx`, `chat/FeedList.tsx`,
`chat/items/PromptItem.tsx`, `shared/catalogs/workspace.ts` (EN и RU); тесты `lib/outbox.test.ts`,
`chat/FeedList.test.tsx`, при необходимости `chat/chat-outbox.test.ts`.

`lib/outbox.ts` общий с отправкой в комнаты (`components/rooms/room-outbox.ts`): поведение комнат не
меняется, их тесты остаются зелёными без правок.

Поведение:

1. `lib/outbox.ts`: состояние получает `retrying` (ключ → id элемента, чья попытка вернула `retry`).
   Отметка ставится при первом исходе `retry` и держится, пока элемент не ушёл, не отказал и не убран.
2. `remove(key, id)` для элемента с отметкой `retrying` срабатывает всегда:
   - между попытками — сразу: элемент убран, `flying` и `retrying` сняты, очередь идёт дальше,
     продолжение после `wait()` ничего не запускает;
   - во время попытки — как только эта попытка вернёт `retry`; если она вернёт `sent`, сообщение ушло
     и элемент обрабатывается как отправленный.
   Элемент в полёте без отметки `retrying` (первая попытка) по-прежнему не убирается.
3. Окно: строка очереди с отметкой `retrying` показывает подпись `S.outbox.waitingAgent`
   (EN «Waiting for the agent», RU «Ждём агента») и кнопку ×; «Sending…» и «Send now» у неё нет.
   Подпись не мигает между попытками. Строка первой попытки по-прежнему «Sending…».
   `PromptItem` не рисует кнопку «Send now» без обработчика.
4. Частота повторов, затвор очереди и разбор исходов в `chat-outbox.ts` не меняются.

Приёмка:

- `outbox.test.ts`: элемент в цикле `retry` убирается; после этого попытка не запускается повторно;
  следующий элемент очереди уходит; × во время повторной попытки убирает элемент, когда она вернула
  `retry`; элемент первой попытки в полёте не убирается; существующие тесты проходят без правок;
- `FeedList.test.tsx`: строка с отметкой показывает новую подпись и ×, без «Send now» и «Sending…»;
- `pnpm --filter @parley/desktop exec vitest run src/renderer/lib/outbox.test.ts src/renderer/chat`
  — зелёный; `pnpm --filter @parley/desktop typecheck` и ESLint чистые.

## T6. CHANGELOG

После приёмки T1–T5 и слияния дорожек, на интеграционной ветке: записи в `## Unreleased` файла
`CHANGELOG.md` на английском, по образцу соседних — по одной на видимое человеку изменение T1–T5.

## Дорожки и порядок

| Дорожка | Ветка | Задачи |
|---|---|---|
| A | `fix/af-telegram-decisions` | T1, затем T2 |
| B | `fix/af-qwen-other-recovery` | T3 |
| C | `fix/af-kimi-card-refresh` | T4 |
| D | `fix/af-chat-outbox-waiting` | T5 |

Дорожки A–D независимы по файлам и идут параллельно. Исполнители — Sonnet (роль Executor).
T6 — после слияния всех дорожек в `fix/answer-delivery-telegram`.

## Проверка лидом

- Разбор diff каждой дорожки против условия задачи; лишние правки возвращаются.
- Запуск тестов дорожки, проверки типов и ESLint у себя, а не по отчёту исполнителя.
- После слияния: `src/telegram`, `src/feed`, `src/kimi` хоста, `src/renderer/chat` и
  `src/renderer/lib` окна, проверка типов обоих пакетов.
- Повтор воспроизведения из диагноза на настоящих функциях: решение Telegram принимается Grok и Qwen;
  Qwen Other после неудачной попытки доводится повторной.

## Не входит в план

- Kimi: свой ответ (Other) из карточки чата. Хост нажимает клавишу Other и оставляет ввод терминалу;
  чтобы печатать текст из чата, нужен снимок живого экрана Kimi, которого нет.
- Grok: карточки плана в Telegram. После PR #290 Grok на macOS работает только в Terminal, карточек
  нет; по этому плану такая карточка уходит без кнопок.
- Telegram: многострочный текст в ответе Other; подпись «Ответ уже дан на Mac» для состояния `stale`.
- Codex: свой ответ в режиме плана помечается отвеченным до набора; у «Waiting for Codex to confirm»
  нет выхода.
- Запись исходов `feed.decide` в лог хоста.
- Выпуск релиза и слияние PR #290 — решение человека.
