# T3.6: где Grok и Kimi держат MCP-серверы и можно ли отключить один на запуск

Задача T3.6 плана `docs/plans/2026-12-04-mcp-registry-plan.md` (§4.6 — таблица форматов, §4.8 — дубликаты).
Проверено на этой машине: `grok 1.0.97 (945b2101f8a1)` (`grok --version`), `kimi 2.8.1` (`kimi --version`).
Никаких изменений в конфиги человека не вносилось: все опыты шли в изолированных `GROK_HOME` и `HOME`
во временных папках, агенты с задачами не запускались.

## Grok

### Где лежит

| Слой | Путь | Область |
|---|---|---|
| основной | `~/.grok/config.toml`, таблицы `[mcp_servers.<имя>]` | user |
| проектный | `<каталог>/.grok/config.toml`, цепочка от `cwd` до корня git, глубже — важнее | project |
| совместимость | `~/.claude.json`, `~/.cursor/mcp.json`, `<проект>/.cursor/mcp.json`, `.mcp.json` корня проекта | user / project |
| плагины | `.mcp.json` включённых Claude-плагинов | user / project |
| организационный | `managed_config.toml`, `requirements.toml`, MDM | org |

`GROK_HOME` (`README.md:2555`, `05-configuration.md:864`) переносит домашнюю папку; по умолчанию `~/.grok`.
Организационных файлов на этой машине нет (`ls ~/.grok/managed_config.toml ~/.grok/requirements.toml` —
`No such file or directory`), в читателе они не разбираются.

Источники: `~/.grok/README.md` §MCP Servers (строки 2025–2130), `~/.grok/docs/user-guide/07-mcp-servers.md`
(строки 17–130, 141–149, 155–190, 288–305), `~/.grok/docs/user-guide/05-configuration.md` (строки 301–330,
896–929), `~/.grok/docs/user-guide/26-config-reference.md` (строки 186–196, 471–491).

Формат — TOML, близкий к Codex. Ключи одной записи (`26-config-reference.md:471–491`): `command`, `args`,
`env`, `cwd`, `url`, `headers`, `type`, `enabled`, `startup_timeout_sec`, `tool_timeout_sec`, `tool_timeouts`,
`bearer_token_env_var`, `bearer_token_file`, `oauth` (таблица), `oauth_client_id`,
`oauth_client_secret_env_var`, `oauth_scopes`, `headers_helper` / `headersHelper`, `expose_image_base64`,
`setup`. Плюс два ключа верхнего уровня: `disabled_mcp_servers` (`string[]`, «skip without deleting their
`[mcp_servers]` blocks») и `disabled_mcp_tools` (`map<string, string[]>`).

Как выглядит на диске — файл, который `grok mcp add` сам записал в изолированный дом
(`/tmp/grok-t36-add/home/config.toml`, команды `grok mcp add demo-stdio -- npx -y some-server`,
`grok mcp add --transport sse demo-sse https://example.com/sse`, `grok mcp add --transport http --header
"Authorization: Bearer ${DEMO_TOKEN}" demo-http https://example.com/mcp`, `grok mcp add -e API_KEY=… demo-env -- bin/tool`):

```toml
disabled_mcp_servers = ["demo-stdio"]        # после `grok mcp disable demo-stdio`

[mcp_servers.demo-stdio]
command = "npx"
args = [
    "-y",
    "some-server",
]
enabled = false

[mcp_servers.demo-sse]
url = "https://example.com/sse"
type = "sse"
enabled = true

[mcp_servers.demo-http]
url = "https://example.com/mcp"
enabled = true

[mcp_servers.demo-http.headers]
Authorization = "Bearer"

[mcp_servers.demo-env]
command = "bin/tool"
args = []
enabled = true

[mcp_servers.demo-env.env]
API_KEY = "secret-value"
```

То есть: stdio — `command` + `args`; HTTP — `url` без `type`; SSE — `url` + `type = "sse"`; `env` и `headers`
— таблицы (строкой или отдельным `[mcp_servers.<имя>.env]`). `grok mcp disable` пишет и
`disabled_mcp_servers = ["<имя>"]`, и `enabled = false` в этой записи, `grok mcp enable` убирает оба
(проверено: после `enable` в файле не осталось ни одной строки `disabled_mcp_servers`, все `enabled = true`).

`${VAR}` и `${VAR:-default}` в `url`, `command`, `args` и в значениях `env` и `headers` Grok раскрывает при
загрузке (`07-mcp-servers.md:378`) — значит читатель отдаёт имена ключей, а значение раскрывает перенос (T4.1),
как и требует §4.6.

Сводку по машине дают `grok mcp list [--json]` и `grok inspect [--json]`. В `--json` у записи есть поля
`command`/`url`, `args`, `env`, `headers`, `enabled`, `name`, `scope` (`user`|`project`) и `source` для
сторонних файлов (например `"source": "~/.cursor/mcp.json"`). В `grok inspect --json` серверы лежат в
`mcpServers` как `{name, transport: "stdio"|"http", target, source: {type, plugin_name|path}}`.

### Отключить один сервер на один запуск

**Флагом или переменной — нельзя.** В `grok --help` из опций про MCP только подкоманда `mcp`
(`grok --help | grep -in mcp` → `115:  mcp  Manage MCP server configurations`); `grok agent --help` и
`grok agent stdio --help` опций MCP не имеют. Полный список переменных окружения с `MCP` в имени из двоичного
файла (`strings ~/.grok/downloads/grok-macos-aarch64 | grep -oE 'GROK_[A-Z0-9_]*MCP[A-Z0-9_]*' | sort -u`):
`GROK_CLAUDE_MCPS_ENABLED`, `GROK_CODEX_MCPS_ENABLED`, `GROK_CURSOR_MCPS_ENABLED`,
`GROK_MANAGED_MCPS_ENABLED`, `GROK_MANAGED_MCP_GATEWAY_TOOLS_ENABLED`, `GROK_MANAGED_MCP_ALLOW_EXTERNAL_AUTH`,
`GROK_MAX_MCP_OUTPUT_BYTES`, `GROK_MCP_AUTO_RESTART`, `GROK_MCP_LIVENESS_WATCHERS`,
`GROK_MCP_PUSH_SERVER_STATUS`, `GROK_MCP_RECURSIVE_CONFIG_WATCH`, `GROK_MCP_SERVER_NAME`,
`GROK_MCP_SERVER_URL`, `GROK_MCP_STARTUP_TIMEOUT_SECS`. Ни одна не выключает сервер по имени;
`GROK_CLAUDE_MCPS_ENABLED` / `GROK_CURSOR_MCPS_ENABLED` выключают целый чужой источник
(`07-mcp-servers.md:303`).

**Оверлеем `GROK_CONFIG` / `GROK_CONFIG_PATH` — нельзя.** Allowlist оверлея — `models`, `features`,
суженный `toolset` и поля фильтра `shell_environment_policy`; «every other table is dropped at the choke
point» (`05-configuration.md`, раздел «Injecting config with `GROK_CONFIG`»). Проверено:

```text
$ cd /tmp/grok-t36-probe/proj && GROK_HOME=/tmp/grok-t36-probe/home timeout 30 grok mcp list
  probe_global: echo global
$ GROK_CONFIG='{"mcp_servers":{"probe_global":{"enabled":false}},"disabled_mcp_servers":["probe_global"]}' … grok mcp list
  probe_global: echo global
$ GROK_CONFIG_PATH=/tmp/grok-t36-probe/overlay.json … grok mcp list
  probe_global: echo global
```

Позитивный контроль, что `grok mcp list` оверлей читает: `RUST_LOG=warn GROK_CONFIG='{bad json' grok mcp list`
даёт `WARN config overlay is not valid JSON; ignoring the overlay source="GROK_CONFIG"`.

**Файлом проекта — можно, но полной копией записи.** В цепочке `.grok/config.toml` запись с тем же именем
важнее пользовательской (§4.6 приоритет: `cwd` > корень git > `~/.grok/config.toml`), и `enabled = false`
в ней сервер выключает — но только если запись полная:

| Опыт | Файл | Вывод `grok mcp list` | Вывод |
|---|---|---|---|
| baseline | user: `[mcp_servers.probe_global] command="echo" args=["global"]`, проекта нет | `probe_global: echo global` | включён |
| A | project: `disabled_mcp_servers = ["probe_global"]` | `probe_global: echo global` | ключ игнорируется (он читается только из пользовательского файла) |
| F | project: `[mcp_servers.probe_global] enabled = false` (без `command`) | `probe_global: echo global` | частичная запись не выключает |
| J | project: `[mcp_servers.probe_global] command="echo" args=["global"] enabled = false` | `probe_global: echo global (disabled, project)` | выключен |
| C | user: `disabled_mcp_servers = ["probe_global"]` | `probe_global: echo global (disabled)` | выключен |
| E | user: `[mcp_servers.probe_global] enabled = false` | `probe_global: echo global (disabled)` | выключен |

Команды опыта J:

```bash
printf '[mcp_servers.probe_global]\ncommand = "echo"\nargs = ["global"]\nenabled = false\n' > /tmp/grok-t36-probe/proj/.grok/config.toml
cd /tmp/grok-t36-probe/proj && GROK_HOME=/tmp/grok-t36-probe/home grok mcp list
#   probe_global: echo global (disabled, project)
```

Способ не «на запуск», а «на каталог»: файл надо положить в рабочую папку сессии (у Grok её задаёт `cwd`,
с которым хост запускает `grok agent stdio`; см. `GROK_ACP_ARGS` в `packages/core/src/grok-cli.ts:9`).
Для worktree, который принадлежит одной сессии, это и есть выключение на запуск; для запуска в своей
рабочей копии человека — запись файла в его проект.

### Что берёт читатель `packages/host/src/mcp-discovery/grok.ts`

`~/.grok/config.toml` (scope `user`) и `<project>/.grok/config.toml` (scope `project`), записи
`[mcp_servers.<имя>]`; проектная запись с тем же именем полностью заменяет пользовательскую; имена из
`disabled_mcp_servers` и записи с `enabled = false` помечаются `grok.enabled = false`. `command` → stdio,
`url` → `http`, `url` + `type = "sse"` → `sse`. Совместимые источники (`~/.claude.json`, `.mcp.json`,
`.cursor/mcp.json`) и MCP плагинов читатель не трогает: их уже разбирает читатель Claude (T3.1), и §4.7 T3.7
смержит их по `fingerprint`.

## Kimi

### Где лежит

| Слой | Путь | Область |
|---|---|---|
| пользовательский | `$KIMI_CODE_HOME/mcp.json`, по умолчанию `~/.kimi-code/mcp.json` | user |
| проектный | `<cwd>/.kimi-code/mcp.json` | project |
| корень проекта | `<корень git>/.mcp.json` (совместимость с Claude) | project |

Формат — JSON `{"mcpServers": {"<имя>": {…}}}`, стиль Claude. Разбор слоёв — `configLoader.ts` внутри
бинарника (`strings`/`python3` по `~/.kimi-code/bin/kimi`, смещение 92096320):

```js
async function resolveMcpJsonPaths(input) {
  const start = normalize$2(input.cwd);
  const projectRoot = (await findGitWorkTree(input.fs, start))?.root ?? start;
  return {
    user: join$120(resolveKimiHome(input.homeDir), "mcp.json"),
    projectRoot: join$120(projectRoot, ".mcp.json"),
    project: join$120(input.cwd, ".kimi-code", "mcp.json")
  };
}
```

Слои сливаются по именам в порядке `user` → `projectRoot` → `project`: `servers[name] = config`, то есть
верхний слой заменяет запись целиком, а не поля. `resolveKimiHome` = `homeDir ?? env["KIMI_CODE_HOME"] ??
~/.kimi-code` (смещение 92076447). Хост Parley резолвит тот же дом (`packages/host/src/providers/kimi-env.ts:18`)
и передаёт его сессии (`KIMI_CODE_HOME` в `packages/host/src/sessions/sessions-service.ts:1667`), а
`prepareKimiRegistration` уже читает `<cwd>/.kimi-code/mcp.json` и отказывается, если тот переопределяет
запись `parley` (`packages/host/src/kimi/registration.ts:115-119`).

Схема записи — `mcpCore/config-schema.ts` в том же бинарнике (смещение 92094047): транспорт различается по
`transport` (`"stdio" | "http" | "sse"`), а без `transport` выводятся из полей: `command` → stdio,
`url` → http. stdio: `command`, `args`, `env`, `cwd`, `executor`, `environment_id`; http/sse: `url`,
`headers`, `auth: "oauth"`, `bearerTokenEnvVar`; общие поля: `enabled`, `deferred`, `startupTimeoutMs`,
`toolTimeoutMs`, `enabledTools`, `disabledTools`.

В файле этого человека (`~/.kimi-code/mcp.json`, значения скрыты) 8 серверов в стиле Claude плюс
запись `parley`, которую ставит хост: `command` + `args` + `deferred: false`.

Документация подтверждает: «Configuration has two levels, and a project-level entry overrides a user-level
entry with the same name: **User level**: `~/.kimi-code/mcp.json`, … or `$KIMI_CODE_HOME/mcp.json` …
**Project level**: `.kimi-code/mcp.json` in the working directory» и «`enabled` | `boolean` | All | Set to
`false` to disable this server»
(https://www.kimi.com/code/docs/en/kimi-code-cli/customization/mcp.html).

### Отключить один сервер на один запуск

**Флагом — нельзя.** В `kimi --help` нет ни одной опции про MCP (есть `-m/--model`, `-p/--prompt`,
`--add-dir`, `--agent`, `--skills-dir`, режимы `-y/--auto/--plan`); `kimi acp --help` даёт только
`--login` и `--region`. Подкоманды `kimi doctor` умеет проверять лишь `config.toml` и `tui.toml`
(`kimi doctor --help`), `kimi session` — только `list`.

**Переменной — нельзя.** Из двоичного файла с `MCP` в имени: `KIMI_MCP_CLIENT_VERSION`,
`KIMI_MCP_RECONNECT_INITIAL_DELAY_MS`, `KIMI_MCP_RECONNECT_MAX_DELAY_MS`, `KIMI_MCP_STARTUP_TIMEOUT_MS`,
`KIMI_MCP_TOOL_TIMEOUT_MS` — все про тайм-ауты и переподключения, ни одна про имя сервера.
`KIMI_CODE_HOME` переносит весь дом, а не один сервер. Документированный список переменных окружения
(https://www.kimi.com/code/docs/en/kimi-code-cli/configuration/env-vars.html) совпадает.

**ACP `session/new` — не выключает, а заменяет.** Обработчик `newSession(params)` вызывает
`sessions.create({ workDir: params.cwd, additionalDirs: params.additionalDirectories, mcpServers:
acpMcpServersToConfigRecord(params.mcpServers), environmentId: "local" })` (смещение 107910256), а
`acpMcpServersToConfigRecord` (смещение 107847933) собирает объект из фиксированных полей:

```js
out[server.name] = { transport: "stdio", command: server.command, args: server.args,
                     env: namedPairsToRecord(server.env), environment_id: "local" };
```

поля `enabled` там нет. Серверы из `session/new` становятся сессионным оверлеем
(`sessionEphemeralMcpServersSeed(opts.mcpServers ?? {})`, смещение 96303179), и в
`MergedMcpConnectionView.list()` записи базы с совпавшим именем отсекаются в пользу оверлея (смещение
94133413) — то есть по имени можно подменить определение, но не пометить «выключен».

**Файлом проекта — можно.** `<cwd>/.kimi-code/mcp.json` с полной копией записи и `"enabled": false`
перекрывает пользовательскую запись для сессий из этого каталога. Прямое указание — встроенный скилл
`import-from-cc-codex` в том же бинарнике: «Suggest a complete server entry with `"enabled": false` in
`<cwd>/.kimi-code/mcp.json`; an entry containing only `enabled` is invalid». Частичная запись (только
`enabled`) невалидна — схема требует `command` или `url`.

Оговорка: проектные слои Kimi читает только в доверенной папке — `loadMcpServers({…, includeProject: trusted})`
(смещение 94159468), а доверие по умолчанию спрашивается: «Kimi Code enables it only in trusted workspaces…
**Headless runs**: Commands such as `kimi -p` in CI cannot show a prompt, so project-level servers stay
disabled in untrusted workspaces. Set `KIMI_CODE_TRUST_WORKSPACE` to `1` …» (docs по MCP, ссылка выше).
Для незакрытого вопроса «доверена ли папка сессии Parley» это значит, что способ работает при
`KIMI_CODE_TRUST_WORKSPACE=1` или `[workspace] require_trust = false`; без доверия проектный файл не читается
вообще.

## Вывод для §4.8

| Провайдер | Отключение дубликата на запуск | Что делает экран переноса |
|---|---|---|
| Grok | Да, но не флагом: `<папка сессии>/.grok/config.toml` с **полной** копией записи и `enabled = false` (проверено: `(disabled, project)`). Флагов, переменных и оверлея `GROK_CONFIG` для одного имени нет | Для worktree сессии — «Скопировать» плюс файл-выключатель; для запуска в рабочей копии человека — «Перенести», а «Скопировать» с предупреждением о двух экземплярах |
| Kimi | Да, но не флагом: `<папка сессии>/.kimi-code/mcp.json` с **полной** копией записи и `"enabled": false` (верхний слой перекрывает по имени); нужен траст папки. Флагов, переменных и способа через ACP `session/new` нет | То же: файл в папке сессии там, где она принадлежит сессии, иначе «Перенести» + предупреждение у «Скопировать» |

Общий вывод: у обоих провайдеров нет переключателя «один сервер на один процесс», как `--strict-mcp-config`
у Claude или `-c mcp_servers.<id>.enabled=false` у Codex. Единственный механизм уровня запуска — конфиг
проекта в рабочей папке сессии, и он требует полной копии записи (значения `env`/`headers` при этом Parley
не знает: он отдаёт только имена ключей, значит копию пишет из уже перенесенной в реестр записи, а не из
сырого конфига). Если папка сессии — рабочая копия человека, вариант «отключить на запуск» оставляет в
проекте лишний файл, поэтому для таких запусков остаётся «Перенести» с удалением у провайдера.

## Не проверено

- Grok: выключение через файл проекта проверено командами `grok mcp list` и `grok inspect`, то есть тем же
  загрузчиком конфигов, но не живым ACP-запуском `grok agent stdio` (запускать агента с задачей запрещала
  постановка).
- Grok: `requirements.toml`, `managed_config.toml` и MDM-слой на этой машине отсутствуют, их приоритет над
  `config.toml` (org может держать сервер выключенным) не проверялся и читателем не разбирается.
- Grok: как именно сливаются частичные записи (в опыте F частичная проектная запись с `enabled = false` не
  выключила сервер, а `07-mcp-servers.md:184` описывает перенос `enabled` из нижнего файла только когда
  верхний задал транспорт) — установлен факт, не вывод.
- Grok: значение `type` у stdio-записей (`"stdio"`) и поля `setup`, `expose_image_base64`, `tool_timeouts`
  живой записью не проверены — `grok mcp add` их не пишет; в читателе они не участвуют.
- Kimi: слияние слоёв и `enabled: false` взяты из исходника в бинарнике и официальной документации;
  end-to-end не проверены — `session/new` в изолированном `HOME` без логина ответил
  `{"error":{"code":-32000,"message":"Authentication required"}}`, а запуск сессии с настоящими
 .credentials человека запрещала постановка.
- Kimi: читает ли хост Parley слой `<корень git>/.mcp.json` при своём `KIMI_CODE_HOME` (код `resolveMcpJsonPaths`
  говорит что да) и считается ли папка worktree доверенной — не проверялось.
- Kimi: поведение `session/new` с именем, совпадающим с файловым сервером (подмена вместо выключения) —
  по коду оверлея, запуском не проверено.
- Оба: `disabled_mcp_tools` (списки инструментов) и тайм-ауты в читателях не разбираются — это поле
  переноса (`policy`, `timeoutSec`), оно относится к T4.1.
