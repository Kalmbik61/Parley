import { describe, expect, it } from 'vitest';
import { CADDY_IMAGE, COMPOSE_CADDY, nginxSiteFile, BLOCK_BEGIN, BLOCK_BEGIN_NL, caddyBlockAppend, caddySiteFile, COMPOSE_NETWORK, managedFiles, proxySnippet, removeCaddyBlock, renderEnv } from './templates.js';

const IMAGE = 'ghcr.io/kalmbik61/parley-relay@sha256:' + 'a'.repeat(64);
const BASE = { domain: 'r.example.com', image: IMAGE, httpPort: 80, httpsPort: 443, proxyPort: 8787 } as const;

describe('renderEnv and managed files (spec 6.1)', () => {
  it('the old layouts keep their old .env', () => {
    expect(renderEnv({ ...BASE, mode: 'caddy' })).not.toMatch(/RELAY_WEB|RELAY_NETWORK|RELAY_ACME/);
  });
  it('caddy-site writes where the site went and the network', () => {
    const env = renderEnv({ ...BASE, mode: 'caddy-site', webRuntime: 'docker', webFile: '/opt/x/parley-relay.caddy', webEdit: 'file', network: 'shop_default' });
    expect(env).toContain('RELAY_MODE=caddy-site\n');
    expect(env).toContain('RELAY_WEB_RUNTIME=docker\nRELAY_WEB_FILE=/opt/x/parley-relay.caddy\nRELAY_WEB_EDIT=file\nRELAY_NETWORK=shop_default\n');
  });
  it('a relay in a network uses the network compose (service parley-relay, no aliases, no published ports); otherwise the loopback one', () => {
    const net = managedFiles({ ...BASE, mode: 'caddy-site', network: 'n' });
    expect(net.map((f) => f.name)).toEqual(['compose.yml', '.env']);
    expect(net[0]?.content).toBe(COMPOSE_NETWORK);
    expect(COMPOSE_NETWORK).toMatch(/^ {2}parley-relay:$/m);
    expect(COMPOSE_NETWORK).not.toMatch(/aliases|ports:|container_name/);
    expect(COMPOSE_NETWORK).toContain('name: ${RELAY_NETWORK:?set RELAY_NETWORK}');
    expect(managedFiles({ ...BASE, mode: 'caddy-site' })[0]?.content).toContain('127.0.0.1:${RELAY_PROXY_PORT');
  });
});

describe('texts of the edits (spec 5.1)', () => {
  it('the site file and the block', () => {
    expect(caddySiteFile('r.example.com', 'parley-relay:8787')).toBe(
      '# parley-relay: added by the Parley relay setup wizard. Remove it with the wizard (Remove relay).\nr.example.com {\n\treverse_proxy parley-relay:8787\n}\n',
    );
    expect(caddyBlockAppend('a {\n}\n', 'r.example.com', '127.0.0.1:8787')).toBe(`\n${BLOCK_BEGIN}\nr.example.com {\n\treverse_proxy 127.0.0.1:8787\n}\n# END parley-relay\n`);
    expect(caddyBlockAppend('a {\n}', 'r.example.com', 'x:1').startsWith(`\n\n${BLOCK_BEGIN_NL}\n`)).toBe(true);
  });
  it('removing a block that is not there, or is broken, gives null', () => {
    expect(removeCaddyBlock('a {\n}\n')).toBeNull();
    expect(removeCaddyBlock('# END parley-relay\n# BEGIN parley-relay x\n')).toBeNull();
  });
  it('the snippet can point at a name in a Docker network', () => {
    expect(proxySnippet('nginx', 8787, 'parley-relay:8787').snippet).toContain('proxy_pass http://parley-relay:8787;');
    expect(proxySnippet('nginx', 8787).snippet).toContain('proxy_pass http://127.0.0.1:8787;');
    expect(proxySnippet('apache', 8787, 'parley-relay:8787').snippet).toContain('ws://parley-relay:8787/v1/$1');
  });
  it.each(['nginx', 'other'] as const)('%s keeps the original phone-only snippet', (server) => {
    const snippet = `location /v1/ {
    proxy_pass http://127.0.0.1:8787;
    proxy_http_version 1.1;
    proxy_set_header Upgrade $http_upgrade;
    proxy_set_header Connection "upgrade";
    proxy_set_header Host $host;
    proxy_set_header X-Forwarded-For $remote_addr;
    proxy_read_timeout 120s;
    proxy_send_timeout 120s;
}`;
    expect(proxySnippet(server, 8787).snippet).toBe(snippet);
    expect(proxySnippet(server, 8787, undefined, false)).toEqual(proxySnippet(server, 8787));
  });
  it('Apache keeps the original phone-only snippet', () => {
    const snippet = `# a2enmod proxy proxy_http proxy_wstunnel rewrite headers
RewriteEngine On
RewriteCond %{HTTP:Upgrade} =websocket [NC]
RewriteRule ^/v1/(.*)$ ws://127.0.0.1:8787/v1/$1 [P,L]
ProxyPass /v1/ http://127.0.0.1:8787/v1/
ProxyPassReverse /v1/ http://127.0.0.1:8787/v1/
ProxyTimeout 120
RequestHeader set X-Forwarded-For "%{REMOTE_ADDR}s"`;
    expect(proxySnippet('apache', 8787).snippet).toBe(snippet);
    expect(proxySnippet('apache', 8787, undefined, false)).toEqual(proxySnippet('apache', 8787));
  });
  it.each(['nginx', 'apache', 'other'] as const)('%s hosted snippet preserves logging and forwards the root', (server) => {
    const { snippet, certificateHint } = proxySnippet(server, 8787, undefined, true);
    expect(snippet).not.toMatch(/\/dev\/null|^\s*(?:error_log|ErrorLog|access_log|CustomLog)\b/m);
    expect(snippet).toContain(server === 'apache' ? 'ProxyPass / http://127.0.0.1:8787/' : 'location / {');
    expect(certificateHint).toBe(proxySnippet(server, 8787).certificateHint);
  });
});

describe('nginx block (spec 4.1)', () => {
  it('Docker: resolver and a variable; host: loopback port; both one server on port 80 for one name, no TLS', () => {
    const docker = nginxSiteFile('r.example.com', 'docker', null);
    expect(docker).toBe(`# parley-relay: added by the Parley relay setup wizard. Remove it with the wizard (Remove relay).
# Port 80 of r.example.com goes to the relay's own Caddy, which gets the certificate and serves https://r.example.com:8443.
server {
    listen 80;
    server_name r.example.com;
    resolver 127.0.0.11 valid=30s;
    set $parley_relay_acme http://parley-relay-acme:80;
    location / {
        proxy_pass $parley_relay_acme;
        proxy_set_header Host $host;
    }
}
`);
    const host = nginxSiteFile('r.example.com', 'host', 18080);
    expect(host).toContain('proxy_pass http://127.0.0.1:18080;');
    for (const text of [docker, host]) expect(text).not.toMatch(/ssl|listen 443/);
    expect(host).not.toContain('resolver');
  });
  it('the Caddy image of nginx-acme is the one of the own-Caddy layout', () => {
    expect(COMPOSE_CADDY).toContain(`image: ${CADDY_IMAGE}`);
  });
});
