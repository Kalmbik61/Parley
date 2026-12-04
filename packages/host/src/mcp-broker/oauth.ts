import { randomBytes } from 'node:crypto';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { auth, UnauthorizedError } from '@modelcontextprotocol/sdk/client/auth.js';
import type { OAuthClientProvider } from '@modelcontextprotocol/sdk/client/auth.js';
import { SSEClientTransport } from '@modelcontextprotocol/sdk/client/sse.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import {
  OAuthClientInformationFullSchema,
  OAuthClientInformationSchema,
  OAuthTokensSchema,
} from '@modelcontextprotocol/sdk/shared/auth.js';
import type {
  OAuthClientInformationMixed,
  OAuthClientMetadata,
  OAuthTokens,
} from '@modelcontextprotocol/sdk/shared/auth.js';
import { OAuthError } from '@modelcontextprotocol/sdk/server/auth/errors.js';
import { clearSecret, readMcpSecret, writeMcpSecret } from '@parley/core';
import type { McpSecretId, McpServerRecord } from '@parley/core';
import type { Log } from '../log.js';

export const MCP_OAUTH_CALLBACK_PATH = '/mcp/oauth/callback';
export const MCP_AUTH_REQUIRED_MESSAGE = 'нужен вход в Настройках → MCP';

const LOGIN_TTL_MS = 10 * 60 * 1000;

interface StoredOAuthState {
  clientInformation?: OAuthClientInformationMixed;
  tokens?: OAuthTokens;
  codeVerifier?: string;
}

interface PendingLogin {
  serverId: string;
  transport: SSEClientTransport | StreamableHTTPClientTransport;
  createdAt: number;
}

export interface McpOAuthService {
  startLogin(record: McpServerRecord): Promise<string>;
  authProvider(record: McpServerRecord): OAuthClientProvider;
  handleCallback(req: IncomingMessage, res: ServerResponse): void;
}

export interface McpOAuthOptions {
  origin(): string | null;
  log: Log;
}

/** Ошибка без сообщения SDK: ответ сервера авторизации может содержать переданные ему секреты. */
export class McpAuthRequiredError extends Error {
  readonly code = 'auth-required';
  readonly serverId: string;

  constructor(serverId: string) {
    super(`MCP server "${serverId}": ${MCP_AUTH_REQUIRED_MESSAGE}`);
    this.name = 'McpAuthRequiredError';
    this.serverId = serverId;
  }
}

export function isMcpAuthError(error: unknown): boolean {
  if (
    error instanceof McpAuthRequiredError ||
    error instanceof UnauthorizedError ||
    error instanceof OAuthError
  ) {
    return true;
  }
  return (
    typeof error === 'object' &&
    error !== null &&
    'code' in error &&
    (error as { code?: unknown }).code === 401
  );
}

const secretId = (serverId: string): McpSecretId => `mcp-oauth:${serverId}`;

function clientInformation(value: unknown): OAuthClientInformationMixed | undefined {
  const full = OAuthClientInformationFullSchema.safeParse(value);
  if (full.success) return full.data;
  const basic = OAuthClientInformationSchema.safeParse(value);
  return basic.success ? basic.data : undefined;
}

function storedState(value: string | null): StoredOAuthState {
  if (value === null) return {};
  try {
    const raw: unknown = JSON.parse(value);
    if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) return {};
    const record = raw as Record<string, unknown>;
    const parsedClient = clientInformation(record.clientInformation);
    const parsedTokens = OAuthTokensSchema.safeParse(record.tokens);
    return {
      ...(parsedClient === undefined ? {} : { clientInformation: parsedClient }),
      ...(parsedTokens.success ? { tokens: parsedTokens.data } : {}),
      ...(typeof record.codeVerifier === 'string' ? { codeVerifier: record.codeVerifier } : {}),
    };
  } catch {
    return {};
  }
}

async function readState(serverId: string): Promise<StoredOAuthState> {
  return storedState(await readMcpSecret(secretId(serverId)));
}

let stateWriteQueue: Promise<void> = Promise.resolve();

function updateState(
  serverId: string,
  update: (state: StoredOAuthState) => StoredOAuthState,
): Promise<void> {
  const run = stateWriteQueue
    .catch(() => {})
    .then(async () => {
      const next = update(await readState(serverId));
      if (Object.keys(next).length === 0) {
        await clearSecret(secretId(serverId));
      } else {
        await writeMcpSecret(secretId(serverId), JSON.stringify(next));
      }
    });
  stateWriteQueue = run;
  return run;
}

/** Ручная регистрация для сервера без DCR; смена клиента отзывает старый вход локально. */
export async function saveMcpOAuthClient(
  serverId: string,
  clientId: string,
  clientSecret?: string,
): Promise<void> {
  if (clientId.length === 0) throw new Error('MCP OAuth client_id must not be empty');
  await updateState(serverId, () => ({
    clientInformation: {
      client_id: clientId,
      ...(clientSecret === undefined || clientSecret === '' ? {} : { client_secret: clientSecret }),
    },
  }));
}

class SecretOAuthClientProvider implements OAuthClientProvider {
  readonly redirectUrl: string;

  constructor(
    private readonly serverId: string,
    redirectOrigin: string,
    private readonly onRedirect?: (url: URL) => void,
    private readonly onState?: (state: string) => void,
  ) {
    this.redirectUrl = `${redirectOrigin}${MCP_OAUTH_CALLBACK_PATH}`;
  }

  get clientMetadata(): OAuthClientMetadata {
    return {
      client_name: 'Parley',
      redirect_uris: [this.redirectUrl],
      grant_types: ['authorization_code', 'refresh_token'],
      response_types: ['code'],
      token_endpoint_auth_method: 'none',
    };
  }

  state(): string {
    const state = randomBytes(32).toString('base64url');
    this.onState?.(state);
    return state;
  }

  async clientInformation(): Promise<OAuthClientInformationMixed | undefined> {
    return (await readState(this.serverId)).clientInformation;
  }

  async saveClientInformation(information: OAuthClientInformationMixed): Promise<void> {
    await updateState(this.serverId, (state) => ({ ...state, clientInformation: information }));
  }

  async tokens(): Promise<OAuthTokens | undefined> {
    return (await readState(this.serverId)).tokens;
  }

  async saveTokens(tokens: OAuthTokens): Promise<void> {
    await updateState(this.serverId, (state) => {
      const next = { ...state, tokens };
      delete next.codeVerifier;
      return next;
    });
  }

  async saveCodeVerifier(codeVerifier: string): Promise<void> {
    await updateState(this.serverId, (state) => ({ ...state, codeVerifier }));
  }

  async codeVerifier(): Promise<string> {
    const verifier = (await readState(this.serverId)).codeVerifier;
    if (verifier === undefined) {
      throw new Error(`MCP OAuth PKCE verifier is missing for server "${this.serverId}"`);
    }
    return verifier;
  }

  redirectToAuthorization(authorizationUrl: URL): void {
    if (this.onRedirect === undefined) throw new McpAuthRequiredError(this.serverId);
    this.onRedirect(authorizationUrl);
  }

  async invalidateCredentials(
    scope: 'all' | 'client' | 'tokens' | 'verifier' | 'discovery',
  ): Promise<void> {
    if (scope === 'discovery') return;
    await updateState(this.serverId, (state) => {
      if (scope === 'all') return {};
      const next = { ...state };
      if (scope === 'client') delete next.clientInformation;
      if (scope === 'tokens') delete next.tokens;
      if (scope === 'verifier') delete next.codeVerifier;
      return next;
    });
  }
}

function remoteUrl(record: McpServerRecord): URL {
  if (record.transport.kind === 'stdio') {
    throw new Error(`MCP server "${record.id}" does not use OAuth over stdio`);
  }
  try {
    return new URL(record.transport.url);
  } catch {
    throw new Error(
      `MCP server "${record.id}" has an invalid OAuth url (the url is not shown: it may contain secrets)`,
    );
  }
}

function oauthTransport(
  record: McpServerRecord,
  provider: OAuthClientProvider,
): SSEClientTransport | StreamableHTTPClientTransport {
  const url = remoteUrl(record);
  return record.transport.kind === 'http'
    ? new StreamableHTTPClientTransport(url, { authProvider: provider })
    : new SSEClientTransport(url, { authProvider: provider });
}

function html(res: ServerResponse, status: number, text: string): void {
  const body = `<!doctype html><html lang="ru"><meta charset="utf-8"><title>Parley MCP</title><body>${text}</body></html>`;
  res.writeHead(status, {
    'Content-Type': 'text/html; charset=utf-8',
    'Content-Length': String(Buffer.byteLength(body)),
    'Content-Security-Policy': "default-src 'none'",
    'Cache-Control': 'no-store',
  });
  res.end(body);
}

export function createMcpOAuthService(options: McpOAuthOptions): McpOAuthService {
  const pending = new Map<string, PendingLogin>();

  const origin = (serverId: string): string => {
    const value = options.origin();
    if (value === null)
      throw new Error(`MCP OAuth callback is unavailable for server "${serverId}"`);
    return value.replace(/\/$/, '');
  };

  const providerFor = (
    record: McpServerRecord,
    onRedirect?: (url: URL) => void,
    onState?: (state: string) => void,
  ): SecretOAuthClientProvider => {
    remoteUrl(record);
    return new SecretOAuthClientProvider(record.id, origin(record.id), onRedirect, onState);
  };

  const prune = (): void => {
    const oldest = Date.now() - LOGIN_TTL_MS;
    for (const [state, login] of pending) {
      if (login.createdAt < oldest) pending.delete(state);
    }
  };

  const finishCallback = async (req: IncomingMessage, res: ServerResponse): Promise<void> => {
    let query: URLSearchParams;
    try {
      query = new URL(req.url ?? '', 'http://127.0.0.1').searchParams;
    } catch {
      html(res, 400, 'Вход не выполнен. Вернитесь в Настройки → MCP и попробуйте снова.');
      return;
    }
    const state = query.get('state');
    const login = state === null ? undefined : pending.get(state);
    if (state === null || login === undefined) {
      options.log.warn('MCP OAuth callback rejected', { reason: 'state' });
      html(res, 400, 'Вход не выполнен. Вернитесь в Настройки → MCP и попробуйте снова.');
      return;
    }
    pending.delete(state);
    try {
      const code = query.get('code');
      if (code === null || query.has('error')) {
        html(res, 400, 'Вход не выполнен. Вернитесь в Настройки → MCP и попробуйте снова.');
        return;
      }
      await login.transport.finishAuth(code);
      options.log.info('MCP OAuth sign-in completed', { serverId: login.serverId });
      html(res, 200, 'Вход выполнен. Можно закрыть эту страницу и вернуться в Parley.');
    } catch {
      options.log.warn('MCP OAuth callback failed', { serverId: login.serverId });
      html(res, 400, 'Вход не выполнен. Вернитесь в Настройки → MCP и попробуйте снова.');
    } finally {
      await login.transport.close().catch(() => {});
    }
  };

  return {
    authProvider(record) {
      return providerFor(record);
    },

    async startLogin(record) {
      prune();
      for (const [state, login] of pending) {
        if (login.serverId === record.id) pending.delete(state);
      }
      const serverUrl = remoteUrl(record);
      let authorizationUrl: URL | undefined;
      let loginState: string | undefined;
      const provider = providerFor(
        record,
        (url) => {
          authorizationUrl = url;
        },
        (state) => {
          loginState = state;
        },
      );
      try {
        const result = await auth(provider, { serverUrl });
        if (result !== 'REDIRECT' || authorizationUrl === undefined || loginState === undefined) {
          throw new Error('authorization URL was not produced');
        }
        pending.set(loginState, {
          serverId: record.id,
          transport: oauthTransport(record, provider),
          createdAt: Date.now(),
        });
        return authorizationUrl.toString();
      } catch {
        options.log.warn('MCP OAuth sign-in failed', { serverId: record.id });
        throw new Error(`MCP OAuth sign-in failed for server "${record.id}"`);
      }
    },

    handleCallback(req, res) {
      void finishCallback(req, res);
    },
  };
}
