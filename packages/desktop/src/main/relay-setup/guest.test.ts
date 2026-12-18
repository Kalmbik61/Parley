import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { buildPlan, decideLayout, type Plan, type PlanContext } from './plan.js';
import { INSTALL_DIR, parseEnv, parseOsRelease, type ProbeResult } from './probe.js';
import { managedFiles, proxySnippet } from './templates.js';

const NAME = 'relay.example.com';
const IMAGE = 'parley-relay:synthetic';
const ENV = { RELAY_MODE: 'caddy', RELAY_DOMAIN: NAME, RELAY_IMAGE: IMAGE };
function probe(over: Partial<ProbeResult> = {}): ProbeResult {
  return {
    os: parseOsRelease('ID=ubuntu\nVERSION_ID=24.04\n'), arch: 'amd64', root: true, sudoPasswordless: true,
    docker: true, compose: true, listeners: [], containers: [], ufwActive: false, web: null, activeCommand: null,
    previousTail: null, installEdit: null, proxyHealthy: null, install: null, previous: null, ...over,
  };
}
function plan(p = probe(), choice: Partial<PlanContext> = {}): Plan {
  return buildPlan({ intent: 'install', probe: p, decision: decideLayout(p), name: NAME, image: IMAGE, ...choice });
}
function file(p: Plan, name: string): string {
  const command = p.steps.find((s) => s.id === 'files')?.commands.find((c) => c.show.startsWith(`write ${INSTALL_DIR}/${name} `));
  expect(command).toBeDefined();
  return Buffer.from(/printf %s '([^']+)'/.exec(command!.run)![1]!, 'base64').toString();
}

describe('guest setup plans', () => {
  it('fresh and old phone-only installs default to off', () => {
    for (const p of [probe(), probe({ install: ENV })]) {
      const built = plan(p);
      expect(parseEnv(file(built, '.env'))).toMatchObject({ RELAY_GUEST_MODE: 'off' });
      expect(file(built, '.env')).not.toContain('RELAY_GUEST_ORIGINS');
      expect(built.notes.join(' ')).toMatch(/Guest.*off/);
    }
  });
  it('updates an off install with an empty origins variable', () => {
    const built = plan(probe({ install: parseEnv(`RELAY_MODE=caddy\nRELAY_DOMAIN=${NAME}\nRELAY_GUEST_MODE=off\nRELAY_GUEST_ORIGINS=\n`) }));
    expect(built.blocked).toBeNull();
    expect(parseEnv(file(built, '.env')).RELAY_GUEST_MODE).toBe('off');
  });
  it('derives hosted origin from the final public address including 8443', () => {
    const p = probe({ listeners: [{ port: 443, processes: ['synthetic-proxy'] }] });
    const built = plan(p, { guestMode: 'hosted' });
    expect(built.address).toBe(`${NAME}:8443`);
    expect(parseEnv(file(built, '.env'))).toMatchObject({ RELAY_GUEST_MODE: 'hosted', RELAY_GUEST_ORIGINS: `https://${NAME}:8443` });
    expect(built.notes.join(' ')).toContain(`https://${NAME}:8443`);
  });
  it('writes external origin and preserves it on an unspecified update', () => {
    const guestOrigin = 'https://guest.example.com:9443';
    const first = plan(probe(), { guestMode: 'external', guestOrigin });
    expect(parseEnv(file(first, '.env'))).toMatchObject({ RELAY_GUEST_MODE: 'external', RELAY_GUEST_ORIGINS: guestOrigin });
    const updated = plan(probe({ install: parseEnv(file(first, '.env')) }));
    expect(parseEnv(file(updated, '.env'))).toMatchObject({ RELAY_GUEST_MODE: 'external', RELAY_GUEST_ORIGINS: guestOrigin });
  });
  it('explicit off removes enabled origins', () => {
    const built = plan(probe({ install: { ...ENV, RELAY_GUEST_MODE: 'external', RELAY_GUEST_ORIGINS: 'https://guest.example.com' } }), { guestMode: 'off' });
    expect(parseEnv(file(built, '.env')).RELAY_GUEST_MODE).toBe('off');
    expect(file(built, '.env')).not.toContain('RELAY_GUEST_ORIGINS');
  });
  it('preserves additional hosted origins read by the previous installation parser', () => {
    const installed = parseEnv(`RELAY_MODE=caddy\nRELAY_DOMAIN=${NAME}\nRELAY_GUEST_MODE=hosted\nRELAY_GUEST_ORIGINS=https://${NAME},https://guest.example.com:9443\n`);
    const built = plan(probe({ install: installed, listeners: [{ port: 443, processes: ['synthetic-proxy'] }] }));
    expect(parseEnv(file(built, '.env')).RELAY_GUEST_ORIGINS).toBe(`https://${NAME}:8443,https://guest.example.com:9443`);
  });
  it.each([
    'RELAY_GUEST_MODE=unknown-sensitive-value\n',
    'RELAY_GUEST_MODE=hosted\n',
    'RELAY_GUEST_MODE=hosted\nRELAY_GUEST_ORIGINS=https://relay.example.com,https://guest.example.com/unsafe\n',
    'RELAY_GUEST_MODE=external\nRELAY_GUEST_ORIGINS=https://guest.example.com,https://$(id).example.com\n',
  ])('blocks an unknown old guest setting without losing or exposing it', (guestEnv) => {
    const p = probe({ install: parseEnv(`RELAY_MODE=caddy\nRELAY_DOMAIN=${NAME}\n${guestEnv}`) });
    const built = plan(p);
    expect(built.blocked).toMatch(/guest configuration/i);
    expect(built.steps).toEqual([]);
    expect(JSON.stringify(built)).not.toMatch(/unknown-sensitive-value|unsafe|\$\(id\)/);
    expect(plan(p, { guestMode: 'off' }).blocked).toBeNull();
  });
  it('a hosted manual proxy forwards the page and assets as well as v1', () => {
    const p = probe({ listeners: [{ port: 80, processes: ['nginx'] }] });
    const built = plan(p, { guestMode: 'hosted' });
    expect(built.mode).toBe('proxy');
    expect(built.proxy?.snippet).toContain('location / {');
    expect(parseEnv(file(built, '.env')).RELAY_GUEST_ORIGINS).toBe(`https://${NAME}`);
    expect(built.notes.join(' ')).toMatch(/access log/i);
  });
  it('guest changes preserve an existing working proxy layout', () => {
    const p = probe({ install: { ...ENV, RELAY_MODE: 'proxy' }, proxyHealthy: true });
    const built = plan(p, { guestMode: 'hosted' });
    expect(built.mode).toBe('proxy');
    expect(built.notes.join(' ')).not.toMatch(/pair your phone again/);
  });
  it('snapshots guest env verbatim and rolls it back with the previous compose', () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), 'guest-setup-'));
    try {
      const oldEnv = `# synthetic previous installation\nRELAY_MODE=caddy\nRELAY_DOMAIN=${NAME}\nRELAY_IMAGE=parley-relay:old\n`;
      writeFileSync(path.join(dir, '.env'), oldEnv);
      writeFileSync(path.join(dir, 'compose.yml'), '# synthetic old compose\n');
      writeFileSync(path.join(dir, 'Caddyfile'), '# synthetic old Caddy\n');
      const apply = (p: Plan, id: string) => {
        for (const c of p.steps.find((s) => s.id === id)!.commands) execFileSync('sh', ['-c', c.run.replaceAll(INSTALL_DIR, dir)]);
      };
      const hosted = plan(probe({ install: parseEnv(oldEnv) }), { guestMode: 'hosted' });
      apply(hosted, 'files');
      expect(readFileSync(path.join(dir, 'previous/.env'), 'utf8')).toBe(oldEnv);
      const hostedEnv = readFileSync(path.join(dir, '.env'), 'utf8');
      const hostedCompose = readFileSync(path.join(dir, 'compose.yml'), 'utf8');
      const off = plan(probe({ install: parseEnv(hostedEnv) }), { guestMode: 'off' });
      apply(off, 'files');
      expect(readFileSync(path.join(dir, 'previous/.env'), 'utf8')).toBe(hostedEnv);
      const rollback = plan(probe({ install: parseEnv(file(off, '.env')), previous: parseEnv(hostedEnv) }), { intent: 'rollback' });
      expect(rollback.blocked).toBeNull();
      apply(rollback, 'restore');
      expect(readFileSync(path.join(dir, '.env'), 'utf8')).toBe(hostedEnv);
      expect(readFileSync(path.join(dir, 'compose.yml'), 'utf8')).toBe(hostedCompose);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('guest deploy templates', () => {
  it('passes guest settings to the relay in every layout', () => {
    for (const mode of ['caddy', 'proxy', 'caddy-site', 'nginx-acme'] as const) {
      for (const network of [undefined, 'synthetic_web']) {
        const files = managedFiles({ mode, network, domain: NAME, image: IMAGE, httpPort: 80, httpsPort: 8443, proxyPort: 8787 });
        const compose = files.find((f) => f.name === 'compose.yml')!.content;
        expect(compose).toContain('RELAY_GUEST_MODE: ${RELAY_GUEST_MODE:-off}');
        expect(compose).toContain('RELAY_GUEST_ORIGINS: ${RELAY_GUEST_ORIGINS:-}');
        expect(compose).not.toMatch(/access_log|^\s+log\s*\{/m);
      }
    }
  });
  it('Apache hosted snippet forwards root while the phone-only snippet stays at v1', () => {
    expect(proxySnippet('apache', 8787, undefined, true).snippet).toContain('ProxyPass / http://127.0.0.1:8787/');
    expect(proxySnippet('apache', 8787).snippet).toContain('ProxyPass /v1/ http://127.0.0.1:8787/v1/');
  });
  it('scopes hosted proxy log guidance to a dedicated relay virtual host without changing error logs', () => {
    for (const server of ['nginx', 'apache'] as const) {
      const snippet = proxySnippet(server, 8787, undefined, true).snippet;
      expect(snippet).toMatch(/dedicated.*relay/i);
      expect(snippet).toMatch(/full URIs, query parameters and request\/response contents.*logs/);
      expect(snippet).not.toMatch(/error_log|ErrorLog|\/dev\/null/);
    }
  });
});
