В конфиге проекта `~/.demo/tools.json` (раздел `servers`) осталось три сервера:

| Сервер | Как запускается | Статус |
|---|---|---|
| `notes` | `demo-tools notes serve` | подключён |
| `report-builder` | `npx -y @example/report-builder@latest` | не подключился: нет ключа API |
| `search` | локальный бинарник `~/.demo/bin/...` | подключён |

Других серверов в `~/.demo/settings.json` нет. В `settings.local.json` есть только список разрешённых: `notes`, `search`, `calendar`. Сами их определения лежат в `.mcp.json` проекта или в расширениях.

Расширения тоже поставляют серверы (`.mcp.json` в `~/.demo/extensions/`): `demo-pack`, а также из каталога `calendar`, `mail`, `files`, `tickets`.
