import type { OAuthClientProvider } from '@modelcontextprotocol/sdk/client/auth.js';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { SSEClientTransport } from '@modelcontextprotocol/sdk/client/sse.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import type { StdioServerParameters } from '@modelcontextprotocol/sdk/client/stdio.js';
import type { Transport } from '@modelcontextprotocol/sdk/shared/transport.js';
import { CreateMessageRequestSchema, ListRootsRequestSchema } from '@modelcontextprotocol/sdk/types.js';
import type {
  Prompt,
  Resource,
  ServerCapabilities,
  Tool,
} from '@modelcontextprotocol/sdk/types.js';
import { Stream } from 'node:stream';
import type { Readable } from 'node:stream';
import { pathToFileURL } from 'node:url';
import type { McpServerRecord, McpTransport } from '@parley/core';
import type { Log } from '../log.js';
import { safeText, secretValues } from '../capabilities/redact.js';
import { readHostVersion } from '../version.js';
import { McpSamplingScope } from './sampling.js';
import { McpElicitations } from './elicitation.js';
import { CatalogCache, McpNotifications } from './notifications.js';
import { isMcpAuthError, MCP_AUTH_REQUIRED_MESSAGE } from './oauth.js';

/**
 * Подключение одного MCP-сервера (план 2026-12-04, §4.3, §4.7, задача T2.1): клиент `Client`
 * из SDK с транспортом по `transport.kind` — stdio, streamable HTTP или SSE.
 *
 * Это нижний слой брокера: пулом и переключением после падения ведает T2.2, вызовами инструментов
 * — T2.3. Секреты записи сюда не попадают: T1.3 раскрывает `env`/`headers` записи в обычные
 * значения, поэтому здесь принимается готовый `Record<string, string>`.
 */

/** Хвост stderr дочернего процесса, байт (§4.3: последние 2 КБ уходят в сообщения об ошибке). */
export const STDERR_TAIL_BYTES = 2048;

/** Потолок страниц каталога: сервер, повторяющий `nextCursor`, не должен зациклить клиента. */
export const LIST_MAX_PAGES = 50;

// После падения процесса трубы уже закрыты, но последние куски stderr ещё могут идти через
// pipe: даём им долиться, иначе сообщение об ошибке придёт без хвоста.
const STDERR_DRAIN_MS = 250;

/**
 * Разрешённые переменные окружения хоста для stdio-процесса (§4.3): только `PATH`, `HOME` и `LANG`.
 * `StdioClientTransport` в SDK 1.30.0 безусловно добавляет к переданному env и свой безопасный
 * список (`LOGNAME`, `SHELL`, `TERM`, `USER`) — отключить это нельзя; остальное окружение хоста
 * (токены провайдеров, секреты) к серверу не уходит.
 */
const HOST_ENV_KEYS = ['PATH', 'HOME', 'LANG'] as const;

function minimalHostEnv(): Record<string, string> {
  const env: Record<string, string> = {};
  for (const key of HOST_ENV_KEYS) {
    const value = process.env[key];
    // Экспортированные bash-функции приходят в env строками вида `() {...}` — не передаём их,
    // как и SDK в `getDefaultEnvironment()`.
    if (value !== undefined && !value.startsWith('()')) {
      env[key] = value;
    }
  }
  return env;
}

/** Готовые значения для одного подключения: раскрытые T1.3 env/headers записи и cwd для stdio. */
export interface McpConnectionValues {
  /** Значения `env` записи (для stdio) поверх минимального окружения хоста. */
  env?: Record<string, string>;
  /** Значения `headers` записи (для HTTP и SSE). */
  headers?: Record<string, string>;
  /** Рабочий каталог stdio-процесса (§4.3 — папка сессии, а не папка хоста); по умолчанию — `cwd` записи. */
  cwd?: string;
  /** Текущие пути для roots/list. Вне контекста пула (например, при проверке сервера) список пуст. */
  rootPaths?: () => readonly string[];
  /** OAuth-секреты записи для HTTP/SSE; SDK сам добавляет Bearer и обновляет токен. */
  authProvider?: OAuthClientProvider;
  canElicit?: () => boolean;
}

/** Значения короче этого в тексте ошибок не вычищаем: `1` или `-y` превратили бы в `[redacted]` каждое вхождение. */
const MIN_ERROR_SECRET_LENGTH = 6;

/**
 * Вычистка текста ошибки от значений секретов записи. Длинные значения заменяются первыми: если одно
 * значение — подстрока другого, от длинного не остаётся видимых кусков. Короткие значения пропускаются.
 * `null` — текст нельзя отдать (переполнение списка секретов) или он пуст.
 */
export function scrubErrorText(text: string, secrets: readonly string[]): string | null {
  const usable = secrets.filter((secret) => secret.length >= MIN_ERROR_SECRET_LENGTH);
  return safeText(text, usable.sort((a, b) => b.length - a.length));
}

/** Ошибка подключения: сообщение уже включает хвост stderr, если процесс что-то писал в него. */
export class McpConnectionError extends Error {
  /** Хвост последних 2 КБ stderr процесса (пусто для HTTP/SSE и для молча умершего процесса). */
  readonly stderrTail: string;
  readonly code: 'auth-required' | undefined;

  constructor(
    message: string,
    options: { cause?: unknown; stderrTail?: string; code?: 'auth-required' } = {},
  ) {
    const cause = options.cause === undefined ? {} : { cause: options.cause };
    super(message, cause);
    this.name = 'McpConnectionError';
    this.stderrTail = options.stderrTail ?? '';
    this.code = options.code;
  }
}

/** Поток stderr из SDK: базовый `Stream` в типах Node не объявляет флаги читателя — уточняем структуру. */
type StderrStream = Stream & Pick<Readable, 'destroyed' | 'readableEnded'>;

/** Хвост stderr: накапливает последние `STDERR_TAIL_BYTES` байт из потока `StdioClientTransport`. */
class StderrTail {
  private text = '';
  private stream: StderrStream | null = null;

  attach(stream: Stream | null): void {
    this.stream = stream as StderrStream | null;
    // Слушатель навешивается до `start()`: PassThrough из SDK живёт с момента конструктора,
    // и без потребителя поток не течёт — первые строки ошибки терялись бы.
    stream?.on('data', (chunk: Buffer | string) =>
      this.push(typeof chunk === 'string' ? chunk : chunk.toString('utf8')),
    );
  }

  push(chunk: string): void {
    this.text += chunk;
    const bytes = Buffer.byteLength(this.text, 'utf8');
    if (bytes > STDERR_TAIL_BYTES) {
      this.text = Buffer.from(this.text, 'utf8')
        .subarray(bytes - STDERR_TAIL_BYTES)
        .toString('utf8');
    }
  }

  get value(): string {
    return this.text;
  }

  /** Ждёт конца потока stderr не дольше `STDERR_DRAIN_MS` — чтобы хвост попал в сообщение. */
  async drain(): Promise<void> {
    const stream = this.stream;
    if (stream === null || stream.destroyed || stream.readableEnded) {
      return;
    }
    await new Promise<void>((resolve) => {
      const done = () => {
        clearTimeout(timer);
        resolve();
      };
      const timer = setTimeout(done, STDERR_DRAIN_MS);
      timer.unref();
      stream.once('end', done);
      stream.once('close', done);
    });
  }
}

function parseUrl(serverId: string, raw: string): URL {
  try {
    return new URL(raw);
  } catch {
    // §4.7: сообщение не содержит query, фрагмент и `user:pass@` — там бывают ключи. У нечитаемого
    // URL их надёжно не вырезать, поэтому сам URL не цитируется вовсе.
    throw new McpConnectionError(
      `MCP server "${serverId}" has an invalid transport url (the url is not shown: it may contain secrets)`,
    );
  }
}

function createTransport(
  record: McpServerRecord,
  values: McpConnectionValues,
  stderr: StderrTail,
): Transport {
  const transport: McpTransport = record.transport;
  if (transport.kind === 'stdio') {
    const params: StdioServerParameters = {
      command: transport.command,
      args: transport.args,
      // §4.3: env записи с подставленными секретами поверх минимального окружения хоста.
      env: { ...minimalHostEnv(), ...values.env },
      // Хвост stderr нужен для сообщений об ошибке (§4.3, §4.7) — процесс не должен писать его в хост.
      stderr: 'pipe',
    };
    const cwd = values.cwd ?? transport.cwd;
    if (cwd !== undefined) {
      params.cwd = cwd;
    }
    const stdio = new StdioClientTransport(params);
    stderr.attach(stdio.stderr);
    return stdio;
  }

  const url = parseUrl(record.id, transport.url);
  const headers = values.headers;
  const authProvider = record.auth === 'oauth' ? values.authProvider : undefined;
  const options = {
    ...(headers !== undefined && Object.keys(headers).length > 0
      ? { requestInit: { headers } }
      : {}),
    ...(authProvider === undefined ? {} : { authProvider }),
  };
  if (transport.kind === 'http') {
    // Геттер `sessionId` у HTTP-транспорта в SDK 1.30.0 возвращает `string | undefined`, что при
    // exactOptionalPropertyTypes не сходится с `Transport.sessionId?: string`; по интерфейсу
    // всё в порядке — каст только для проверщика.
    return new StreamableHTTPClientTransport(url, options) as Transport;
  }
  return new SSEClientTransport(url, options);
}

/** Страница каталога: записи и курсор следующей страницы, если сервер их ещё отдаёт. */
interface ListPage<T> {
  entries: T[];
  nextCursor?: string | undefined;
}

/**
 * SDK отдаёт каталоги страницами: идём за `nextCursor`, пока он не кончился, но не больше
 * `LIST_MAX_PAGES` страниц — сломанный сервер с бесконечным курсором даёт ошибку с id сервера,
 * а не вешает клиента.
 */
async function listAll<T>(
  serverId: string,
  catalog: string,
  fetchPage: (cursor?: string) => Promise<ListPage<T>>,
): Promise<T[]> {
  const entries: T[] = [];
  let cursor: string | undefined;
  for (let taken = 0; taken < LIST_MAX_PAGES; taken += 1) {
    const page = await fetchPage(cursor);
    entries.push(...page.entries);
    const next = page.nextCursor;
    if (next === undefined || next === '') {
      return entries;
    }
    cursor = next;
  }
  throw new McpConnectionError(
    `MCP server "${serverId}" ${catalog} did not finish after ${LIST_MAX_PAGES} pages`,
  );
}

/**
 * Одно живое подключение к MCP-серверу. Каталогные методы запрашивают только то, что сервер
 * объявил в `initialize` (§4.7); для необъявленного каталога возвращают пустой список.
 */
export class McpConnection {
  /** Клиент SDK: им пользуются слои выше (пул T2.2, вызовы T2.3). */
  readonly client: Client;
  /** Возможности сервера из ответа `initialize`. */
  get capabilities(): ServerCapabilities {
    return this.client.getServerCapabilities() ?? {};
  }
  /** Идентификатор записи — для сообщений (§4.3: `server <id> exited …`). */
  readonly serverId: string;
  readonly notifications: McpNotifications;
  readonly elicitations: McpElicitations;

  readonly sampling = new McpSamplingScope();

  private readonly catalogs = {
    tools: new CatalogCache<Tool>(),
    resources: new CatalogCache<Resource>(),
    prompts: new CatalogCache<Prompt>(),
  };
  private readonly transport: Transport;
  private readonly stderr: StderrTail;

  private constructor(
    serverId: string,
    client: Client,
    transport: Transport,
    stderr: StderrTail,
    private readonly secrets: readonly string[],
    canElicit: () => boolean,
    log?: Log,
  ) {
    this.serverId = serverId;
    this.client = client;
    this.transport = transport;
    this.stderr = stderr;
    this.elicitations = new McpElicitations(client, serverId, canElicit, log);
    this.notifications = new McpNotifications(client, serverId, (catalog) => {
      this.catalogs[catalog].clear();
    }, log);
  }

  /** В тексте прогресса сервер может повторить переданные ему значения. */
  progressMessage(message: string, argumentSecrets: readonly string[]): string | null {
    if (this.elicitations.hasPrivateInput) return null;
    return safeText(message, [...this.secrets, ...argumentSecrets].sort((a, b) => b.length - a.length));
  }

  /**
   * Текст сервера (stderr, тело ответа, сообщение SDK) может повторить значения записи: env, заголовки,
   * аргументы, URL. Перед тем как он уйдёт в ошибку и дойдёт до агента, их вычищает `safeText`;
   * без разбора (переполнение списка секретов) текст не отдаётся вовсе.
   */
  scrub(text: string): string {
    return scrubErrorText(text, this.secrets) ?? '';
  }

  /**
   * Запускает транспорт по записи и выполняет `initialize`. Ошибка — `McpConnectionError`
   * с понятным сообщением и хвостом stderr процесса (для stdio, §4.7 «не запускается: <stderr>»).
   */
  static async connect(
    record: McpServerRecord,
    values: McpConnectionValues = {},
    log?: Log,
  ): Promise<McpConnection> {
    const stderr = new StderrTail();
    const transport = createTransport(record, values, stderr);
    const client = new Client(
      { name: 'parley-host', title: 'Parley', version: readHostVersion() },
      { capabilities: { roots: { listChanged: true }, elicitation: { form: {}, url: {} }, ...(record.sampling === 'off' ? {} : { sampling: {} }) } },
    );
    client.setRequestHandler(ListRootsRequestSchema, () => {
      const uris = new Set(values.rootPaths?.().map((path) => pathToFileURL(path).href));
      return { roots: Array.from(uris, (uri) => ({ uri })) };
    });
    // Список строится до попытки подключения: он нужен и прогрессу, и тексту ошибки подключения.
    const secrets = secretValues({ ...record.transport, env: values.env, headers: values.headers });
    const connection = new McpConnection(record.id, client, transport, stderr, secrets, values.canElicit ?? (() => false), log);
    if (record.sampling !== 'off') {
      client.setRequestHandler(CreateMessageRequestSchema, ({ params }, { signal }) => connection.sampling.handle(params, signal));
    }
    try {
      await client.connect(transport);
    } catch (cause) {
      await stderr.drain();
      // Процесс мог уже уйти сам; close() закрывает то, что осталось (stdio-SDK убивает child).
      await transport.close().catch(() => {});
      if (record.auth === 'oauth' && isMcpAuthError(cause)) {
        throw new McpConnectionError(`MCP server "${record.id}": ${MCP_AUTH_REQUIRED_MESSAGE}`, {
          code: 'auth-required',
        });
      }
      // SDK может включить тело ответа OAuth-сервера в сообщение. Для OAuth-записи наружу уходит
      // только безопасный общий текст: там могут быть токены или client_secret.
      const reason =
        record.auth === 'oauth'
          ? 'OAuth authorization failed'
          : cause instanceof Error && cause.message !== ''
            ? cause.message
            : String(cause);
      // И сообщение SDK (для HTTP в нём тело ответа), и хвост stderr могут повторять секреты записи.
      const safeReason = connection.scrub(reason) || 'connection failed';
      const tail = connection.scrub(stderr.value);
      const message =
        tail === ''
          ? `MCP server "${record.id}" failed to connect: ${safeReason}`
          : `MCP server "${record.id}" failed to connect: ${safeReason}\nserver stderr (last ${STDERR_TAIL_BYTES} bytes):\n${tail}`;
      throw new McpConnectionError(
        message,
        // `cause` не передаём: в нём то же сообщение SDK без вычистки.
        { stderrTail: tail },
      );
    }
    return connection;
  }

  /** Хвост последних 2 КБ stderr процесса — пустая строка для HTTP/SSE (§4.3, ошибки падения пула). */
  stderrTail(): string {
    return this.elicitations.hasPrivateInput ? '' : this.scrub(this.stderr.value);
  }

  async listTools(): Promise<Tool[]> {
    if (!this.capabilities.tools) {
      return [];
    }
    return this.catalogs.tools.get(() =>
      listAll(this.serverId, 'tools/list', async (cursor) => {
        const result = await this.client.listTools(cursor === undefined ? {} : { cursor });
        return { entries: result.tools, nextCursor: result.nextCursor };
      }),
    );
  }

  async listResources(): Promise<Resource[]> {
    if (!this.capabilities.resources) {
      return [];
    }
    return this.catalogs.resources.get(() =>
      listAll(this.serverId, 'resources/list', async (cursor) => {
        const result = await this.client.listResources(cursor === undefined ? {} : { cursor });
        return { entries: result.resources, nextCursor: result.nextCursor };
      }),
    );
  }

  async listPrompts(): Promise<Prompt[]> {
    if (!this.capabilities.prompts) {
      return [];
    }
    return this.catalogs.prompts.get(() =>
      listAll(this.serverId, 'prompts/list', async (cursor) => {
        const result = await this.client.listPrompts(cursor === undefined ? {} : { cursor });
        return { entries: result.prompts, nextCursor: result.nextCursor };
      }),
    );
  }

  /** Закрывает соединение; для stdio SDK завершает процесс (`stdin.end()`, затем SIGTERM). Повтор вызова безопасен. */
  async close(): Promise<void> {
    this.notifications.close();
    await this.client.close().catch(() => {});
    // Если `client.close()` не дошёл до транспорта (гонка закрытий), транспорт закрываем сами.
    await this.transport.close().catch(() => {});
  }
}
