import { Buffer } from 'node:buffer';
import { createHash } from 'node:crypto';
import http from 'node:http';
import { URL, URLSearchParams } from 'node:url';
import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { CallToolRequestSchema, ListToolsRequestSchema } from '@modelcontextprotocol/sdk/types.js';

export const OAUTH_FIXTURE_SECRETS = {
  clientSecret: 'fixture-client-secret-value',
  accessToken: 'fixture-access-token-1',
  refreshToken: 'fixture-refresh-token-1',
};

function readBody(req) {
  return new Promise((resolve, reject) => {
    let raw = '';
    req.setEncoding('utf8');
    req.on('data', (chunk) => {
      raw += chunk;
      if (raw.length > 65536) reject(new Error('fixture body is too large'));
    });
    req.on('end', () => resolve(raw));
    req.on('error', reject);
  });
}

function json(res, status, value) {
  const body = JSON.stringify(value);
  res.writeHead(status, {
    'Content-Type': 'application/json',
    'Content-Length': String(Buffer.byteLength(body)),
    'Cache-Control': 'no-store',
  });
  res.end(body);
}

function clientCredentials(req, params) {
  const authorization = req.headers.authorization;
  if (typeof authorization === 'string' && authorization.startsWith('Basic ')) {
    const decoded = Buffer.from(authorization.slice(6), 'base64').toString('utf8');
    const separator = decoded.indexOf(':');
    return { id: decoded.slice(0, separator), secret: decoded.slice(separator + 1) };
  }
  return { id: params.get('client_id'), secret: params.get('client_secret') };
}

function mcpServer(seen) {
  const server = new Server(
    { name: 'parley-fixture-oauth', version: '1.0.0' },
    { capabilities: { tools: {} } },
  );
  server.setRequestHandler(ListToolsRequestSchema, () => {
    seen.mcpMethods.push('tools/list');
    return {
      tools: [
        {
          name: 'oauth-ping',
          description: 'Проверка OAuth',
          inputSchema: { type: 'object', properties: {} },
        },
      ],
    };
  });
  server.setRequestHandler(CallToolRequestSchema, (request) => {
    seen.mcpMethods.push('tools/call');
    if (request.params.name !== 'oauth-ping') throw new Error('unknown tool');
    return { content: [{ type: 'text', text: 'oauth-pong' }] };
  });
  return server;
}

export async function startOAuthFixture() {
  const seen = {
    registrations: 0,
    authorizations: 0,
    codeGrants: 0,
    refreshGrants: 0,
    mcpMethods: [],
  };
  const clients = new Map();
  const codes = new Map();
  const accessTokens = new Set();
  const refreshTokens = new Set();
  const transports = new Set();
  let origin = '';
  let serial = 0;

  const issueTokens = () => {
    serial += 1;
    const access = `fixture-access-token-${serial}`;
    const refresh = `fixture-refresh-token-${serial}`;
    accessTokens.add(access);
    refreshTokens.add(refresh);
    return { access_token: access, refresh_token: refresh, token_type: 'Bearer', expires_in: 3600 };
  };

  const authorizedClient = (req, params) => {
    const credentials = clientCredentials(req, params);
    const client = clients.get(credentials.id);
    return client !== undefined && credentials.secret === client.client_secret;
  };

  const handle = async (req, res) => {
    const url = new URL(req.url ?? '', origin);
    if (req.method === 'GET' && url.pathname === '/.well-known/oauth-protected-resource/mcp') {
      json(res, 200, {
        resource: `${origin}/mcp`,
        authorization_servers: [origin],
        scopes_supported: ['mcp'],
      });
      return;
    }
    if (req.method === 'GET' && url.pathname === '/.well-known/oauth-authorization-server') {
      json(res, 200, {
        issuer: origin,
        authorization_endpoint: `${origin}/authorize`,
        token_endpoint: `${origin}/token`,
        registration_endpoint: `${origin}/register`,
        response_types_supported: ['code'],
        grant_types_supported: ['authorization_code', 'refresh_token'],
        code_challenge_methods_supported: ['S256'],
        token_endpoint_auth_methods_supported: ['client_secret_basic', 'client_secret_post'],
      });
      return;
    }
    if (req.method === 'POST' && url.pathname === '/register') {
      const metadata = JSON.parse(await readBody(req));
      const client = {
        ...metadata,
        client_id: 'fixture-client',
        client_secret: OAUTH_FIXTURE_SECRETS.clientSecret,
        client_id_issued_at: 1,
        client_secret_expires_at: 0,
        token_endpoint_auth_method: 'client_secret_post',
      };
      clients.set(client.client_id, client);
      seen.registrations += 1;
      json(res, 201, client);
      return;
    }
    if (req.method === 'GET' && url.pathname === '/authorize') {
      const client = clients.get(url.searchParams.get('client_id'));
      const redirectUri = url.searchParams.get('redirect_uri');
      const challenge = url.searchParams.get('code_challenge');
      if (
        client === undefined ||
        redirectUri === null ||
        !client.redirect_uris.includes(redirectUri) ||
        url.searchParams.get('response_type') !== 'code' ||
        url.searchParams.get('code_challenge_method') !== 'S256' ||
        challenge === null ||
        url.searchParams.get('resource') !== `${origin}/mcp`
      ) {
        json(res, 400, { error: 'invalid_request' });
        return;
      }
      const code = `fixture-authorization-code-${seen.authorizations + 1}`;
      codes.set(code, {
        challenge,
        clientId: client.client_id,
        redirectUri,
        resource: url.searchParams.get('resource'),
      });
      seen.authorizations += 1;
      const location = new URL(redirectUri);
      location.searchParams.set('code', code);
      const state = url.searchParams.get('state');
      if (state !== null) location.searchParams.set('state', state);
      res.writeHead(302, { Location: location.toString(), 'Cache-Control': 'no-store' });
      res.end();
      return;
    }
    if (req.method === 'POST' && url.pathname === '/token') {
      const params = new URLSearchParams(await readBody(req));
      const credentials = clientCredentials(req, params);
      if (!authorizedClient(req, params)) {
        json(res, 401, { error: 'invalid_client' });
        return;
      }
      if (params.get('grant_type') === 'authorization_code') {
        const grant = codes.get(params.get('code'));
        const verifier = params.get('code_verifier') ?? '';
        const challenge = createHash('sha256').update(verifier).digest('base64url');
        if (
          grant === undefined ||
          grant.challenge !== challenge ||
          grant.clientId !== credentials.id ||
          grant.redirectUri !== params.get('redirect_uri') ||
          grant.resource !== params.get('resource')
        ) {
          json(res, 400, { error: 'invalid_grant' });
          return;
        }
        codes.delete(params.get('code'));
        seen.codeGrants += 1;
        json(res, 200, issueTokens());
        return;
      }
      if (params.get('grant_type') === 'refresh_token') {
        const refresh = params.get('refresh_token');
        if (refresh === null || !refreshTokens.has(refresh)) {
          json(res, 400, {
            error: 'invalid_grant',
            error_description: `revoked ${refresh} ${OAUTH_FIXTURE_SECRETS.clientSecret} ${OAUTH_FIXTURE_SECRETS.accessToken}`,
          });
          return;
        }
        refreshTokens.delete(refresh);
        seen.refreshGrants += 1;
        json(res, 200, issueTokens());
        return;
      }
      json(res, 400, { error: 'unsupported_grant_type' });
      return;
    }
    if (url.pathname === '/mcp') {
      const authorization = req.headers.authorization;
      const token =
        typeof authorization === 'string' && authorization.startsWith('Bearer ')
          ? authorization.slice(7)
          : null;
      if (token === null || !accessTokens.has(token)) {
        res.writeHead(401, {
          'WWW-Authenticate': `Bearer realm="fixture", resource_metadata="${origin}/.well-known/oauth-protected-resource/mcp", scope="mcp"`,
          'Content-Type': 'application/json',
        });
        res.end(JSON.stringify({ error: 'invalid_token' }));
        return;
      }
      if (req.method !== 'POST') {
        res.writeHead(405).end();
        return;
      }
      const body = JSON.parse(await readBody(req));
      seen.mcpMethods.push(body.method);
      const server = mcpServer(seen);
      const transport = new StreamableHTTPServerTransport({
        sessionIdGenerator: undefined,
        enableJsonResponse: true,
      });
      transports.add(transport);
      res.on('close', () => {
        transports.delete(transport);
        void transport.close();
        void server.close();
      });
      await server.connect(transport);
      await transport.handleRequest(req, res, body);
      return;
    }
    json(res, 404, { error: 'not_found' });
  };

  const httpServer = http.createServer((req, res) => {
    handle(req, res).catch(() => {
      if (!res.headersSent) json(res, 500, { error: 'fixture_failure' });
    });
  });
  await new Promise((resolve) => httpServer.listen(0, '127.0.0.1', resolve));
  origin = `http://127.0.0.1:${httpServer.address().port}`;

  return {
    url: `${origin}/mcp`,
    seen,
    registerManualClient(redirectUris) {
      clients.set('fixture-client', {
        client_id: 'fixture-client',
        client_secret: OAUTH_FIXTURE_SECRETS.clientSecret,
        redirect_uris: redirectUris,
      });
    },
    expireAccessTokens() {
      accessTokens.clear();
    },
    revokeRefreshTokens() {
      refreshTokens.clear();
    },
    async close() {
      for (const transport of transports) await transport.close().catch(() => {});
      httpServer.closeAllConnections();
      await new Promise((resolve) => httpServer.close(resolve));
    },
  };
}
