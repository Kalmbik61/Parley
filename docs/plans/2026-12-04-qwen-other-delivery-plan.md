# План: ответ «Other» в Qwen не отправляется (длинный текст не проходит проверку эха)

Дата: 2026-12-04. Ветка: `fix/qwen-other-delivery` (база `origin/master`, тег v0.42.0).
Жалоба человека: «с некоторыми вопросами квен — если выбрать Other, ответ не уходит,
нужно в терминале повторно нажать отправить». Диагноз подтверждён (s-759).

## Корневая причина

`answerQwenPrompt` → `typeOther` (`packages/host/src/feed/qwen-prompt.ts:243-255`)
печатает текст в поле «Other» и ждёт ТОЧНОГО эха всей строки:

```ts
const echoed = (s) => valid(s) && s.rows.at(-1)!.selected && s.rows.at(-1)!.label === '> ' + text;
return await waitFor(echoed) && send('\r', echoed);
```

Установленный Qwen Code 0.27.2 рендерит поле «Other» компонентом `TextInput` с
`inputWidth: 50` и `viewport: {height: 1, width: 50}` (подтверждено в бандле
`~/.local/lib/qwen-code/lib/chunks/chunk-ABEBQNYK.js`: `TextInput ... inputWidth:50`,
`useTextBuffer ... viewport`, курсор в конце — `initialCursorOffset: value.length`).
Длинный текст показывается окном ~50 символов у курсора (хвост), а не целиком.
Поэтому для ответов длиннее окна `label === '> ' + text` не выполняется никогда,
`waitFor` истекает (~1 с), Enter НЕ нажимается. Текст остаётся в поле — человек
дожимает Enter в терминале. Короткие ответы проходят — отсюда «с некоторыми вопросами».

Существующие тесты (`qwen-prompt.test.ts`, 'types the unmatched remainder…',
'types an answer that matches no label…') используют короткие тексты и фикстуру,
где эхо показывает текст целиком — баг не покрыт.

## Решение

Файл: `packages/host/src/feed/qwen-prompt.ts`, функция `typeOther`.

Заменить требование полного эха на проверку, совместимую с окном просмотра:
- поле «Other» выбрано (`selected`) и больше не пустой placeholder
  (`customLabel` не матчит label без префикса '> ');
- видимое эхо согласовано с ответом: видимая часть — суффикс ответа
  (курсор в конце, окно показывает хвост): `text.endsWith(label.slice(2))`,
  либо полное совпадение для коротких ответов;
- показ стабилен (два последовательных одинаковых чтения), чтобы не нажать Enter
  на середине набора;
- затем `send('\r', …)` с той же проверкой.

Точную форму проверки (суффикс/стабильность/символ курсора) подтвердить реальным
экраном: один короткий probe-ход qwen (задача агенту: «Call ask_user_question once
with options and an Other choice, then stop»), снять экран PTY после ввода длинного
ответа (>50 символов) через стаб/лабораторию по образцу существующих тестов.
Если живой probe недоступен — синтетическая фикстура, точно воспроизводящая окно
50 символов с курсором в конце (логика TextInput подтверждена выше). Не угадывать
символ курсора: взять из реального экрана или из рендера бандла.

Не менять: распознавание диалога (`recogniseQwenPrompt`), путь multiSelect,
permission-строки, review-путь, `validText`, лимиты. Поведение коротких ответов
сохраняется.

## Критерии приёмки

1. Новый регрессионный тест: ответ «Other» длиннее 50 символов (одиночный выбор) —
   `answerQwenPrompt` возвращает true, последняя запись write — `'\r'`; фикстура
   эха показывает окно/хвост текста, а не полную строку.
2. То же для multiSelect с длинным Other (путь `typeOther` с valid-проверкой checked).
3. Короткий Other и выбор подписи продолжают работать (существующие тесты зелёные).
4. Ответ, который не набрался/поле не выбрано, не отправляется (защита от Enter
   на чужом черновике сохранена).
5. `pnpm --filter @parley/host build` и
   `pnpm --filter @parley/host exec vitest run src/feed/qwen-prompt.test.ts src/feed/feed-service-qwen.test.ts`
   зелёные; eslint на изменённых файлах без новых замечаний.

## Вне объёма

- Codex-доставка вопросов (отдельная задача fix/codex-question-delivery).
- Grok (fix/grok-terminal-only), сборка приложения, push/PR.
- Правки `~/.qwen`, `~/.grok`, `/Applications`, чужих worktree и основной копии.

## Порядок работы

1. `pnpm install --prefer-offline` в корне worktree.
2. Подтвердить форму эха (probe или точная синтетика), реализовать, тесты по критериям.
3. Коммит на английском: `fix(host): submit long Qwen Other answers despite the 50-column input viewport`.
4. `report(done)` с хвостом тестов, хешем коммита, impact card.