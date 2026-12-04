/**
 * Общий контракт читателей конфигов провайдеров (план 2026-12-04, §4.6, этап 3).
 * Каждый читатель `<provider>.ts` экспортирует функцию вида `DiscoveryReader`.
 *
 * Правила для всех читателей:
 * - значения `env` и `headers` наружу не выходят: в `transport.env` и `transport.headers` — пустые объекты,
 *   имена ключей — в `envKeys` и `headerKeys` (значения читает перенос, T4.1);
 * - сервер `parley` пропускается;
 * - отсутствующий файл — не ошибка и не диагностика; битый файл — диагностика с путём, без исключения;
 * - `fingerprint` считается `fingerprint()` из `@parley/core` с тем же `userHome`.
 */

import type { DiscoveredServer, McpAuth, McpTransport } from '@parley/core';

export interface DiscoveryDiagnostic {
  /** Файл, который не удалось разобрать. */
  file: string;
  message: string;
}

export interface DiscoveryResult {
  servers: DiscoveredServer[];
  diagnostics: DiscoveryDiagnostic[];
}

export interface DiscoveryOptions {
  /** Домашний каталог пользователя; тесты подменяют его фикстурой. */
  userHome: string;
  /** Папка проекта: читаются и проектные конфиги. */
  project?: string;
  /** Окружение для путей вида `$CODEX_HOME`, `$QWEN_HOME`; по умолчанию `process.env`. */
  env?: NodeJS.ProcessEnv;
}

export type DiscoveryReader = (options: DiscoveryOptions) => Promise<DiscoveryResult>;

/**
 * Подсказки переноса (§4.6): поля конфига, которых нет в модели реестра, но которые терялись бы без
 * переноса. Каждый читатель заполняет только то, что понимает его формат.
 */
export interface EntryHints {
  /** Белый список инструментов (`enabled_tools` у Codex, `includeTools` у Qwen) — уходит в `policy { allow }`. */
  allowTools?: string[];
  /** Тайм-аут из конфига в секундах (`tool_timeout_sec`, `timeout` в мс) — уходит в `timeoutSec` с потолком. */
  timeoutSec?: number;
}

/**
 * Одна запись конфига провайдера со значениями — то, что наружу не отдаётся (§4.6, задача T4.1).
 * Ссылки на окружение хоста (`env_vars`, `bearer_token_env_var`, `env_http_headers`) уже подставлены
 * в значения как шаблоны `${VAR}`: перенос раскрывает их из `process.env` и каждое значение кладёт
 * в секрет, поэтому здесь лежат настоящие строки из файла и ничего не светится в протоколе.
 */
export interface EntryValues {
  transport: McpTransport;
  /**
   * Способ входа, как его видит читатель (§4.1): у формата с own-флагом OAuth (`oauth.enabled` у
   * Qwen, `oauth` у Grok) он остаётся `oauth` — токены провайдера при переносе не копируются (§4.5).
   */
  auth: McpAuth;
  hints: EntryHints;
}

/** Что читать: файл, имя записи в нём и те же подмена дома и окружение, что у читателей. */
export interface EntryOptions {
  file: string;
  name: string;
  userHome: string;
  /** Папка проекта: в общем файле (`~/.claude.json`) запись лежит в области проекта. */
  project?: string;
  env?: NodeJS.ProcessEnv;
}

/** Возвращает `null`, когда записи в файле нет или её форма не разбирается. */
export type EntryReader = (options: EntryOptions) => Promise<EntryValues | null>;
