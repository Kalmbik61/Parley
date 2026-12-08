/**
 * Проверка подключения MCP-сервера (план 2026-12-04, §4.7, задача T4.1): подключиться, запросить
 * `tools/list`, `resources/list` и `prompts/list` — только то, что сервер объявил в `initialize`, —
 * и отключиться. Результатов три: «работает» с числами каталогов, «нужен вход (OAuth)» и
 * «не запускается» с сообщением и хвостом stderr.
 *
 * Значения env и headers раскрываются из записи здесь же (`resolveValues` из `@parley/core`), поэтому
 * проверка идёт по той же дороге, по которой пойдёт вызов: битая ссылка на секрет — отказ, а не
 * молчаливо пустая переменная. Значения наружу не идут: в ответе только числа, сообщение и stderr
 * самого сервера.
 *
 * Пулом, переиспользованием соединения и статусом `failing` ведает T2.2; здесь одно короткое
 * подключение, которое ничего не оставляет после себя.
 */

import { fingerprint, recordDefaults, resolveValues, type McpServerRecord, type StdioTransport } from '@parley/core';
import type { McpProbeResult, McpRecordDraft } from '@parley/protocol';
import { McpConnection, McpConnectionError } from './connection.js';
import type { McpConnectionValues } from './connection.js';

/** §4.7: проверка не должна держать экран настройки дольше 30 с — висящий сервер даёт «не запускается». */
export const MCP_PROBE_TIMEOUT_MS = 30_000;

/** Клип сообщения наружу: SDK иногда включает в него тело ответа сервера целой страницей. */
const MAX_MESSAGE_CHARS = 2000;

export interface McpProbeOptions {
  /** Поверх раскрытых записью значений env/headers (`cwd` для stdio, `authProvider` для OAuth). */
  values?: McpConnectionValues;
  /** Тайм-аут всей проверки; тест укорачивает его, человек видит `MCP_PROBE_TIMEOUT_MS`. */
  timeoutMs?: number;
}

/** Гонка с тайм-аутом: значение, ошибка или `timeout`. Отклонение работы никогда не остаётся необработанным. */
async function raceTimeout<T>(
  ms: number,
  run: () => Promise<T>,
): Promise<{ kind: 'value'; value: T } | { kind: 'error'; error: unknown } | { kind: 'timeout' }> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const guard = new Promise<{ kind: 'timeout' }>((resolve) => {
    timer = setTimeout(() => resolve({ kind: 'timeout' }), ms);
    timer.unref();
  });
  try {
    return await Promise.race([
      run().then(
        (value) => ({ kind: 'value' as const, value }),
        (error) => ({ kind: 'error' as const, error }),
      ),
      guard,
    ]);
  } finally {
    clearTimeout(timer);
  }
}

const clip = (text: string): string =>
  text.length <= MAX_MESSAGE_CHARS ? text : `${text.slice(0, MAX_MESSAGE_CHARS)}…`;

/** Значения для одного подключения: env (stdio) или headers (HTTP, SSE) из записи плюс поля вызова. */
async function connectionValues(
  record: McpServerRecord,
  options: McpProbeOptions,
): Promise<McpConnectionValues> {
  const resolved = await resolveValues(record);
  // stdio раскрывается в env, удалённый сервер — в headers (§4.3): половина зависит от транспорта.
  const fromRecord: McpConnectionValues =
    record.transport.kind === 'stdio' ? { env: resolved } : { headers: resolved };
  return { ...fromRecord, ...options.values };
}

/** Один отказ проверки: `auth-required` для OAuth без входа, иначе сообщение и хвост stderr (§4.7). */
function failure(
  record: McpServerRecord,
  error: unknown,
  connection: McpConnection | undefined,
): McpProbeResult {
  if (error instanceof McpConnectionError && error.code === 'auth-required')
    return { status: 'auth-required' };
  const fallback = `MCP server "${record.id}" failed to connect`;
  const raw = error instanceof Error && error.message !== '' ? error.message : fallback;
  // Ошибка самого подключения уже вычищена; сбой после него (списки каталогов) — ещё нет.
  const message = clip(
    error instanceof McpConnectionError || connection === undefined ? raw : connection.scrub(raw) || fallback,
  );
  const stderrTail =
    error instanceof McpConnectionError
      ? error.stderrTail
      : (connection?.stderrTail() ?? '');
  return { status: 'failed', message, stderrTail };
}

/**
 * Проверяет запись: подключение, списки объявленных каталогов, закрытие. Ошибок не бросает — любой
 * сбой становится результатом `failed` с сообщением и хвостом stderr, потому что экран настройки
 * показывает именно их (§4.7).
 */
export async function probeRecord(
  record: McpServerRecord,
  options: McpProbeOptions = {},
): Promise<McpProbeResult> {
  const timeoutMs = options.timeoutMs ?? MCP_PROBE_TIMEOUT_MS;
  // Соединение видно извне, как только оно создано: по тайм-ауту его надо успеть закрыть.
  const opened: { connection?: McpConnection } = {};
  const outcome = await raceTimeout(timeoutMs, async () => {
    const values = await connectionValues(record, options);
    const connection = await McpConnection.connect(record, values);
    opened.connection = connection;
    try {
      const [tools, resources, prompts] = await Promise.all([
        connection.listTools(),
        connection.listResources(),
        connection.listPrompts(),
      ]);
      return { tools: tools.length, resources: resources.length, prompts: prompts.length };
    } finally {
      await connection.close();
    }
  });

  if (outcome.kind === 'timeout') {
    // Работа ещё может дожить до конца и закрыть соединение сама — `close()` повтор вызова терпит.
    const connection = opened.connection;
    if (connection !== undefined) await connection.close();
    const seconds = Math.max(1, Math.round(timeoutMs / 1000));
    return {
      status: 'failed',
      message: `MCP server "${record.id}" did not answer within ${seconds} s`,
      stderrTail: connection?.stderrTail() ?? '',
    };
  }
  if (outcome.kind === 'error') return failure(record, outcome.error, opened.connection);
  return { status: 'ok', ...outcome.value };
}

/**
 * Черновик окна (`McpRecordDraft` из протокола) → запись реестра: недостающие поля — значения по
 * умолчанию из core, отпечаток считается здесь, а не принимается из запроса. Транспорт собирается
 * заново, а не пробрасывается как есть: опциональные поля схемы приходят с `| undefined`, чего модель
 * реестра (`exactOptionalPropertyTypes`) не принимает.
 */
export function recordFromDraft(draft: McpRecordDraft, userHome: string): McpServerRecord {
  let transport: McpServerRecord['transport'];
  if (draft.transport.kind === 'stdio') {
    const stdio: StdioTransport = {
      kind: 'stdio',
      command: draft.transport.command,
      args: [...draft.transport.args],
      env: { ...draft.transport.env },
    };
    if (typeof draft.transport.cwd === 'string') stdio.cwd = draft.transport.cwd;
    transport = stdio;
  } else {
    transport = {
      kind: draft.transport.kind,
      url: draft.transport.url,
      headers: { ...draft.transport.headers },
    };
  }
  const defaults = recordDefaults(transport);
  const record: McpServerRecord = {
    id: draft.id,
    title: draft.title,
    transport,
    auth: draft.auth ?? 'none',
    scope: draft.scope ?? defaults.scope,
    enabled: draft.enabled ?? defaults.enabled,
    projects: draft.projects === undefined ? defaults.projects : [...draft.projects],
    policy: draft.policy ?? defaults.policy,
    sampling: draft.sampling ?? defaults.sampling,
    timeoutSec: draft.timeoutSec ?? defaults.timeoutSec,
    fingerprint: fingerprint(transport, { userHome }),
  };
  if (draft.origin !== undefined) record.origin = { ...draft.origin };
  return record;
}
