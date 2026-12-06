import { z } from 'zod';
import type { DiscoveredServer, McpTransport } from '@parley/core';

// Сводка поиска MCP-серверов у провайдеров (план 2026-12-04, §4.6 и §4.8, задача T3.7). Хост собирает
// её читателями `packages/host/src/mcp-discovery/`, окно только показывает: метод ничего не пишет —
// ни в конфиги провайдеров, ни в реестр.
//
// Значений `env` и `headers` в ответе нет по контракту читателей (`types.ts`): в `transport` у каждой
// находки пустые карты, а имена ключей лежат в `envKeys` и `headerKeys`.

/** Папка проекта, чьи проектные конфиги тоже читаются; абсолютный путь без NUL. */
const projectPath = z
  .string()
  .min(1)
  .max(32768)
  .refine((value) => !value.includes('\0'), 'Invalid project path');

/** Параметры `mcp.discover`: без `project` читаются только пользовательские конфиги. */
export const mcpDiscoverRequest = z.strictObject({ project: projectPath.optional() });

/**
 * Одна строка сводки: сервер и все места, где он найден. `fingerprint` — личность транспорта
 * (`fingerprint()` из `@parley/core`), поэтому один и тот же сервер у Claude и Codex даёт одну строку
 * с двумя источниками (§4.8: копию провайдера при запуске сессии отключает одна запись реестра).
 */
export interface McpDiscoveryRow {
  fingerprint: string;
  /** Заголовок строки — имя сервера у первого источника. */
  title: string;
  /** Транспорт первого источника; у совпавших серверов он один и тот же по построению `fingerprint`. */
  transport: McpTransport;
  /**
   * Находки этого сервера по всем читателям, в порядке читателей. Объекты отдаются как есть, поэтому
   * поля расширения читателей (`hints`, `enabled`, `grok`, `qwen`) в них сохраняются.
   */
  sources: Array<DiscoveredServer & {
    /** Нет способа отключить копию на один запуск (Kimi/Grok, §4.8). */
    launchDisable?: false;
  }>;
  /**
   * Запись реестра, куда сервер уже перенесён, — по `fingerprint` или по `origin`
   * `{ provider, file, name }` любого источника (§4.8). `null` — в реестре его нет.
   */
  inRegistry: { id: string } | null;
}

/** Диагностическая строка читателя: битый файл с путём, а не исключение (§4.6, этап 3). */
export interface McpDiscoveryDiagnostic {
  file: string;
  message: string;
}

/** Ответ `mcp.discover`: строки сводки и диагностики всех читателей. */
export interface McpDiscoverResult {
  rows: McpDiscoveryRow[];
  diagnostics: McpDiscoveryDiagnostic[];
}

export type McpDiscoverParams = z.infer<typeof mcpDiscoverRequest>;
