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

import type { DiscoveredServer } from '@parley/core';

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
