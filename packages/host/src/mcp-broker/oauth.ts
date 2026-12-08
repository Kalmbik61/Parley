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
export const MCP_AUTH_REQUIRED_MESSAGE = 'sign-in required in Settings → MCP';

const LOGIN_TTL_MS = 10 * 60 * 1000;

interface StoredClientRegistration {
  source: 'dcr' | 'manual';
  redirectUri?: string;
}

interface StoredOAuthState {
  clientInformation?: OAuthClientInformationMixed;
  clientRegistration?: StoredClientRegistration;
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
  /** Токены записаны после callback: хост сбрасывает состояние сервера в соединениях сессий. */
  onSignedIn?(serverId: string): void | Promise<void>;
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

function clientRegistration(
  value: unknown,
  information: OAuthClientInformationMixed | undefined,
): StoredClientRegistration | undefined {
  if (typeof value === 'object' && value !== null && !Array.isArray(value)) {
    const record = value as Record<string, unknown>;
    if (record.source === 'dcr' || record.source === 'manual') {
      return {
        source: record.source,
        ...(typeof record.redirectUri === 'string' ? { redirectUri: record.redirectUri } : {}),
      };
    }
  }
  // Секрет первой версии T4.3 не имел пометки: полный ответ DCR отличается от ручных
  // client_id/client_secret собственным списком redirect_uris.
  if (information !== undefined && 'redirect_uris' in information) {
    const redirectUri = Array.isArray(information.redirect_uris)
      ? information.redirect_uris[0]
      : undefined;
    return { source: 'dcr', ...(typeof redirectUri === 'string' ? { redirectUri } : {}) };
  }
  return information === undefined ? undefined : { source: 'manual' };
}

function storedState(value: string | null): StoredOAuthState {
  if (value === null) return {};
  try {
    const raw: unknown = JSON.parse(value);
    if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) return {};
    const record = raw as Record<string, unknown>;
    const parsedClient = clientInformation(record.clientInformation);
    const parsedRegistration = clientRegistration(record.clientRegistration, parsedClient);
    const parsedTokens = OAuthTokensSchema.safeParse(record.tokens);
    return {
      ...(parsedClient === undefined ? {} : { clientInformation: parsedClient }),
      ...(parsedRegistration === undefined ? {} : { clientRegistration: parsedRegistration }),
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
  redirectUri?: string,
): Promise<void> {
  if (clientId.length === 0) throw new Error('MCP OAuth client_id must not be empty');
  await updateState(serverId, () => ({
    clientInformation: {
      client_id: clientId,
      ...(clientSecret === undefined || clientSecret === '' ? {} : { client_secret: clientSecret }),
    },
    clientRegistration: { source: 'manual', ...(redirectUri === undefined ? {} : { redirectUri }) },
  }));
}

class SecretOAuthClientProvider implements OAuthClientProvider {
  readonly redirectUrl: string;

  constructor(
    private readonly serverId: string,
    redirectOrigin: string,
    private readonly onRedirect?: (url: URL) => void,
    private readonly onState?: (state: string) => void,
    private readonly interactive = false,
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

  async prepareInteractiveClient(): Promise<'unchanged' | 'dcr-reset' | 'manual-changed'> {
    const state = await readState(this.serverId);
    const registration = state.clientRegistration;
    if (state.clientInformation === undefined || registration === undefined) return 'unchanged';
    if (registration.redirectUri === undefined) {
      await updateState(this.serverId, (current) => ({
        ...current,
        ...(current.clientRegistration === undefined
          ? {}
          : {
              clientRegistration: { ...current.clientRegistration, redirectUri: this.redirectUrl },
            }),
      }));
      return 'unchanged';
    }
    if (registration.redirectUri === this.redirectUrl) return 'unchanged';
    if (registration.source === 'manual') {
      await updateState(this.serverId, (current) => ({
        ...current,
        clientRegistration: { source: 'manual', redirectUri: this.redirectUrl },
      }));
      return 'manual-changed';
    }
    await updateState(this.serverId, (current) => {
      const next = {
        ...current,
        clientRegistration: { source: 'dcr' as const, redirectUri: this.redirectUrl },
      };
      delete next.clientInformation;
      // Токены намеренно остаются: refresh не зависит от порта callback.
      return next;
    });
    return 'dcr-reset';
  }

  async saveClientInformation(information: OAuthClientInformationMixed): Promise<void> {
    await updateState(this.serverId, (state) => ({
      ...state,
      clientInformation: information,
      clientRegistration: { source: 'dcr', redirectUri: this.redirectUrl },
    }));
  }

  async tokens(): Promise<OAuthTokens | undefined> {
    // Явный вход всегда заканчивается authorization URL; сохранённый refresh используется
    // обычными подключениями, но не должен незаметно заменять интерактивный сценарий.
    if (this.interactive) return undefined;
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
      if (scope === 'client') {
        delete next.clientInformation;
        delete next.clientRegistration;
      }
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
    interactive = false,
  ): SecretOAuthClientProvider => {
    remoteUrl(record);
    return new SecretOAuthClientProvider(
      record.id,
      origin(record.id),
      onRedirect,
      onState,
      interactive,
    );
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
      html(res, 400, 'Sign-in failed. Return to Settings → MCP and try again.');
      return;
    }
    const state = query.get('state');
    const login = state === null ? undefined : pending.get(state);
    if (state === null || login === undefined) {
      options.log.warn('MCP OAuth callback rejected', { reason: 'state' });
      html(res, 400, 'Sign-in failed. Return to Settings → MCP and try again.');
      return;
    }
    pending.delete(state);
    try {
      const code = query.get('code');
      if (code === null || query.has('error')) {
        html(res, 400, 'Sign-in failed. Return to Settings → MCP and try again.');
        return;
      }
      await login.transport.finishAuth(code);
      options.log.info('MCP OAuth sign-in completed', { serverId: login.serverId });
      try {
        await options.onSignedIn?.(login.serverId);
      } catch {
        options.log.warn('MCP OAuth sign-in listener failed', { serverId: login.serverId });
      }
      html(res, 200, 'Signed in. You can close this page and return to Parley.');
    } catch {
      options.log.warn('MCP OAuth callback failed', { serverId: login.serverId });
      html(res, 400, 'Sign-in failed. Return to Settings → MCP and try again.');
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
        true,
      );
      let redirectChange: 'unchanged' | 'dcr-reset' | 'manual-changed' = 'unchanged';
      try {
        redirectChange = await provider.prepareInteractiveClient();
        if (redirectChange !== 'unchanged') {
          options.log.warn('MCP OAuth redirect URI changed', {
            serverId: record.id,
            client: redirectChange === 'dcr-reset' ? 'dcr' : 'manual',
          });
        }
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
        options.log.warn('MCP OAuth sign-in failed', {
          serverId: record.id,
          ...(redirectChange === 'unchanged' ? {} : { reason: 'redirect-uri-changed' }),
        });
        if (redirectChange !== 'unchanged') {
          throw new Error(
            `MCP OAuth redirect URI changed for server "${record.id}"; sign-in was not completed`,
          );
        }
        throw new Error(`MCP OAuth sign-in failed for server "${record.id}"`);
      }
    },

    handleCallback(req, res) {
      void finishCallback(req, res);
    },
  };
}
