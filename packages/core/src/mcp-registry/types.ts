/**
 * Модель реестра MCP-серверов Parley (план 2026-12-04, §4.1 и §4.6): одна запись — один сервер,
 * файл `<дом>/mcp/registry.json`, права 0600, запись атомарная.
 * Значения `env` и `headers` — открытая строка или ссылка `{ secret }` на `SecretId`; ключи, токены
 * и пароли хранятся только через ссылку (секреты — T1.3, здесь тип остаётся `string`).
 */

/** Значение env/headers: открытая строка или ссылка на секрет (`secret` — `SecretId` вида `mcp:<server>:<key>`, T1.3). */
export type McpValue = string | { secret: string };

/** Карта имён к значениям для stdio `env` и HTTP/SSE `headers`. */
export type McpValueMap = Record<string, McpValue>;

/** Транспорт stdio: команда с аргументами; `command` хранится абсолютным путём. */
export interface StdioTransport {
  kind: 'stdio';
  command: string;
  args: string[];
  env: McpValueMap;
  cwd?: string;
}

/** Транспорт streamable HTTP. */
export interface HttpTransport {
  kind: 'http';
  url: string;
  headers: McpValueMap;
}

/** Транспорт SSE. */
export interface SseTransport {
  kind: 'sse';
  url: string;
  headers: McpValueMap;
}

export type McpTransport = StdioTransport | HttpTransport | SseTransport;

/** Способ авторизации HTTP/SSE-сервера. */
export type McpAuth = 'none' | 'headers' | 'oauth';

/**
 * Сколько процессов сервера держать: `'session'` — по одному на сессию (значение по умолчанию
 * для stdio), `'project'` — один на папку проекта, `'shared'` — один на весь хост
 * (значение по умолчанию для HTTP и SSE).
 */
export type McpScope = 'session' | 'project' | 'shared';

/**
 * Правило для инструментов сервера: `'ask'` — карточка на каждый первый вызов (по умолчанию),
 * `'allow'` — без спрашивания, `{ allow: [...] }` — список разрешённых имён инструментов (§4.3).
 * У списка `others` задаёт судьбу прочих инструментов: `'deny'` (по умолчанию, если поля нет) — отклонять и
 * прятать, `'ask'` — спрашивать карточкой, как при `'ask'`.
 */
export type McpPolicy = 'ask' | 'allow' | { allow: string[]; others?: 'deny' | 'ask' | undefined };

/** Обработка обратных запросов `sampling`: отключить, спрашивать карточкой, исполнять молча (§4.3). */
export type McpSampling = 'off' | 'ask' | 'allow';

/** Откуда сервер перенесён: поиск дубликатов и действие «перенести» (§4.6, §4.8). */
export interface McpServerOrigin {
  /** Идентификатор провайдера: `claude`, `codex`, `qwen`, `opencode`, `kimi`, `grok`, `custom:<id>`. */
  provider: string;
  /** Файл конфига провайдера, где найден сервер. */
  file: string;
  /** Имя сервера в том конфиге. */
  name: string;
}

/** Запись реестра. */
export interface McpServerRecord {
  /** Slug `[a-z0-9-]{1,40}`, уникальный в реестре. */
  id: string;
  title: string;
  transport: McpTransport;
  auth: McpAuth;
  scope: McpScope;
  enabled: boolean;
  /** Пусто — для всех проектов, иначе список путей. */
  projects: string[];
  policy: McpPolicy;
  sampling: McpSampling;
  timeoutSec: number;
  origin?: McpServerOrigin;
  /** Нормализованная личность сервера: `fingerprint()` из `fingerprint.js`. */
  fingerprint: string;
}

/** Форма файла `registry.json`. */
export interface McpRegistryFile {
  version: 1;
  servers: McpServerRecord[];
}

/** Область, где провайдер держит сервер: его пользовательский конфиг или конфиг проекта. */
export type DiscoveredScope = 'user' | 'project';

/**
 * Сервер, найденный у провайдера (§4.6). Значения секретов наружу не отдаются: в `transport.env`
 * и `transport.headers` остаются только открытые значения, а имена ключей с секретами уходят
 * в `envKeys` и `headerKeys`.
 */
export interface DiscoveredServer {
  provider: string;
  /** Файл, где найден сервер. */
  file: string;
  scope: DiscoveredScope;
  /** Имя сервера в конфиге провайдера. */
  name: string;
  transport: McpTransport;
  /** Имена переменных окружения без значений. */
  envKeys: string[];
  /** Имена заголовков без значений. */
  headerKeys: string[];
  auth: McpAuth;
  fingerprint: string;
}

/** Идентификатор записи реестра. */
export const REGISTRY_ID_PATTERN = /^[a-z0-9-]{1,40}$/;

/** Тайм-аут вызова по умолчанию и потолок: 1800 с, чтобы уложиться в 1860 с инструмента у Codex (§4.1). */
export const MCP_TIMEOUT_DEFAULT_SEC = 600;
export const MCP_TIMEOUT_MAX_SEC = 1800;

/** Scope по умолчанию для транспорта: stdio — процесс на сессию, HTTP и SSE — общий. */
export function defaultScope(transport: McpTransport): McpScope {
  return transport.kind === 'stdio' ? 'session' : 'shared';
}

/** Значения полей новой записи: scope по транспорту, `policy` и `sampling` — `'ask'`, тайм-аут 600 с. */
export function recordDefaults(transport: McpTransport): Pick<McpServerRecord, 'scope' | 'enabled' | 'projects' | 'policy' | 'sampling' | 'timeoutSec'> {
  return {
    scope: defaultScope(transport),
    enabled: true,
    projects: [],
    policy: 'ask',
    sampling: 'ask',
    timeoutSec: MCP_TIMEOUT_DEFAULT_SEC,
  };
}
