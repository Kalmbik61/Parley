# 12.0: дома CLI, вход и инструменты разработки

Дата: 2026-12-11. Ведущий: s-986 (Claude Opus 5.5). Без моделей. Часть опытов 12.0 плана
`docs/plans/2026-12-11-own-sandbox-plan.md`; вторая часть (профиль, LaunchServices, прокси, git, `sandbox_check`) — у
s-1035. Содержимое файлов входа не печаталось: смотрелись только имена ключей и сроки жизни токенов, вычисленные на месте.

## Вердикт

Переменные дома работают у всех четырёх CLI. Вариант «без возврата» (Р4) годится для Codex и не годится для Kimi и Qwen:
их токен доступа живёт 15 минут, и запуск длиннее 15 минут обновит токен внутри песочницы. Для них нужен строгий возврат
или отдельное решение до задач 12.8 и 12.9.

## Дома CLI

| CLI | Переменная | Проверка с пустой папкой | Вход |
|---|---|---|---|
| Claude 2.1.345 | `CLAUDE_CONFIG_DIR` | `claude auth status` — `loggedIn: false` (без неё — `true`) | подписка — связка ключей macOS, не файл (Р5, путь «б») |
| Codex 0.174 | `CODEX_HOME` | `codex login status` — `Not logged in` (без неё — `Logged in using ChatGPT`) | `auth.json`: `tokens.{id_token, access_token, refresh_token, account_id}`, `last_refresh` |
| Kimi | `KIMI_CODE_HOME` | `kimi doctor` читает `config.toml` и `tui.toml` из новой папки | `credentials/kimi-code-env-<hash>.json`: `access_token`, `refresh_token`, `expires_at`, `expires_in`; рядом пустой `oauth/kimi-code-env-<hash>` (назначение не выяснено) |
| Qwen 0.29.6 | `QWEN_HOME`, `HOME` | `qwen sandbox` читает `tools.executionSandbox` из `settings.json` новой папки (обе переменные) | `subscription_credentials.json`: `tokens.{access_token, refresh_token, expires_in, expiresAt}`, `settings.json` — тип входа `qwen-subscription` |

## Срок жизни токена доступа

| CLI | Срок жизни | Запуск до 60 минут без обновления |
|---|---|---|
| Codex | 864000 с (10 суток) по `exp − iat` токена доступа; `id_token` — 3600 с, истёк | да, если CLI не обновляет по возрасту `last_refresh` (не измерено) |
| Kimi | `expires_in` 900 с | нет |
| Qwen | `expires_in` 900 с | нет |
| Claude по подписке | не смотрелся (связка ключей) | путь «б»: `claude setup-token`, токен на год в окружении |

Токены Kimi и Qwen у человека сейчас истёкшие (Kimi — около 28 ч назад, Qwen — около 2 ч): при следующем старте CLI
обязан их обновить, так что первый же запуск в песочнице обновит вход.

## Каталоги установки (белый список чтения, Р7)

| CLI | Исполняемый файл | Что открыть на чтение |
|---|---|---|
| Claude | `~/.local/bin/claude` → `~/.local/share/claude/versions/2.1.345` | `~/.local/share/claude/versions` |
| Codex | `~/.local/bin/codex` → `~/.codex/packages/standalone/releases/0.174.0-aarch64-apple-darwin/bin/codex` | `~/.codex/packages` — только эту папку, не `~/.codex` (там `auth.json`) |
| Kimi | `~/.kimi-code/bin/kimi` (Mach-O) | `~/.kimi-code/bin` — не `~/.kimi-code` (там `credentials`) |
| Qwen | `~/.local/bin/qwen` | `~/.local/bin/qwen`, `~/.local/lib/qwen-code` |

У Codex и Kimi программа и вход лежат в одной папке — белый список должен быть по подпапкам, не по корню.

## Инструменты разработки

На машине: node, npm, pnpm, corepack — `~/.nvm`; python3, pip3, go, git, brew — `/opt/homebrew`; uv — `~/.local/bin`;
cargo и rustup не установлены. Первый `git` в `PATH` — `/opt/homebrew/bin/git`.

| Инструмент | Читать из настоящего дома | Куда пишет без настройки | Перенос в `state` (проверено) |
|---|---|---|---|
| node, npm | `~/.nvm` | `~/.npm` | `npm_config_cache` |
| pnpm | `~/.nvm` | `~/Library/pnpm` | `npm_config_store_dir` |
| python3, pip3 | `/opt/homebrew` | `~/Library/Caches/pip` | `PIP_CACHE_DIR` |
| uv | `~/.local/bin/uv` | `~/.cache/uv` | `UV_CACHE_DIR` |
| go | `/opt/homebrew` | `~/go`, `~/Library/Caches/go-build` | `GOPATH`, `GOCACHE`, `GOMODCACHE` |
| cargo, rustup | — | — | не установлены, не проверено |

Каждая переменная проверялась ответом самого инструмента (`npm config get cache`, `pnpm config get store-dir`,
`pip3 cache dir`, `uv cache dir`, `go env`). Если подменить только `HOME`, npm, pip и go сами уходят в новый дом
(`<дом>/.npm`, `<дом>/Library/Caches/...`), так что `HOME` = `state/home` закрывает их и без отдельных переменных; явные
переменные нужны для pnpm и uv, у которых путь может быть задан в настройках человека.

## Не проверено

- Ротация refresh-токена на сервере у Codex, Kimi и Qwen (без живого обновления не проверить).
- Обновляет ли Codex токен по возрасту `last_refresh` при свежем токене доступа.
- Блокировки входа: поверхностный поиск по сборке Qwen и строкам Kimi файлов блокировки не нашёл; назначение пустого
  `~/.kimi-code/oauth/kimi-code-env-<hash>` не выяснено.
- Где хранится вход Claude при `CLAUDE_CONFIG_DIR` (имя записи в связке ключей).
- Использует ли Qwen связку ключей (в сборке есть `keytar`).
- cargo и rustup.
