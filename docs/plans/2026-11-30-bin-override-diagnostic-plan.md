# План: диагностика оверрайда бинаря (бэклог b-064)

Дата: 2026-11-30. Основание: диагностика s-702 (рабочее пространство w-0054).

## Проблема

Переменная-оверрайд `PARLEY_<CMD>_BIN` (прежняя `HARNAS_<CMD>_BIN`) важнее PATH
(`resolveRunnerBinary` в `packages/core/src/work/find-binary.ts`). Если она указывает на
неисполняемый файл (реальный случай: `/dev/null`, унаследованный приложением из окружения
launchd при старте), все тексты отказа говорят «not found in PATH», хотя PATH ни при чём:

- `BinaryNotFoundError`: `Binary "/dev/null" was not found in PATH…` — вводит в ложную сторону;
- `providerReadinessError` (`packages/core/src/providers.ts`): `command claude is not in PATH — provider … unavailable`;
- итог установки (`packages/host/src/providers/install-run.ts`, ~строка 198):
  `The installer finished, but opencode was not found` — человек переустанавливает CLI впустую.

Цель: когда отказ вызван оверрайдом, каждый из этих текстов называет переменную и её значение
и говорит, что делать (снять переменную или указать настоящий бинарь). Поведение без оверрайда
не меняется.

## Задача 1 (единственная; исполнитель — junior-модель)

### Файлы

- `packages/core/src/work/find-binary.ts`
- `packages/core/src/work/find-binary.test.ts`
- `packages/core/src/providers.ts` (только `providerReadinessError`)
- `packages/core/src/providers.test.ts`
- `packages/host/src/providers/install-run.ts` (только ветка `BinaryNotFoundError` после установки)
- `packages/host/src/providers/install-run.test.ts`

### Решение

1. `find-binary.ts`:
   - знать, какая переменная дала значение: тот же порядок, что у `envRaw`
     (`packages/core/src/names.ts`): сначала `PARLEY_<CMD>_BIN`, потом `HARNAS_<CMD>_BIN`;
   - при провале оверрайда в `resolveRunnerBinary` бросать ошибку, которая называет переменную
     и значение. Класс `BinaryNotFoundError` обязан остаться совместимым: `instanceof
     BinaryNotFoundError` проверяют `install-run.ts`, `versions.ts` и другие вызовы — подкласс
     или необязательный параметр конструктора, на усмотрение исполнителя;
   - текст (английский, в стиле существующих сообщений): переменная, значение, что оверрайд
     используется вместо PATH, и действие — снять переменную или указать исполняемый файл.
     Пустое значение (тестовое «отключение» провайдера) покрывается тем же текстом.
2. `providers.ts`, `providerReadinessError`: необязательный третий параметр `env`
   (по умолчанию `process.env`); в ветке `needs === 'cli'`, если оверрайд задан, вернуть текст
   с именем переменной (переиспользовать сообщение из `find-binary.ts`, не дублировать строку).
   Существующие вызовы (`host.ts`, `mcp/tools.ts`) не менять.
3. `install-run.ts`: в ветке `BinaryNotFoundError` после выхода установщика, если ошибка несёт
   сведения об оверрайде, добавить их в `error` итога (например, приписать `error.message`);
   без оверрайда — прежний текст.

### Критерии приёмки

- Тест `find-binary.test.ts`: `PARLEY_CLAUDE_BIN=/dev/null` → `resolveRunnerBinary` отказывает,
  ошибка `instanceof BinaryNotFoundError`, сообщение содержит `PARLEY_CLAUDE_BIN` и `/dev/null`.
- Тест: задан только `HARNAS_CLAUDE_BIN` → сообщение называет `HARNAS_CLAUDE_BIN`.
- Тест: пустое значение оверрайда → сообщение называет переменную.
- Тест `providers.test.ts`: `providerReadinessError` при `needs: 'cli'` и оверрайде в `env`
  называет переменную; без оверрайда — прежний текст.
- Тест `install-run.test.ts`: установщик-стаб выходит с 0, оверрайд `/dev/null` →
  `ok: false`, `error` называет переменную. Существующий тест со `stringContaining('was not found')`
  остаётся зелёным.
- Все существующие тесты `@parley/core` и `@parley/host` зелёные; eslint на изменённых файлах чистый.

### Проверка

В этом worktree: `pnpm install --frozen-lockfile`, затем
`pnpm --filter @parley/core test` и `pnpm --filter @parley/host test`,
eslint на изменённых файлах. Сборку desktop и полный typecheck не запускать (долго, не нужно).

### Вне объёма (не делать)

- Тултип строки статуса (`providerNotFoundTitle`) и карточка провайдера: они не получают причину
  от хоста; проброс причины — отдельное протокольное изменение.
- Переснятие окружения оболочки на Restart host.
- Любые изменения поведения запуска, поиска по PATH, установки.
- Push, PR, слияние — только по указанию человека.

### Коммит

Один conventional-коммит на английском, например
`fix(providers): name the binary override in not-found diagnostics`; план-файл включить в коммит.
