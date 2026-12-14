/**
 * Методы реестра MCP: `mcp.discover` (T3.7), `mcp.probe` и `mcp.import` (план 2026-12-04, §4.6, §4.7,
 * задача T4.1), `mcp.move` и `mcp.return` (T4.2).
 *
 * `mcp.discover` только читает: конфиги провайдеров и `~/.parley/mcp/registry.json` открываются на
 * чтение, ни один файл не меняется. Значений `env` и `headers` в его ответе нет — читатели отдают
 * имена ключей (§4.6), и здесь они тоже не читаются.
 *
 * `mcp.probe` подключается к черновику или записи реестра и отключается (§4.7): раскрывает ссылки
 * `{ secret }` на хосте и наружу отдаёт только числа каталогов, сообщение отказа и stderr сервера.
 * `mcp.import` копирует одну запись конфига провайдера в реестр (§4.6): значения уходят в секреты, а
 * в ответ — id записи и итог проверки. Дом и окружение подменяются тестом; настоящий `~` не читается.
 */

import { homedir } from 'node:os';
import path from 'node:path';
import type { OAuthClientProvider } from '@modelcontextprotocol/sdk/client/auth.js';
import { clearSecret, readMcpSecret, readRegistry, removeRecord, updateRegistry, writeRecordSecret } from '@parley/core';
import type { McpSecretId, McpServerRecord, McpTransport, McpValueMap } from '@parley/core';
import { discoverAll } from '../mcp-discovery/index.js';
import { absoluteCommand, McpImportError, importServer, reserveMcpMutationId, type ImportServerOptions } from '../mcp-discovery/import.js';
import { moveServer, returnServer } from '../mcp-discovery/move.js';
import type { McpCheck, McpImportParams, McpProbeResult, McpRegistryEntry } from '@parley/protocol';
import { probeRecord, recordFromDraft } from '../mcp-broker/probe.js';
import type { McpConnectionValues } from '../mcp-broker/connection.js';
import type { Handler } from '../context.js';
import { hostText } from '../host-text.js';
import { HostError } from '../errors.js';
import { saveMcpOAuthClient, type McpOAuthService } from '../mcp-broker/oauth.js';

export interface McpMethodDeps {
  /** Дом, чьи конфиги провайдеров читаются; в хосте — `homedir()`, тест подменяет временной папкой. */
  userHome?: () => string;
  /** Окружение для путей вида `$CODEX_HOME`, `$QWEN_HOME` и для подстановки `${VAR}`; по умолчанию — процесса. */
  env?: NodeJS.ProcessEnv;
  /** Тайм-аут проверки подключения (§4.7); по умолчанию `MCP_PROBE_TIMEOUT_MS`. Тест укорачивает его. */
  probeTimeoutMs?: number;
  /**
   * OAuth-провайдер хоста (сервис T4.3) для записей с `auth: 'oauth'`. Без него проверка такого
   * сервера отвечает `auth-required`: вход человек делает в Настройках → MCP (§4.5).
   */
  authProvider?: (record: McpServerRecord) => OAuthClientProvider;
  startLogin?: McpOAuthService['startLogin'];
  /**
   * Запись реестра изменилась или успешно проверена: хост сбрасывает у брокера сессий статус `failing` и
   * закрывает живые соединения сервера. Не вызывается при неуспешном сохранении или проверке.
   */
  onServerChanged?: (id: string) => void | Promise<void>;
}

export interface McpHandlers {
  mcpDiscover: Handler<'mcp.discover'>;
  mcpProbe: Handler<'mcp.probe'>;
  mcpImport: Handler<'mcp.import'>;
  mcpMove: Handler<'mcp.move'>;
  mcpReturn: Handler<'mcp.return'>;
  mcpList: Handler<'mcp.list'>;
  mcpSave: Handler<'mcp.save'>;
  mcpRemove: Handler<'mcp.remove'>;
  mcpSetEnabled: Handler<'mcp.setEnabled'>;
  mcpSignIn: Handler<'mcp.signIn'>;
}

function valuesOf(transport: McpTransport): McpValueMap {
  return transport.kind === 'stdio' ? transport.env : transport.headers;
}

function withValues(transport: McpTransport, values: McpValueMap): McpTransport {
  return transport.kind === 'stdio' ? { ...transport, env: values } : { ...transport, headers: values };
}

// eslint-disable-next-line @typescript-eslint/no-unused-vars -- the key is destructured only to drop it from the copy
function summary({ fingerprint: _fingerprint, transport, ...record }: McpServerRecord, check: McpCheck | null): McpRegistryEntry {
  const names = Object.fromEntries(Object.keys(valuesOf(transport)).map((key) => [key, 'set' as const]));
  return { ...record, check, transport: transport.kind === 'stdio' ? { ...transport, env: names } : { ...transport, headers: names } };
}

function safeCheck(probe: McpProbeResult): McpProbeResult {
  // Удалённый сервер или stderr могут повторить выданные им секреты.
  return probe.status === 'failed' ? { status: 'failed', message: 'MCP connection check failed.', stderrTail: '' } : probe;
}

async function registeredRecord(id: string): Promise<McpServerRecord> {
  const record = (await readRegistry()).find((entry) => entry.id === id);
  if (record === undefined) throw new HostError('not_found', 'MCP server is not in the registry.');
  return record;
}

export function createMcpHandlers(deps: McpMethodDeps = {}): McpHandlers {
  const userHome = (): string => (deps.userHome ?? homedir)();
  const probeTimeoutMs = (): Record<string, never> | { timeoutMs: number } =>
    deps.probeTimeoutMs === undefined ? {} : { timeoutMs: deps.probeTimeoutMs };

  const importOptions = (params: McpImportParams): ImportServerOptions => ({
    source: params.source,
    ...(params.id === undefined ? {} : { id: params.id }),
    ...(params.title === undefined ? {} : { title: params.title }),
    userHome: userHome(),
    ...(deps.env === undefined ? {} : { env: deps.env }),
    ...(deps.probeTimeoutMs === undefined ? {} : { probeTimeoutMs: deps.probeTimeoutMs }),
  });

  // Сбой сброса не должен ломать уже выполненную мутацию реестра.
  const serverChanged = async (id: string): Promise<void> => {
    try {
      await deps.onServerChanged?.(id);
    } catch {
      // Соединения закроет простой пула.
    }
  };

  const checks = new Map<string, McpCheck>();
  async function mutate<T>(id: string, operation: () => Promise<T>): Promise<T> {
    const release = reserveMcpMutationId(id);
    if (release === null) throw new HostError('conflict', 'MCP server is being updated.');
    try {
      return await operation();
    } finally {
      release();
    }
  }

  const checkRecord = (record: McpServerRecord, useOAuth = true): Promise<McpProbeResult> => {
    const values: McpConnectionValues = {};
    if (record.auth === 'oauth' && useOAuth && deps.authProvider !== undefined) values.authProvider = deps.authProvider(record);
    return probeRecord(record, { ...probeTimeoutMs(), values });
  };

  return {
    mcpDiscover: async (params) => {
      // Папка проекта принимается только абсолютной — то же правило, что у `capabilities.get`.
      if (params.project !== undefined && !path.isAbsolute(params.project))
        throw new HostError('bad_request', hostText('projectPathMustBeAbsolute'));
      return discoverAll({
        userHome: userHome(),
        ...(params.project === undefined ? {} : { project: params.project }),
        ...(deps.env === undefined ? {} : { env: deps.env }),
      });
    },

    mcpProbe: async (params) => {
      if ('record' in params) return checkRecord(recordFromDraft(params.record, userHome()), false);
      return mutate(params.id, async () => {
        const result = safeCheck(await checkRecord(await registeredRecord(params.id)));
        checks.set(params.id, result.status === 'failed' ? { status: 'failed' } : result);
        if (result.status !== 'failed') await serverChanged(params.id);
        return result;
      });
    },

    mcpImport: async (params) => {
      try {
        const result = await importServer(importOptions(params));
        const { id, ...check } = result;
        if (check.status !== 'existing') checks.set(id, check);
        return result;
      } catch (error) {
        if (error instanceof McpImportError) throw new HostError(error.code, error.message, error.data);
        throw error;
      }
    },

    mcpMove: async (params) => {
      const result = await moveServer(importOptions(params));
      // eslint-disable-next-line @typescript-eslint/no-unused-vars -- the key is destructured only to drop it from the copy
      const { id, backupId: _backup, ...check } = result;
      if (check.status !== 'existing') checks.set(id, check);
      return result;
    },
    mcpReturn: (params) => returnServer(params),

    mcpList: async () => ({ records: (await readRegistry()).map((record) => summary(record, checks.get(record.id) ?? null)) }),

    mcpSave: ({ record: draft, create }) => mutate(draft.id, async () => {
      const id = draft.id;
      const previous = (await readRegistry()).find((record) => record.id === id);
      if (create && previous !== undefined) throw new HostError('conflict', 'MCP server id is already in use.');
      if (!create && previous === undefined) throw new HostError('not_found', 'MCP server is not in the registry.');
      // Происхождение — только от переноса; форма его не заменяет.
      // eslint-disable-next-line @typescript-eslint/no-unused-vars -- the key is destructured only to drop it from the copy
      const { origin: _origin, ...input } = draft;
      if (!input.title.trim() || input.projects?.some((project) => !path.isAbsolute(project))) {
        throw new HostError('bad_request', 'An MCP server needs a title and absolute project paths.');
      }
      if (input.transport.kind === 'stdio') {
        let command = input.transport.command;
        if (command.startsWith('~/')) command = path.join(userHome(), command.slice(2));
        try {
          command = await absoluteCommand(command, deps.env ?? process.env);
        } catch {
          throw new HostError('bad_request', 'MCP command could not be resolved.');
        }
        input.transport = { ...input.transport, command };
      }
      const candidate = recordFromDraft({
        ...input,
        enabled: previous?.enabled ?? true,
        ...(previous?.origin === undefined ? {} : { origin: previous.origin }),
      }, userHome());
      const previousTransport = previous?.transport;
      const sharesKeys = previousTransport !== undefined &&
        (previousTransport.kind === 'stdio') === (candidate.transport.kind === 'stdio');
      const previously = sharesKeys ? valuesOf(previousTransport) : {};
      const changes = new Map<string, string>();
      const valueEntries = Object.entries(valuesOf(candidate.transport)).flatMap(([key, value]): Array<[string, McpValueMap[string]]> => {
        if (key === '__proto__' || typeof value !== 'string') throw new HostError('bad_request', 'MCP secret references are not accepted by this form.');
        if (value === '') return Object.hasOwn(previously, key) ? [[key, previously[key]!]] : [];
        changes.set(key, value);
        return [[key, value]];
      });

      const sameOAuthServer = previous?.auth === 'oauth' && candidate.auth === 'oauth' &&
        previousTransport !== undefined && previousTransport.kind !== 'stdio' && candidate.transport.kind !== 'stdio' &&
        previousTransport.kind === candidate.transport.kind && previousTransport.url === candidate.transport.url;
      const probe = await checkRecord({ ...candidate, transport: withValues(candidate.transport, Object.fromEntries(valueEntries)) }, sameOAuthServer);
      if (probe.status === 'failed') throw new HostError('bad_request', 'MCP connection check failed.');

      const undo = new Map<McpSecretId, string | null>();
      try {
        const stored = new Map(valueEntries);
        for (const [key, value] of changes) {
          const secretId: McpSecretId = `mcp:${id}:${key}`;
          const old = await readMcpSecret(secretId);
          stored.set(key, await writeRecordSecret(id, key, value));
          undo.set(secretId, old);
        }
        const saved = { ...candidate, transport: withValues(candidate.transport, Object.fromEntries(stored)) };
        await updateRegistry((entries) => {
          const actual = entries.find((entry) => entry.id === id);
          if (JSON.stringify(actual) !== JSON.stringify(previous))
            throw new HostError('conflict', 'MCP server changed during the connection check.');
          return create ? [...entries, saved] : entries.map((entry) => entry.id === id ? saved : entry);
        });
      } catch (error) {
        for (const [secretId, old] of undo) {
          if (old === null) await clearSecret(secretId);
          else await writeRecordSecret(id, secretId.slice(`mcp:${id}:`.length), old);
        }
        if (error instanceof HostError) throw error;
        throw new HostError('bad_request', 'MCP server could not be saved.');
      }
      // Старый OAuth grant не должен использоваться для нового адреса.
      if (previous?.auth === 'oauth' && !sameOAuthServer) await clearSecret(`mcp-oauth:${id}`);
      if (previousTransport !== undefined) {
        const remaining = new Set(valueEntries.map(([key]) => key));
        for (const [key, value] of Object.entries(valuesOf(previousTransport))) {
          if (!remaining.has(key) && typeof value !== 'string' && value.secret === `mcp:${id}:${key}`)
            await clearSecret(`mcp:${id}:${key}`);
        }
      }
      checks.set(id, probe);
      await serverChanged(id);
      return { id, ...probe };
    }),

    mcpRemove: ({ id }) => mutate(id, async () => {
      await registeredRecord(id);
      await removeRecord(id);
      checks.delete(id);
      await serverChanged(id);
      return { ok: true as const };
    }),

    mcpSetEnabled: ({ id, enabled }) => mutate(id, async () => {
      await updateRegistry((records) => {
        if (!records.some((record) => record.id === id)) throw new HostError('not_found', 'MCP server is not in the registry.');
        return records.map((record) => record.id === id ? { ...record, enabled } : record);
      });
      await serverChanged(id);
      return { ok: true as const };
    }),

    mcpSignIn: ({ id, clientId, clientSecret }) => mutate(id, async () => {
      const record = await registeredRecord(id);
      if (record.auth !== 'oauth' || record.transport.kind === 'stdio' || deps.startLogin === undefined)
        throw new HostError('bad_request', 'MCP OAuth sign-in is unavailable.');
      try {
        if (clientId !== undefined) await saveMcpOAuthClient(id, clientId, clientSecret);
        const authorizationUrl = await deps.startLogin(record);
        if (!['https:', 'http:'].includes(new URL(authorizationUrl).protocol)) throw new Error('Invalid authorization URL');
        checks.set(id, { status: 'auth-required' });
        return { authorizationUrl };
      } catch {
        throw new HostError('bad_request', 'MCP OAuth sign-in could not start.');
      }
    }),
  };
}
