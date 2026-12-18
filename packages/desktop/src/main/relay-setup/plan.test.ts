import { mkdtempSync, readFileSync, rmSync, writeFileSync, readdirSync, existsSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { buildPlan, buildUpdatePlan, decideLayout, relayAddress, sslipName } from './plan.js';
import { holderOf, parseContainers, parseEnv, parseListeners, parseOsRelease, type ContainerInfo, type Listener, type ProbeResult } from './probe.js';
import { CADDYFILE, COMPOSE_CADDY, caddyBlockAppend, caddySiteFile, nginxSiteFile, managedFiles, renderEnv, sha256, proxySnippet, type EnvValues } from './templates.js';

const IMAGE = 'ghcr.io/kalmbik61/parley-relay@sha256:' + 'a'.repeat(64);

function probe(over: Partial<ProbeResult> = {}, listeners: Listener[] = []): ProbeResult {
  return {
    os: parseOsRelease('ID=ubuntu\nVERSION_ID="24.04"\nPRETTY_NAME="Ubuntu 24.04"\n'),
    arch: 'amd64',
    root: true,
    sudoPasswordless: true,
    docker: false,
    compose: false,
    listeners,
    containers: [],
    web: null,
    activeCommand: null,
    previousTail: null,
    installEdit: null,
    proxyHealthy: null,
    ufwActive: false,
    install: null,
    previous: null,
    ...over,
  };
}
function container(name: string, project: string, ports: number[]): ContainerInfo {
  return {
    id: name,
    name,
    image: 'img',
    labels: { 'com.docker.compose.project': project },
    path: 'x',
    args: [],
    workdir: '',
    mounts: [],
    published: ports.map((hostPort) => ({ hostPort, hostIp: '0.0.0.0' })),
    networks: [],
    networkAliases: {},
    networkMode: 'default',
  };
}
const nginx: Listener[] = [{ port: 80, processes: ['nginx'] }, { port: 443, processes: ['nginx'] }];

describe('decideLayout (spec 6.7)', () => {
  it('both free → Caddy on 80/443', () => {
    expect(decideLayout(probe())).toEqual({ mode: 'caddy', httpPort: 80, httpsPort: 443 });
    expect(decideLayout(probe({}, [{ port: 22, processes: ['sshd'] }]))).toMatchObject({ mode: 'caddy', httpsPort: 443 });
  });
  it('443 busy, 80 free → Caddy on 8443', () => {
    expect(decideLayout(probe({}, [{ port: 443, processes: ['haproxy'] }]))).toEqual({ mode: 'caddy', httpPort: 80, httpsPort: 8443 });
  });
  it('443 and 8443 busy → blocked', () => {
    expect(decideLayout(probe({}, [{ port: 443, processes: [] }, { port: 8443, processes: [] }])).mode).toBe('blocked');
  });
  it('80 busy → loopback relay and a snippet for the server found', () => {
    expect(decideLayout(probe({}, nginx))).toMatchObject({ mode: 'proxy', relayPort: 8787, server: 'nginx', network: null });
    expect(decideLayout(probe({}, [{ port: 80, processes: ['apache2'] }]))).toMatchObject({ mode: 'proxy', server: 'apache' });
    expect(decideLayout(probe({}, [{ port: 80, processes: ['lighttpd'] }, { port: 8787, processes: [] }]))).toMatchObject({ mode: 'proxy', relayPort: 18787, server: 'other' });
  });
  it('docker-proxy on 80 and 443 with no container in the list → busy by an unknown container', () => {
    const own: Listener[] = [{ port: 80, processes: ['docker-proxy'] }, { port: 443, processes: ['docker-proxy'] }];
    expect(decideLayout(probe({ install: { RELAY_DOMAIN: 'x.example.com' } }, own)).mode).toBe('proxy');
    expect(holderOf(probe({}, own), 80)).toEqual({ kind: 'unknown-docker' });
  });
  it('our own container (parley-relay project) publishing 80/443 does not hold them: repeat of our install', () => {
    const own: Listener[] = [{ port: 80, processes: ['docker-proxy'] }, { port: 443, processes: ['docker-proxy'] }];
    const ours = container('parley-relay-relay-1', 'parley-relay', [80, 443]);
    expect(decideLayout(probe({ containers: [ours] }, own))).toEqual({ mode: 'caddy', httpPort: 80, httpsPort: 443 });
    expect(decideLayout(probe({ containers: [ours] }, own))).toEqual(decideLayout(probe({ install: { A: '1' }, containers: [ours] }, own)));
  });
  it('userland-proxy off: no listener in ss, a foreign container publishes 80 → 80 is busy', () => {
    const other = container('web-1', 'site', [80]);
    expect(holderOf(probe({ containers: [other] }), 80)).toEqual({ kind: 'container', container: other });
    expect(decideLayout(probe({ containers: [other] }))).toMatchObject({ mode: 'proxy', server: 'other' });
  });
});

describe('shared VPS (run 2 of 2026-11-03)', () => {
  const dir = path.join(__dirname, 'fixtures', 'shared-vps');
  const read = (name: string): string => readFileSync(path.join(dir, name), 'utf8');
  const shop = (extra: Partial<ProbeResult> = {}): ProbeResult =>
    probe({ listeners: parseListeners(read('ss-ltnp.txt')), containers: parseContainers(read('containers.jsonl')), install: parseEnv(read('env.txt')), previous: parseEnv(read('previous-env.txt')), docker: true, compose: true, ...extra });
  it('parses the fixtures', () => {
    const [caddy, relay] = parseContainers(read('containers.jsonl'));
    expect(caddy).toMatchObject({ name: 'shop-platform-prod-caddy-1', image: 'caddy:2', path: 'caddy', networks: ['shop-platform-prod_default'] });
    expect(caddy?.published.map((p) => p.hostPort).sort()).toEqual([443, 443, 80, 80].sort());
    expect(caddy?.mounts.map((m) => `${m.source} → ${m.destination}`)).toEqual([
      '/opt/shop-platform/deploy/Caddyfile → /etc/caddy/Caddyfile',
      '/opt/blog-site/caddy → /etc/caddy/sites',
    ]);
    expect(relay).toMatchObject({ name: 'parley-relay-relay-1', published: [] });
    expect(parseEnv(read('previous-env.txt')).RELAY_MODE).toBe('proxy');
  });
  it('80 and 443 are held by the shop Caddy container; the decision is not caddy', () => {
    const p = shop();
    for (const port of [80, 443]) expect(holderOf(p, port)).toMatchObject({ kind: 'container', container: { name: 'shop-platform-prod-caddy-1' } });
    expect(holderOf(p, 22)).toEqual({ kind: 'process', names: ['sshd'] });
    expect(decideLayout(p).mode).not.toBe('caddy');
    expect(decideLayout(shop({ install: null, previous: null })).mode).not.toBe('caddy');
  });
});

describe('a command of the previous run is still alive (spec 7.3)', () => {
  it('blocks every intent with the command named', () => {
    const alive = probe({ activeCommand: { id: 'files' } });
    for (const intent of ['install', 'rollback', 'remove'] as const) {
      const plan = buildPlan({ intent, probe: alive, decision: decideLayout(alive), name: 'x.example.com', image: IMAGE });
      expect(plan.blocked).toMatch(/still running on the server: files\. Wait a minute/);
      expect(plan.steps).toEqual([]);
    }
  });
});

describe('address', () => {
  it('sslip name and port', () => {
    expect(sslipName('203.0.113.7')).toBe('203-0-113-7.sslip.io');
    expect(relayAddress('r.example.com', { mode: 'caddy', httpPort: 80, httpsPort: 8443 })).toBe('r.example.com:8443');
    expect(relayAddress('r.example.com', { mode: 'caddy', httpPort: 80, httpsPort: 443 })).toBe('r.example.com');
    expect(relayAddress('r.example.com', { mode: 'proxy', relayPort: 8787, server: 'nginx', holder: 'nginx', reason: null, network: null })).toBe('r.example.com');
  });
});

describe('buildPlan: install', () => {
  const ctx = (p: ProbeResult, name = '203-0-113-7.sslip.io') => ({ intent: 'install' as const, probe: p, decision: decideLayout(p), name, image: IMAGE });

  it('is check → do for every step, with the image pinned by digest', () => {
    const plan = buildPlan(ctx(probe()));
    expect(plan.blocked).toBeNull();
    expect(plan.steps.map((s) => s.id)).toEqual(['docker', 'dir', 'files', 'image', 'start']);
    for (const step of plan.steps) {
      expect(step.check).not.toBeNull();
      expect(step.commands.length).toBeGreaterThan(0);
    }
    expect(plan.address).toBe('203-0-113-7.sslip.io');
    const text = JSON.stringify(plan.steps.map((s) => s.commands.map((c) => c.show)));
    expect(text).toContain(`docker pull ${IMAGE}`);
    expect(text).toContain('download.docker.com/linux/ubuntu');
    expect(text).not.toMatch(/curl[^"]*\|\s*(ba)?sh/);
  });

  it('the image step pulls the relay image and Caddy, can be interrupted, and checks all images', () => {
    const image = buildPlan(ctx(probe())).steps.find((s) => s.id === 'image')!;
    expect(image.interruptible).toBe(true);
    expect(image.commands).toHaveLength(2);
    expect(image.commands[0]!.run).toContain('fromImage=');
    expect(image.commands[1]!.run).toContain('fromImage=caddy&tag=sha256:');
    expect(image.check).toMatch(/^docker image inspect .* .* >\/dev\/null 2>&1$/);
    for (const c of image.commands) expect(c.run).toContain('docker image inspect');
    expect(buildPlan(ctx(probe())).steps.filter((s) => s.interruptible)).toHaveLength(1);
  });

  it('the log tail of a dead image download in the notes is a summary, not raw Engine API JSON', () => {
    const text = [
      '{"status":"Pulling from library/busybox","id":"1.36.1"}',
      '{"status":"Pulling fs layer","progressDetail":{},"id":"821d9dafb26d"}',
      '{"status":"Downloading","progressDetail":{"current":1048576,"total":1896265},"id":"821d9dafb26d"}',
    ].join('\n');
    const notes = buildPlan(ctx(probe({ previousTail: { id: 'image-1', text } }))).notes.join('\n');
    expect(notes).toContain('image-1');
    expect(notes).toContain('downloading: 1.0 of 1.9 MB · 0 of 1 layers');
    expect(notes).not.toContain('{');
    const apt = buildPlan(ctx(probe({ previousTail: { id: 'docker-2', text: 'E: dpkg was interrupted' } }))).notes.join('\n');
    expect(apt).toContain('E: dpkg was interrupted');
  });

  it('behind another web server only the relay image is pulled (no Caddy)', () => {
    const p = probe({}, [{ port: 80, processes: ['nginx'] }]);
    const image = buildPlan(ctx(p)).steps.find((s) => s.id === 'image')!;
    expect(image.commands).toHaveLength(1);
    expect(image.check).not.toContain('caddy');
  });

  it('start and the apt/compose steps are not interruptible; start does not stream the pull', () => {
    const plan = buildPlan(ctx(probe()));
    expect(plan.steps.find((s) => s.id === 'start')?.interruptible).toBeUndefined();
    expect(plan.steps.find((s) => s.id === 'start')?.commands[0]?.run).toBe('docker compose --project-directory /opt/parley-relay up -d --remove-orphans --quiet-pull');
  });

  it('writes Docker repo lines from the probe, not from free text', () => {
    const debian = probe({ os: parseOsRelease('ID=debian\nVERSION_ID="12"\n'), arch: 'arm64' });
    const plan = buildPlan(ctx(debian));
    const body = Buffer.from(/printf %s '([^']+)'/.exec(plan.steps[0]!.commands.find((c) => c.show.includes('docker.list'))!.run)![1]!, 'base64').toString();
    expect(body).toBe('deb [arch=arm64 signed-by=/etc/apt/keyrings/docker.asc] https://download.docker.com/linux/debian bookworm stable\n');
  });

  it('adds ufw rules only when ufw is active; 8443 goes into them and into the address', () => {
    expect(buildPlan(ctx(probe())).steps.some((s) => s.id === 'ufw')).toBe(false);
    const busy443 = probe({ ufwActive: true }, [{ port: 443, processes: ['haproxy'] }]);
    const plan = buildPlan(ctx(busy443, 'r.example.com'));
    const ufw = plan.steps.find((s) => s.id === 'ufw')!;
    expect(ufw.commands.map((c) => c.run).join('\n')).toMatch(/80\/tcp[\s\S]*8443\/tcp/);
    expect(plan.address).toBe('r.example.com:8443');
    expect(plan.notes.join(' ')).toMatch(/provider has a firewall/);
  });

  it('with port 80 busy it installs no Caddy, binds loopback and returns a snippet; foreign configs are not touched', () => {
    const plan = buildPlan(ctx(probe({}, nginx), 'r.example.com'));
    expect(plan.mode).toBe('proxy');
    expect(plan.proxy?.snippet).toContain('proxy_pass http://127.0.0.1:8787;');
    expect(plan.proxy?.snippet).toContain('Upgrade');
    const all = plan.steps.flatMap((s) => s.commands.map((c) => c.show)).join('\n');
    expect(all).not.toMatch(/nginx|apache|Caddyfile\b.*write/i);
    expect(all).not.toMatch(/\/etc\/(nginx|apache2|httpd|caddy)/);
    expect(all).toContain('127.0.0.1');
    expect(plan.steps.some((s) => s.id === 'ufw')).toBe(false);
    expect(plan.address).toBe('r.example.com');
  });

  it('blocks on an unsupported OS or CPU, and on Docker without Compose', () => {
    expect(buildPlan(ctx(probe({ os: parseOsRelease('ID=alpine\nVERSION_ID=3.20\n') }))).blocked).toMatch(/Unsupported system/);
    expect(buildPlan(ctx(probe({ arch: null }))).blocked).toMatch(/architecture/);
    expect(buildPlan(ctx(probe({ docker: true, compose: false }))).blocked).toMatch(/Compose/);
    expect(buildPlan(ctx(probe({}, [{ port: 80, processes: [] }, { port: 8787, processes: [] }, { port: 18787, processes: [] }, { port: 28787, processes: [] }]))).blocked).toMatch(/no local port/);
  });

  it('never puts the .env content on the screen', () => {
    const shown = buildPlan(ctx(probe())).steps.flatMap((s) => s.commands.map((c) => c.show)).join('\n');
    expect(shown).toContain('.env (');
    expect(shown).not.toContain('RELAY_IMAGE=');
  });
});

describe('buildPlan: rollback and remove', () => {
  const installed = probe({ install: { RELAY_DOMAIN: 'r.example.com' }, previous: { RELAY_DOMAIN: 'r.example.com' } });
  it('rollback needs a previous version', () => {
    expect(buildPlan({ intent: 'rollback', probe: probe({ install: {} }), decision: decideLayout(probe()), name: '', image: IMAGE }).blocked).toMatch(/previous/);
    const plan = buildPlan({ intent: 'rollback', probe: installed, decision: decideLayout(installed), name: '', image: IMAGE });
    expect(plan.blocked).toBeNull();
    expect(plan.steps.map((s) => s.id)).toEqual(['restore', 'start']);
  });
  it('remove keeps the data volumes unless the person confirmed, and says Docker stays', () => {
    const run = (removeData: boolean) =>
      buildPlan({ intent: 'remove', probe: installed, decision: decideLayout(installed), name: '', image: IMAGE, removeData }).steps.flatMap((s) => s.commands.map((c) => c.run));
    expect(run(false).join('\n')).toContain('down');
    expect(run(false).join('\n')).not.toContain('down -v');
    expect(run(true).join('\n')).toContain('down -v');
    expect(run(false).join('\n')).toContain('rm -rf /opt/parley-relay');
    expect(run(false).join('\n')).toContain('ufw-rules');
    const plan = buildPlan({ intent: 'remove', probe: installed, decision: decideLayout(installed), name: '', image: IMAGE });
    expect(plan.notes.join(' ')).toMatch(/Docker .* stay/);
  });
  it('remove without an install is blocked', () => {
    expect(buildPlan({ intent: 'remove', probe: probe(), decision: decideLayout(probe()), name: '', image: IMAGE }).blocked).toMatch(/No relay/);
  });
});

describe('templates', () => {
  const deploy = path.resolve(__dirname, '../../../../relay/deploy');
  it('stay identical to packages/relay/deploy (the files the README gives)', () => {
    expect(COMPOSE_CADDY).toBe(readFileSync(path.join(deploy, 'compose.yml'), 'utf8'));
    expect(CADDYFILE).toBe(readFileSync(path.join(deploy, 'Caddyfile'), 'utf8'));
  });
  it('the apache snippet proxies WebSocket upgrades', () => {
    expect(proxySnippet('apache', 9000).snippet).toContain('ws://127.0.0.1:9000/v1/');
  });
});


describe('in-place Relay updates (G41a)', () => {
  const values: EnvValues = { mode: 'caddy', domain: 'relay.example.com', image: IMAGE,
    httpPort: 80, httpsPort: 9443, proxyPort: 18787, guestMode: 'off' };
  const oldImage = 'parley-relay:previous';
  function installed(v: EnvValues = values, legacy = false): ProbeResult {
    const files = managedFiles(v);
    const withoutGuests = (text: string) => text.split('\n').filter((l) => !l.includes('RELAY_GUEST_') && !l.startsWith('# Guest sessions')).join('\n');
    const env = legacy ? withoutGuests(renderEnv(v)) : renderEnv(v);
    const p = probe({ docker: true, compose: true, install: parseEnv(env), installFiles: {
      env, compose: legacy ? withoutGuests(files[0]!.content) : files[0]!.content,
      caddyfile: files.find((f) => f.name === 'Caddyfile')?.content ?? null, web: null,
    } });
    if (v.webRuntime !== undefined) {
      const kind = v.mode === 'caddy-site' ? 'caddy' : 'nginx';
      const foreign = { ...container('web', 'other', [80, 443]), id: 'b'.repeat(64), networks: v.network ? [v.network] : [] };
      const docker = v.webRuntime === 'docker';
      const upstream = docker ? 'parley-relay:8787' : `127.0.0.1:${v.proxyPort}`;
      const site = kind === 'nginx' ? nginxSiteFile(v.domain, v.webRuntime, v.acmePort ?? null, v.httpsPort)
        : v.webEdit === 'block' ? 'other.example.com { respond "other" }\n' + caddyBlockAppend('other.example.com { respond "other" }\n', v.domain, upstream)
        : caddySiteFile(v.domain, upstream);
      const main = v.webEdit === 'block' ? site : 'import /etc/caddy/conf.d/*.caddy\n';
      p.containers = docker ? [foreign] : [];
      p.installFiles!.web = site;
      p.web = { holder: docker ? { kind: 'container', container: foreign } : { kind: 'process', names: [kind] }, kind, runtime: v.webRuntime,
        container: docker ? { id: foreign.id, name: 'web', network: v.network! } : null,
        config: { host: v.webEdit === 'block' ? v.webFile! : '/srv/web/Caddyfile', container: '/etc/caddy/Caddyfile' },
        caddyfile: { text: main, sha256: sha256(main) }, admin: '127.0.0.1:2019',
        include: { hostDir: '/srv/web', containerDir: '/etc/caddy/conf.d', suffix: '.caddy' },
        ours: v.webEdit === 'block' ? { kind: 'block' } : { kind: 'file', hostPath: v.webFile!, sha256: sha256(site) },
        ipv6: false, nameClash: false, reasons: [], blockers: [] };
    }
    return p;
  }
  const update = (p: ProbeResult, extra = {}) => buildUpdatePlan({ probe: p, address: 'relay.example.com:9443', image: IMAGE, ...extra });
  describe('shared Caddy with a Relay network alias (G45)', () => {
    const guestLines = '      RELAY_GUEST_MODE: ${RELAY_GUEST_MODE:-off}\n      RELAY_GUEST_ORIGINS: ${RELAY_GUEST_ORIGINS:-}\n';
    const compose = `services:
  relay:
    image: \${RELAY_IMAGE:?set RELAY_IMAGE}
    restart: unless-stopped
    environment:
      TRUST_PROXY: "1"
    volumes:
      - relay-data:/data
    expose:
      - "8787"
    networks:
      shared:
        aliases:
          - parley-relay
volumes:
  relay-data:
networks:
  shared:
    name: shared_stack_default
    external: true
`;
    function shared(text = compose): ProbeResult {
      const p = installed({ ...values, image: oldImage }, true);
      p.installFiles!.compose = text;
      p.installFiles!.caddyfile = null;
      return p;
    }
    it.each([
      ['', true, false, 'shared', 'shared_stack_default'],
      ['# Shared proxy\n\n', false, false, 'edge', 'edge_stack_default'],
      ['# Keep this comment:      TRUST_PROXY: "1"\n', true, false, 'shared', 'shared_stack_default'],
      ['\n  # Keep these comments\n\n', true, true, 'shared', 'shared_stack_default'],
      ['', false, true, 'edge', 'edge_stack_default'],
    ] as const)('applies the original compose exactly (%j, newline=%s, guests=%s, %s, %s)', (prefix, newline, guests, key, name) => {
      let original = prefix + compose.replaceAll('shared:', `${key}:`).replace('shared_stack_default', name);
      if (!newline) original = original.slice(0, -1);
      if (guests) original = original.replace('      TRUST_PROXY: "1"\n', '      TRUST_PROXY: "1"\n' + guestLines);
      const expected = guests ? original : original.replace('\n      TRUST_PROXY: "1"\n', '\n      TRUST_PROXY: "1"\n' + guestLines);
      const p = shared(original);
      const built = update(p, { guestMode: 'hosted' });
      expect(built).toMatchObject({ blocked: null, mode: 'caddy', address: 'relay.example.com:9443', guestOrigins: ['https://relay.example.com:9443'] });
      expect(built.steps.map((s) => s.id)).toEqual(['image', 'files', 'start']);
      expect(built.steps.find((s) => s.id === 'start')!.commands[0]!.run).toBe('docker compose --project-directory /opt/parley-relay up -d --no-deps --pull never relay');
      expect(built.notes.join(' ')).toMatch(/external proxy.*unchanged/i);
      expect(built.notes.join(' ')).toContain('/ and /assets/');
      const commands = built.steps.flatMap((s) => s.commands.map((c) => c.run)).join('\n');
      expect(commands).not.toMatch(/systemctl|docker restart|docker exec|remove-orphans|down/);
      const command = built.steps.find((s) => s.id === 'files')!.commands[0]!;
      const script = Buffer.from(/printf %s '([^']+)'/.exec(command.run)![1]!, 'base64').toString();
      const dir = mkdtempSync(path.join(os.tmpdir(), 'relay-alias-update-'));
      try {
        writeFileSync(path.join(dir, '.env'), p.installFiles!.env);
        writeFileSync(path.join(dir, 'compose.yml'), original);
        const apply = () => execFileSync('sh', ['-c', script.replaceAll('/opt/parley-relay', dir)], { stdio: 'pipe' });
        apply();
        expect(readFileSync(path.join(dir, 'compose.yml'), 'utf8')).toBe(expected);
        expect(readFileSync(path.join(dir, 'previous/compose.yml'), 'utf8')).toBe(original);
        expect(readFileSync(path.join(dir, 'previous/.env'), 'utf8')).toBe(p.installFiles!.env);
        expect(existsSync(path.join(dir, 'Caddyfile'))).toBe(false);
        expect(existsSync(path.join(dir, 'previous/Caddyfile'))).toBe(false);
        const env = readFileSync(path.join(dir, '.env'), 'utf8');
        expect(parseEnv(env)).toMatchObject({ RELAY_IMAGE: IMAGE, RELAY_GUEST_MODE: 'hosted', RELAY_GUEST_ORIGINS: 'https://relay.example.com:9443' });
        const again = { ...p, install: parseEnv(env), installFiles: { ...p.installFiles!, env, compose: expected } };
        expect(update(again, { guestMode: 'hosted' })).toMatchObject({ blocked: null, unchanged: true, steps: [] });
        expect(() => apply()).toThrow();
        expect(readFileSync(path.join(dir, 'previous/compose.yml'), 'utf8')).toBe(original);
      } finally { rmSync(dir, { recursive: true, force: true }); }
    });
    it.each([
      compose + '# trailing edit\n',
      compose + '\n',
      compose.replace('  relay:', '  other:'),
      compose.replace('    restart:', '    ports:\n      - "8787:8787"\n    restart:'),
      compose.replace('volumes:\n  relay-data:', 'volumes:\n  other-data:\n  relay-data:'),
      compose.replace('services:\n', 'services:\n  other:\n    image: other\n'),
      compose.replace('parley-relay\n', 'parley-relay\n          - other\n'),
      compose.replace('parley-relay', 'other'),
      compose.replace('shared:\n    name:', 'other:\n    name:'),
      compose.replaceAll('shared:', 'host:'),
      compose.replace('shared_stack_default', 'bridge'),
      compose.replace('shared_stack_default', 'none'),
      compose.replace('shared_stack_default', 'host'),
      compose.replaceAll('shared:', '${NETWORK}:'),
      compose.replace('shared_stack_default', '${NETWORK}'),
      compose.replace('shared_stack_default', 'bad/name'),
      compose.replace('external: true', 'external: false'),
      compose.replace('    expose:', '    extra_hosts:\n      - "other:127.0.0.1"\n    expose:'),
      compose.replace('      TRUST_PROXY: "1"', '      TRUST_PROXY: "1"\n      RELAY_GUEST_MODE: ${RELAY_GUEST_MODE:-off}'),
      compose.replace('      TRUST_PROXY: "1"\n', '      TRUST_PROXY: "1"\n' + guestLines.replace(':-off', ':-hosted')),
    ])('blocks other compose edits (%#)', (text) => {
      expect(update(shared(text))).toMatchObject({ steps: [], blocked: expect.any(String) });
    });
    it.each(['RELAY_MODE=proxy', 'RELAY_MODE=', 'RELAY_NETWORK=shared_stack_default', 'RELAY_WEB_RUNTIME=docker',
      'RELAY_WEB_FILE=/srv/web/Caddyfile', 'RELAY_WEB_EDIT=block', 'RELAY_ACME_PORT=18080'])('blocks conflicting flags: %s', (line) => {
      const p = shared();
      const key = line.split('=')[0]!;
      p.installFiles!.env = p.installFiles!.env.replace(new RegExp(`^${key}=.*\\n`, 'm'), '') + line + '\n';
      p.install = parseEnv(p.installFiles!.env);
      expect(update(p)).toMatchObject({ steps: [], blocked: expect.any(String) });
    });
    it('blocks the alias layout with a local Caddyfile or implicit mode', () => {
      const local = shared(); local.installFiles!.caddyfile = CADDYFILE;
      const implicit = shared(); implicit.installFiles!.env = implicit.installFiles!.env.replace('RELAY_MODE=caddy\n', '');
      implicit.install = parseEnv(implicit.installFiles!.env);
      for (const p of [local, implicit]) expect(update(p)).toMatchObject({ steps: [], blocked: expect.any(String) });
    });
  });
  it.each(['active command', 'unsupported OS', 'unknown architecture'] as const)('blocks updates after a recheck finds %s', (state) => {
    for (const image of [IMAGE, oldImage]) {
      const p = installed({ ...values, image });
      if (state === 'active command') p.activeCommand = { id: 'image-1' };
      else if (state === 'unsupported OS') p.os = parseOsRelease('ID=alpine\nVERSION_ID=3.20\n');
      else p.arch = null;
      const built = update(p);
      expect(built.blocked).toMatch(state === 'active command' ? /still running/i : /unsupported/i);
      expect(built.steps).toEqual([]);
      expect(built.unchanged).not.toBe(true);
    }
  });
  it('does nothing for an exact match, including nonstandard ports', () => {
    expect(update(installed())).toMatchObject({ blocked: null, unchanged: true, steps: [], address: 'relay.example.com:9443', guestOrigins: [] });
  });
  it('upgrades old managed Docker-network Caddy without touching its server or address', () => {
    const v: EnvValues = { ...values, image: oldImage, mode: 'caddy-site', network: 'original_web',
      webRuntime: 'docker', webFile: '/srv/web/parley-relay.caddy', webEdit: 'file' };
    const p = installed(v, true);
    const built = update(p, { guestMode: 'hosted' });
    expect(built.blocked).toBeNull();
    expect(built).toMatchObject({ address: 'relay.example.com:9443', mode: 'caddy-site', guestOrigins: ['https://relay.example.com:9443'] });
    expect(built.steps.map((s) => s.id)).toEqual(['image', 'files', 'start']);
    const commands = built.steps.flatMap((s) => s.commands.map((c) => c.run)).join('\n');
    expect(commands).not.toMatch(/systemctl|docker restart|docker exec|remove-orphans|down|apt-get/);
    expect(built.steps.find((s) => s.id === 'start')!.commands[0]!.run).toContain('up -d --no-deps --pull never parley-relay');
    expect(built.notes.join(' ')).toMatch(/brief.*disconnect/i);
    expect(built.notes.join(' ')).not.toMatch(/pair.*again/i);
  });
  it('preserves every external and additional hosted origin by default', () => {
    for (const guestMode of ['external', 'hosted'] as const) {
      const guestOrigins = ['https://relay.example.com:9443', 'https://guest.example.com:9444'];
      const built = update(installed({ ...values, image: oldImage, guestMode, guestOrigins }));
      expect(built).toMatchObject({ blocked: null, guestMode, guestOrigins });
    }
  });
  it('preserves external origins when the form resubmits the same mode without an origin', () => {
    const guestOrigins = ['https://one.example.com', 'https://two.example.com'];
    expect(update(installed({ ...values, guestMode: 'external', guestOrigins }), { guestMode: 'external' })).toMatchObject({ unchanged: true, guestOrigins });
  });
  it('refuses absent installations, mismatched addresses and manual file changes', () => {
    const changed = installed(); changed.installFiles!.compose += '# manual change\n';
    const unknownEnv = installed(); unknownEnv.installFiles!.env += 'ADMIN_SECRET=synthetic-secret\n';
    for (const p of [probe(), changed, unknownEnv]) {
      const built = update(p);
      expect(built.blocked).toBeTruthy(); expect(built.steps).toEqual([]);
      expect(JSON.stringify(built)).not.toContain('synthetic-secret');
    }
    expect(update(installed(), { address: 'different.example.com' }).steps).toEqual([]);
  });
  it.each([
    { mode: 'caddy-site', webRuntime: 'host', webFile: '/srv/web/parley-relay.caddy', webEdit: 'file' },
    { mode: 'caddy-site', webRuntime: 'host', webFile: '/srv/web/Caddyfile', webEdit: 'block' },
    { mode: 'nginx-acme', webRuntime: 'host', webFile: '/srv/web/parley-relay.conf', webEdit: 'file', acmePort: 28080 },
    { mode: 'nginx-acme', webRuntime: 'docker', webFile: '/srv/web/parley-relay.conf', webEdit: 'file', network: 'saved_web' },
  ] as const)('preserves managed $mode ($webRuntime, $webEdit) and blocks edited sites', (topology) => {
    const p = installed({ ...values, ...topology, image: oldImage }, true);
    const built = update(p, { guestMode: 'hosted' });
    expect(built).toMatchObject({ blocked: null, mode: topology.mode, address: 'relay.example.com:9443', guestOrigins: ['https://relay.example.com:9443'] });
    expect(built.steps.map((s) => s.id)).toEqual(['image', 'files', 'start']);
    expect(built.steps.flatMap((s) => s.commands.map((c) => c.show)).join(' ')).not.toMatch(/systemctl|docker restart|nginx -s|caddy reload|remove-orphans/);
    expect(update(installed({ ...values, ...topology }))).toMatchObject({ unchanged: true, steps: [] });
    p.installFiles!.web += '# manual edit\n';
    expect(update(p).blocked).toBeTruthy();
  });
  it('writes only changed files, snapshots originals and rejects drift before writing', () => {
    const p = installed({ ...values, image: oldImage }, true);
    const built = update(p, { guestMode: 'hosted' });
    const command = built.steps.find((s) => s.id === 'files')!.commands[0]!;
    const encoded = /printf %s '([^']+)'/.exec(command.run)![1]!;
    const script = Buffer.from(encoded, 'base64').toString();
    const dir = mkdtempSync(path.join(os.tmpdir(), 'relay-update-'));
    try {
      const apply = () => execFileSync('sh', ['-c', script.replaceAll('/opt/parley-relay', dir)], { stdio: 'pipe' });
      writeFileSync(path.join(dir, '.env'), p.installFiles!.env);
      writeFileSync(path.join(dir, 'compose.yml'), p.installFiles!.compose);
      writeFileSync(path.join(dir, 'Caddyfile'), p.installFiles!.caddyfile!);
      apply();
      expect(readFileSync(path.join(dir, 'previous/.env'), 'utf8')).toBe(p.installFiles!.env);
      expect(readFileSync(path.join(dir, 'previous/compose.yml'), 'utf8')).toBe(p.installFiles!.compose);
      expect(readFileSync(path.join(dir, 'Caddyfile'), 'utf8')).toBe(p.installFiles!.caddyfile);
      const env = readFileSync(path.join(dir, '.env'), 'utf8');
      expect(parseEnv(env)).toMatchObject({ RELAY_IMAGE: IMAGE, RELAY_HTTPS_PORT: '9443', RELAY_PROXY_PORT: '18787',
        RELAY_GUEST_MODE: 'hosted', RELAY_GUEST_ORIGINS: 'https://relay.example.com:9443' });
      const updated = probe({ ...p, install: parseEnv(env), installFiles: { ...p.installFiles!, env, compose: readFileSync(path.join(dir, 'compose.yml'), 'utf8') } });
      expect(update(updated, { guestMode: 'hosted' })).toMatchObject({ unchanged: true, steps: [] });
      expect(() => apply()).toThrow();
      expect(readFileSync(path.join(dir, 'previous/.env'), 'utf8')).toBe(p.installFiles!.env);
      expect(readdirSync(dir).some((f) => f.startsWith('.update.'))).toBe(false);
      const rollback = buildPlan({ intent: 'rollback', probe: { ...updated, previous: p.install }, decision: decideLayout(updated), name: values.domain, image: IMAGE });
      expect(rollback.blocked).toBeNull();
      for (const c of rollback.steps.find((s) => s.id === 'restore')!.commands) execFileSync('sh', ['-c', c.run.replaceAll('/opt/parley-relay', dir)]);
      expect(readFileSync(path.join(dir, '.env'), 'utf8')).toBe(p.installFiles!.env);
      expect(readFileSync(path.join(dir, 'compose.yml'), 'utf8')).toBe(p.installFiles!.compose);
      expect(existsSync(path.join(dir, 'previous/.env'))).toBe(true);
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });
  it('keeps saved hosted origins in their original order', () => {
    const guestOrigins = ['https://additional.example.com', 'https://relay.example.com:9443'];
    expect(update(installed({ ...values, guestMode: 'hosted', guestOrigins }))).toMatchObject({ unchanged: true, guestOrigins });
  });
  it('turns guests off only on explicit request', () => {
    const p = installed({ ...values, guestMode: 'external', guestOrigins: ['https://guest.example.com'] });
    expect(update(p, { guestMode: 'off' })).toMatchObject({ blocked: null, guestMode: 'off', guestOrigins: [] });
    expect(update(p)).toMatchObject({ unchanged: true, guestMode: 'external', guestOrigins: ['https://guest.example.com'] });
  });
  it('keeps manual loopback proxy ports and provides the hosted routing change', () => {
    const p = installed({ ...values, mode: 'proxy', image: oldImage });
    const built = update(p, { guestMode: 'hosted' });
    expect(built).toMatchObject({ blocked: null, mode: 'proxy', address: 'relay.example.com:9443' });
    expect(built.proxy?.snippet).toContain('location / {');
    expect(built.proxy?.snippet).toContain('127.0.0.1:18787');
    expect(built.steps.find((s) => s.id === 'start')!.commands[0]!.run).toContain('--pull never relay');
  });
  it.each(['RELAY_MODE=unknown', 'RELAY_HTTPS_PORT=443;id', 'RELAY_NETWORK=../../bad', 'RELAY_IMAGE=$(id)', 'RELAY_GUEST_ORIGINS=https://bad.example/path'])('rejects untrusted server values: %s', (line) => {
    const p = installed();
    const key = line.split('=')[0]!;
    p.installFiles!.env = p.installFiles!.env.replace(new RegExp('^' + key + '=.*$', 'm'), line);
    if (!p.installFiles!.env.includes(line)) p.installFiles!.env += line + '\n';
    p.install = parseEnv(p.installFiles!.env);
    expect(update(p).blocked).toBeTruthy();
  });
});
