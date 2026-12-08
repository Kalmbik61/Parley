import { randomUUID } from 'node:crypto';
import { isAbsolute, resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { isDeepStrictEqual } from 'node:util';
import type { OAuthClientProvider } from '@modelcontextprotocol/sdk/client/auth.js';
import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js';
import { loadConfig, newTool, readMap, readRegistry, resolveValues, updateRegistry, workPaths, type FeedMcpOutcome, type FeedTool, type FeedToolStatus, type McpContext, type McpServerRecord, type WorkEntry } from '@parley/core';
import { refKey, type McpCallCard, type SessionRef } from '@parley/protocol';
import type { ConsentsService } from '../consents/consents-service.js';
import type { Log } from '../log.js';
import type { WorksService } from '../works/works-service.js';
import { callTool, getPrompt, McpCallError, readResource } from './call.js';
import { McpConnectionError } from './connection.js';
import type { McpProgressEvent } from './notifications.js';
import { McpPool, McpPoolError, type McpPoolContext } from './pool.js';
import { sample, samplingDetails, samplingProvider, type McpSamplingHandler } from './sampling.js';

type SessionBroker = NonNullable<McpContext['mcpBroker']>;
type CallRequest = Extract<Parameters<SessionBroker>[0], { op: 'call' }>;

function argumentPreview(args: CallRequest['arguments']): string {
  const keys = Object.keys(args ?? {});
  // В карточки и мост телефона не попадают значения аргументов и данные транспорта.
  const names = keys.slice(0, 6).map(key => JSON.stringify(key.length > 32 ? `${key.slice(0, 31)}…` : key));
  const preview = names.join(', ');
  return preview.length > 240 ? `${preview.slice(0, 239)}…` : keys.length > 6 ? `${preview.slice(0, 237)}, …` : preview;
}

async function callHints(
  pool: McpPool, record: McpServerRecord, ctx: McpPoolContext, tool: string, signal: AbortSignal,
): Promise<McpCallCard['hints']> {
  // Подсказки не должны удерживать карточку, если каталог недоступен или отвечает медленно.
  const annotations = await Promise.race([
    pool.withConnection(record, ctx, async connection =>
      (await connection.listTools()).find(entry => entry.name === tool)?.annotations).catch(() => undefined),
    delay(500, undefined, { signal, ref: false }),
  ]);
  return {
    ...(annotations?.readOnlyHint === undefined ? {} : { readOnlyHint: annotations.readOnlyHint }),
    ...(annotations?.destructiveHint === undefined ? {} : { destructiveHint: annotations.destructiveHint }),
  };
}

function currentServer(
  records: McpServerRecord[], record: McpServerRecord, projectDir: string,
): McpServerRecord {
  const current = records.find(({ id }) => id === record.id);
  if (current === undefined || !visible(current, projectDir) || current.fingerprint !== record.fingerprint ||
      current.scope !== record.scope || current.auth !== record.auth || !isDeepStrictEqual(current.transport, record.transport)) {
    throw new Error(`MCP server "${record.id}" changed while awaiting approval. Request approval again.`);
  }
  return current;
}
type Catalog = {
  id: string;
  title: string;
  status: 'ready' | 'failing' | 'auth-required' | 'unavailable';
  tools: unknown[];
  resources: unknown[];
  prompts: unknown[];
};
const catalogKeys = ['tools', 'resources', 'prompts'] as const;
const textResult = (value: unknown): CallToolResult => ({ content: [{ type: 'text', text: JSON.stringify(value) }] });

function visible(record: McpServerRecord, projectDir: string): boolean {
  return record.enabled && (record.projects.length === 0 ||
    record.projects.some(project => isAbsolute(project) && resolve(project) === projectDir));
}

/** Инструмент виден и доступен к вызову: политика не список, он в списке или остальные идут через карточку. */
function toolAllowed(record: McpServerRecord, tool: string): boolean {
  return typeof record.policy !== 'object' || record.policy.allow.includes(tool) || record.policy.others === 'ask';
}

/** Перед вызовом нужна карточка: политика `'ask'` или список с `others: 'ask'` для инструмента не из списка. */
function needsCard(record: McpServerRecord, tool: string): boolean {
  return record.policy === 'ask' ||
    (typeof record.policy === 'object' && record.policy.others === 'ask' && !record.policy.allow.includes(tool));
}

function unavailable(server: string): Error {
  return new Error(`MCP server "${server}" is not available to this session.`);
}

async function catalogOf(
  pool: McpPool, record: McpServerRecord, ctx: McpPoolContext, query: string | null, full: boolean,
): Promise<Catalog | null> {
  const terms = query?.toLowerCase().trim().split(/\s+/) ?? [];
  const matches = (...fields: (string | undefined)[]): boolean => {
    const haystack = fields.join(' ').toLowerCase();
    return terms.every(term => haystack.includes(term));
  };
  const serverMatches = matches(record.id, record.title);
  const base = { id: record.id, title: record.title };
  try {
    const [toolList, resourceList, promptList] = await pool.withConnection(record, ctx, connection =>
      Promise.all([connection.listTools(), connection.listResources(), connection.listPrompts()]));
    const tools = toolList.filter(tool => toolAllowed(record, tool.name) &&
      (serverMatches || matches(tool.name, tool.description)));
    const resources = resourceList.filter(resource => serverMatches || matches(resource.name, resource.uri, resource.description));
    const prompts = promptList.filter(prompt => serverMatches || matches(prompt.name, prompt.description));
    if (!full && !serverMatches && tools.length === 0 && resources.length === 0 && prompts.length === 0) return null;
    return {
      ...base,
      status: 'ready',
      tools: tools.map(({ name, description, inputSchema }) => full ? { name, description, inputSchema } : name),
      resources: full ? resources : resources.map(resource => resource.uri),
      prompts: full ? prompts : prompts.map(prompt => prompt.name),
    };
  } catch (error) {
    if (!full && !serverMatches) return null;
    const status = error instanceof McpPoolError && error.kind === 'failing' ? 'failing'
      : error instanceof McpConnectionError && error.code === 'auth-required' ? 'auth-required' : 'unavailable';
    // Ошибка сервера может содержать stderr или тело ответа HTTP. В каталоге достаточно статуса.
    return { ...base, status, tools: [], resources: [], prompts: [] };
  }
}

function boundedCatalog(catalogs: Catalog[], maxBytes: number): CallToolResult {
  const result = { servers: [] as Catalog[], omittedServers: 0, omittedEntries: 0 };
  // Сначала место для карточек серверов, потом для элементов. Схемы всегда целые, а не обрезанный JSON.
  let remaining = maxBytes - Buffer.byteLength(JSON.stringify(result)) - 32;
  const selected: Array<{ source: Catalog; row: Catalog }> = [];
  for (const source of catalogs) {
    const row = { ...source, tools: [], resources: [], prompts: [] };
    const bytes = Buffer.byteLength(JSON.stringify(row)) + 1;
    if (bytes > remaining) {
      result.omittedServers++;
      continue;
    }
    remaining -= bytes;
    result.servers.push(row);
    selected.push({ source, row });
  }
  for (const { source, row } of selected) {
    for (const key of catalogKeys) {
      for (const entry of source[key]) {
        const bytes = Buffer.byteLength(JSON.stringify(entry)) + 1;
        if (bytes > remaining) {
          result.omittedEntries++;
          continue;
        }
        remaining -= bytes;
        row[key].push(entry);
      }
    }
  }
  return textResult(result);
}

/** Пул один на маршрут хоста. Контекст брокера связан с токеном сессии, а не полями запроса агента. */
export interface SessionMcpBrokerOptions {
  /** Карточка согласия на вызов при `policy: 'ask'` (T5.2). */
  requestMcpCall?: ConsentsService['requestMcpCall'];
  requestMcpElicitation?: ConsentsService['requestMcpElicitation'];
  openElicitationUrl?: (url: string, signal: AbortSignal) => Promise<void>;
  /** Смена worktree сессии обновляет roots живых соединений (T5.1). */
  onWorksChange?: WorksService['onChange'];
  /** Строка вызова в ленте сессии (T6.3). */
  onCall?: (ref: SessionRef, item: FeedTool) => void;
  /** OAuth-провайдер хоста для записей с `auth: 'oauth'` (тот же, что у «Проверить» в настройках). */
  authProvider?: (record: McpServerRecord) => OAuthClientProvider;
  now?: () => number;
}

export function createSessionMcpBroker(log: Log, options: SessionMcpBrokerOptions = {}) {
  const { requestMcpCall, requestMcpElicitation, openElicitationUrl, onWorksChange, onCall, authProvider, now = Date.now } = options;
  const pool = new McpPool({ resolveValues, log, ...(authProvider === undefined ? {} : { authProvider }) });
  onWorksChange?.((next, previous) => {
    const keyOf = ({ projectPath, map }: WorkEntry) => `${projectPath}\u0000${map.work.id}`;
    const previousMaps = new Map(previous.entries.map(entry => [keyOf(entry), entry.map]));
    for (const entry of next.entries) {
      const { map, projectPath } = entry;
      const previousMap = previousMaps.get(keyOf(entry));
      if (previousMap === map) continue;
      const previousCwds = new Map(previousMap?.sessions.map(session => [session.id, session.worktree?.path ?? projectPath]));
      for (const session of map.sessions) {
        const cwd = session.worktree?.path ?? projectPath;
        if (cwd === previousCwds.get(session.id)) continue;
        const sessionId = refKey({ projectPath, workId: map.work.id, sessionId: session.id });
        pool.updateSessionCwd({ sessionId, projectDir: projectPath, cwd });
      }
    }
  });
  return {
    forSession(ref: SessionRef): SessionBroker {
      const sessionId = refKey(ref);
      const projectDir = resolve(ref.projectPath);
      const invoke = async (
        request: Parameters<SessionBroker>[0], signal?: AbortSignal, onProgress?: (event: McpProgressEvent) => void,
      ): Promise<CallToolResult> => {
        // Читаем атомарный снимок на каждый вызов, даже если исполнитель сессии и соединение уже существуют.
        const records = (await readRegistry()).filter(record => visible(record, projectDir));
        const candidates = request.server === null ? records : records.filter(record => record.id === request.server);
        if (request.server !== null && candidates.length === 0) throw unavailable(request.server);
        if (request.op === 'find' && candidates.length === 0) return boundedCatalog([], request.maxBytes);

        const map = await readMap(ref.projectPath, ref.workId);
        const session = map.sessions.find(entry => entry.id === ref.sessionId);
        if (session === undefined) throw new Error('Registered MCP servers require an active Parley session.');
        signal?.throwIfAborted();
        const ctx = { sessionId, projectDir, cwd: session.worktree?.path ?? projectDir };

        if (request.op === 'find') {
          const catalogs = await Promise.all(candidates.map(record =>
            catalogOf(pool, record, ctx, request.query, request.server !== null)));
          return boundedCatalog(catalogs.filter(catalog => catalog !== null), request.maxBytes);
        }

        const record = candidates[0]!;
        const samplingFor = (target: McpServerRecord): McpSamplingHandler => async (params, samplingSignal) => {
          const current = currentServer(await readRegistry(), target, projectDir);
          if (current.sampling === 'off') throw new Error('MCP sampling is disabled.');
          const providerId = (await loadConfig()).config.mcpSamplingProvider;
          const details = samplingDetails(providerId, params);
          const entry = await samplingProvider(providerId, log);
          if (current.sampling === 'ask') {
            if (requestMcpCall === undefined) throw new Error('MCP sampling consent is not available.');
            const decision = await requestMcpCall({
              ref, server: current.id, tool: 'sampling/createMessage', argumentPreview: '', hints: {},
              sampling: details,
            }, samplingSignal);
            if (decision !== 'allow') throw new Error('MCP sampling was denied.');
          }
          const checkPolicy = async () => {
            const latest = currentServer(await readRegistry(), current, projectDir);
            if (latest.sampling !== current.sampling || (await loadConfig()).config.mcpSamplingProvider !== providerId) {
              throw new Error('MCP sampling settings changed during the request.');
            }
            samplingSignal.throwIfAborted();
          };
          await checkPolicy();
          const answer = await sample(entry, details, params, samplingSignal, log);
          await checkPolicy();
          return answer;
        };
        // HTTP callId нужен маршруту для повтора; имя артефакта назначает хост, чтобы сессии не могли выбрать один путь.
        const base = {
          callId: randomUUID(),
          artifactsDir: workPaths(ref.projectPath, ref.workId).artifacts,
          ...(signal === undefined ? {} : { signal }),
        };
        if (request.op === 'call') {
          if (!toolAllowed(record, request.tool)) {
            throw new Error(`Tool "${request.tool}" is not allowed by the policy of MCP server "${record.id}".`);
          }
          const call = async (target: McpServerRecord, timeoutMs?: number): Promise<CallToolResult> => {
            const { truncated, artifacts, ...result } = await callTool(pool, target, ctx, {
              ...base, sampling: samplingFor(target), ...(timeoutMs === undefined ? {} : { timeoutMs }), name: request.tool, args: request.arguments,
              ...(requestMcpElicitation === undefined ? {} : { elicitation: {
                ref, request: requestMcpElicitation,
                ...(openElicitationUrl === undefined ? {} : { openUrl: openElicitationUrl }),
              } }),
              ...(onProgress === undefined ? {} : { onProgress }),
            });
            return { ...result, ...(truncated ? { truncated, artifacts } : {}) };
          };
          if (!needsCard(record, request.tool)) return call(record);
          if (requestMcpCall === undefined) throw new Error('MCP call consent is not available.');
          const { tool } = request;
          const timeoutMs = Math.max(1, Math.round(record.timeoutSec * 1000));
          const deadlineAt = performance.now() + timeoutMs;
          const deadline = AbortSignal.timeout(timeoutMs);
          const callSignal = signal === undefined ? deadline : AbortSignal.any([signal, deadline]);
          try {
            const hints = await callHints(pool, record, ctx, tool, callSignal);
            const decision = await requestMcpCall({
              ref, server: record.id, tool, argumentPreview: argumentPreview(request.arguments), hints,
            }, callSignal, async () => {
              await updateRegistry(records => {
                callSignal.throwIfAborted();
                const current = currentServer(records, record, projectDir);
                if (current.policy === 'ask') current.policy = { allow: [tool], others: 'ask' };
                else if (current.policy !== 'allow' && !current.policy.allow.includes(tool)) {
                  current.policy = { ...current.policy, allow: [...current.policy.allow, tool] };
                }
                return records;
              });
            });
            if (decision === 'deny') throw new Error(`Tool "${tool}" on MCP server "${record.id}" was denied by the human.`);
            const current = currentServer(await readRegistry(), record, projectDir);
            callSignal.throwIfAborted();
            return call(current, Math.max(1, Math.round(deadlineAt - performance.now())));
          } catch (cause) {
            if (!callSignal.aborted) throw cause;
            const timeout = deadline.aborted && callSignal.reason === deadline.reason;
            throw new McpCallError(timeout ? 'timeout' : 'cancelled', record.id,
              `MCP server "${record.id}" tool "${tool}" ${timeout ? `timed out after ${record.timeoutSec} s` : 'was cancelled'}`,
              timeout ? record.timeoutSec : undefined, cause);
          }
        }
        return textResult(request.op === 'readResource'
          ? await readResource(pool, record, ctx, { ...base, sampling: samplingFor(record), uri: request.uri })
          : await getPrompt(pool, record, ctx, { ...base, sampling: samplingFor(record), name: request.name, args: request.arguments }));
      };
      return async (request, signal) => {
        if (request.op !== 'call' || onCall === undefined) return invoke(request, signal);
        const at = () => new Date(now()).toISOString();
        const item: FeedTool = { ...newTool(`mcp:${randomUUID()}`, `${request.server}.${request.tool}`, {}, at(), null), mcp: {} };
        const publish = (update: FeedTool): void => {
          try {
            onCall(ref, update);
          } catch {
            log.warn('MCP call activity listener failed', { sessionId: ref.sessionId });
          }
        };
        const finish = (outcome: FeedMcpOutcome): void => {
          const status: FeedToolStatus = outcome === 'ok' ? 'done' : outcome === 'cancelled' ? 'rejected' : 'failed';
          publish({ ...item, status, endedAt: at(), mcp: { outcome } });
        };
        publish(item);
        try {
          const result = await invoke(request, signal, ({ progress, total, message }) => {
            publish({
              ...item, mcp: { progress: {
                progress,
                ...(total === undefined ? {} : { total }),
                ...(message === undefined ? {} : { message }),
              } },
            });
          });
          finish(result.isError === true ? 'error' : 'ok');
          return result;
        } catch (error) {
          finish(error instanceof McpCallError ? error.kind : signal?.aborted === true ? 'cancelled' : 'error');
          throw error;
        }
      };
    },
    closeSession(ref: SessionRef): Promise<void> {
      return pool.closeSession(refKey(ref));
    },
    /** Запись сервера изменилась или вход выполнен: снять `failing` и закрыть его живые соединения. */
    resetServer(serverId: string): Promise<void> {
      return pool.resetStatus(serverId);
    },
  };
}
