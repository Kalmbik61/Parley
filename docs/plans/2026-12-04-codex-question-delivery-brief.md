# Бриф: вопросы Codex не доходят до Chat / ответы из Chat не доходят до Codex

Дата: 2026-12-04. Ветка: `fix/codex-question-delivery` (база `origin/master`, тег v0.42.0).
Жалоба человека: «вопросы и ответы в кодекс не доходят. Приходится переключать
вкладку на терминал и там отвечать». Роль: debugger — установить причину по живым
экранам и проверить focused repair. Причина, по которой задачу ведёт senior: без
живого захвата экрана спецификация невозможна (именованный случай PARLEY.md).

## Что уже известно (s-759, не переисследовать)

- Установлен codex-cli 0.166.0 (`~/.codex/packages/standalone/current`, обновлён 3 ноября).
  Настройка `codexWriteApprovals: 'auto'` (порог CODEX_AUTO_MIN_VERSION 0.162.0 пройден).
- Два пути вопросов Codex:
  1. Синхронная форма «Question 1/1 … tab to add notes | enter to submit answer» —
     реальные фикстуры v0.166.0 от 25 ноября:
     `packages/core/src/feed/codex/__fixtures__/prompts/question-*.txt`;
     парсер/доставка: `apply-terminal-prompt.ts`, `terminal-answer.ts`,
     `decideTerminalPrompt`/`decideStartupPrompt` (`feed-service.ts:1336-1412`).
  2. Асинхронная очередь «• Queued follow-up inputs» — парсер
     `packages/core/src/feed/codex/follow-up-screen.ts` (FOOTER regex
     `enter submit ⌃] skip ⇧→ main prompt (⇧← next question)?`), доставка
     `packages/host/src/feed/codex-follow-up.ts` (`submitCodexFollowUp`),
     `decideCodexFollowUp` (`feed-service.ts:1414`). Тесты очереди — СИНТЕТИЧЕСКИЕ
     (`codex-follow-up.test.ts`: header/footer константы, '3. Other' → '3. <text>'),
     живых захватов очереди в фикстурах нет.
- Строки бинаря 0.166.0 расходятся с ожиданиями парсера/доставки:
  - `'Other (write an answer)'` — доставка ждёт placeholder ровно `'Other'`
    (`codex-follow-up.ts`, `placeholder = other ? 'Other' : 'Type your answer'`);
  - `'Type your answer (optional)'` — доставка ждёт `'Type your answer'`;
  - футерные константы бинаря включают `prev question` и `next question`,
    `skip_question`, `main prompt` — точная раскладка футера неизвестна;
    FOOTER regex может не совпадать → карточка не появляется в Chat вовсе;
  - `'Answer too long; shorten it before sending'` — у Codex есть лимит длины
    ответа; длинный ответ может не отправляться даже после Enter;
  - `'Expand terminal to read the entire option'` — опции обрезаются в узком
    терминале; `matches()` требует точных подписей → навигация может отказывать.
- Следы в логе хоста: два `feed.decide` ~1 с с ответом 35 байт
  (`{"applied":false,"state":"pending"}`) — 2026-12-03T16:46 и 2026-12-04T05:14.

## Задача

1. Живой захват (экономно: недельная квота codex <25%, максимум 2 коротких probe-хода,
   промпты вида «Call request_user_input_async once asking which color I prefer
   (red, green, blue), then stop»; PTY 120x40 и 80x24, по образцу фикстур).
   Снять экраны: очередь свёрнута, очередь открыта, свободный ввод, выбранный Other,
   набранный текст (короткий и длинный), футер. Если async-очередь не воспроизводится —
   зафиксировать это и проверить синхронную форму тем же probe.
2. Сравнить реальные экраны с `readCodexFollowUpScreen` и `submitCodexFollowUp`
   (и синхронный путь, если жалоба о нём): найти точные расхождения
   (футер, placeholder, Other-подпись, обрезка опций, лимит длины, эхо ввода).
3. Focused repair: минимальная правка парсера/доставки под реальный 0.166.0,
   без переписывания путей. Регрессионные фикстуры — из живых захватов
   (в `__fixtures__/prompts/`, имена по образцу существующих).
4. Проверка: целевые тесты host/core зелёные, сборка host/core зелёная,
   eslint на изменённых файлах. По возможности — живой повтор: ответ из Chat
   доходит до агента (карточка answered).

## Ограничения

- Не трогать Grok/Qwen-пути, чужие worktree, основную копию, `~/.codex` конфиги,
  `/Applications`. Не push. Коммиты на английском в `fix/codex-question-delivery`.
- Если причина не подтверждается живым экраном — report с фактами и гипотезами,
  не чинить наугад.
- `report(done/failed)` с захватами (пути), хешами коммитов, хвостами тестов,
  impact card; непроверенное — «not verified» с причиной.

## Уточнённая правка по живому захвату (s-764)

Дополнительные два probe-хода явно разрешены человеком. Launcher сменился на
0.174.0; последний probe закреплён абсолютным путём к сохранённому 0.166.0.
Живой 0.166.0: второй вопрос имеет футер `⇧→ prev question` и пустую строку после
`2 of 2`. Текущий парсер возвращает null. При уже открытой второй странице
доставка также должна уметь вернуться к первой. `Other` и `Type your answer`
совпадают с кодом; менять их по строкам бинаря не нужно.

План минимальной правки:
1. `follow-up-screen.ts`: принять наблюдаемый prev question и пустую строку после
   позиции; вернуть признак доступности перехода назад, сохранив строгий футер.
2. `codex-follow-up.ts`: разрешить проверенный переход назад; ограничить повторные
   переходы, сохранив проверку вопроса и опций перед записью.
3. Фикстуры из `docs/research/codex-question-delivery-2026-12-04/active`:
   падающий replay доставки вперёд/назад и разбора второй страницы должен пройти.
   Реальные записи вопроса/accepted/reply должны дать pending → answered.
4. Проверить целевые host/core тесты, сборку и ESLint. Новых model probe не делать.

Длинная вставка 1400 символов скрывается как `[Pasted Content 1400 chars]`.
Автоматический Enter без полного эха не разрешаем: это отдельное ограничение,
а не основание ослаблять проверку чужого черновика. Ответ из самого Chat после
правки остаётся not verified из-за исчерпания разрешённых probe-ходов.
