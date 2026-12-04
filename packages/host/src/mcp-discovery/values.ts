/**
 * Общие помощники переноса (план 2026-12-04, §4.6, задача T4.1).
 *
 * Читатель наружу отдаёт только имена ключей, а перенос читает значения. Чтобы у формата не
 * появилось второго парсера, каждый модуль `mcp-discovery/<provider>.ts` собирает транспорт один раз
 * — уже со значениями — и отдаёт его наружу через `withoutValues`, а переносу — как есть.
 */

import type { McpAuth, McpTransport, McpValueMap } from '@parley/core';

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

/**
 * Строковые значения карты `env`/`headers`: нестроковые (число, объект, `null`) в запись реестра не
 * кладываются — `McpValue` их не выражает, а CLI провайдера их всё равно не передаёт. Пустая строка
 * остаётся: для сервера это заданная, но пустая переменная.
 */
export function stringValues(value: unknown): McpValueMap {
  const map = isRecord(value) ? value : null;
  if (map === null) return {};
  const out: McpValueMap = {};
  for (const [key, raw] of Object.entries(map)) {
    if (typeof raw === 'string' && key !== '') out[key] = raw;
  }
  return out;
}

/** Тот же транспорт без значений: пустые карты env/headers (§4.6 — наружу имена, не значения). */
export function withoutValues(transport: McpTransport): McpTransport {
  if (transport.kind === 'stdio') return { ...transport, env: {} };
  return { ...transport, headers: {} };
}

/** Таблица `{ имя = имя переменной }` (`env_http_headers` у Codex): только строковые пары. */
export function variableNames(value: unknown): [string, string][] {
  const map = isRecord(value) ? value : null;
  if (map === null) return [];
  return Object.entries(map).filter(
    (pair): pair is [string, string] =>
      pair[0] !== '' && typeof pair[1] === 'string' && pair[1] !== '',
  );
}

/** Шаблон обращения к переменной окружения хоста: его раскрывает перенос (`mcp-discovery/import.ts`). */
export const envRef = (variable: string): string => `\${${variable}}`;

/**
 * Способ входа записи (§4.1): у stdio входа нет, у удалённого сервера с заголовками — `headers`.
 * `oauth` — флаг формата (`oauth.enabled` у Qwen, `oauth` у Grok): тогда токены провайдера не
 * переносятся, и после переноса человек входит заново (§4.5).
 */
export function authOf(transport: McpTransport, oauth = false): McpAuth {
  if (transport.kind === 'stdio') return 'none';
  if (oauth) return 'oauth';
  return Object.keys(transport.headers).length > 0 ? 'headers' : 'none';
}
