import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdtemp, readdir, readFile, rm, stat, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it, onTestFinished, vi } from 'vitest';
import type { RelaySetupEvent, RelaySetupPhase, RelaySetupRequest } from '../../shared/relay-setup-types.js';
import { ControlCallError } from '../remote-control.js';
import { createKnownHosts, type HostKeyInfo } from './known-hosts.js';
import { createRunLog } from './log.js';
import { createRelaySetup, type RelaySetupDeps } from './service.js';
import { ConnectionLostError } from './shell.js';
import { createRelayProfiles } from './profiles.js';
import { loadPreviewImages, type PreviewImages } from './preview.js';
import { managedFiles, renderEnv, type EnvValues } from './templates.js';
import type { ConnectFn, ConnectOutcome, ConnectRequest, SshConnection } from './ssh.js';

const KEY: HostKeyInfo = { type: 'ssh-ed25519', fingerprint: 'SHA256:' + 'k'.repeat(43) };
const UBUNTU = 'ID=ubuntu\nVERSION_ID="24.04"\nPRETTY_NAME="Ubuntu 24.04"\n';
const ALPINE = 'ID=alpine\nVERSION_ID=3.20.3\nPRETTY_NAME="Alpine Linux v3.20"\n';
const SECRETS = { password: 'hunter2-SSH-pw', passphrase: 'pass-phrase-XYZ', sudoPassword: 'sudo-pw-123456' };

/** Unwraps `[sudo …] sh -c '<command>'` as `ssh.ts` builds it. */
function unwrap(line: string): { command: string; sudo: boolean } {
  const match = /^(sudo -n |sudo -S -p '' )?sh -c '(?:exec <\/dev\/null; )?(.*)'$/s.exec(line);
  if (!match) throw new Error(`unexpected command line: ${line}`);
  return { sudo: match[1] !== undefined, command: match[2]!.replace(/'\\''/g, "'") };
}

interface FakeServer {
  osRelease: string;
  arch?: string;
  uid: string;
  sudoNoPasswd: boolean;
  /** Everything is in place already (second run). */
  installed: boolean;
  env?: string;
  composeFile?: string;
  caddyfile?: string;
  previousEnv?: string;
  listen: string;
  echoSecretOnFailure?: string;
  failCommand?: RegExp;
  /** The first command matching `match` waits for `release` (a cancel arrives meanwhile). */
  gate?: { match: RegExp; release: Promise<void>; started: () => void };
  /** Extra output lines of the first command matching `match` (progress, floods of lines). */
  output?: { match: RegExp; lines: string[] };
  /** The command with this text throws as if the connection dropped. */
  dropOn?: RegExp;
  /** The second channel ran the `kill` command: the gated command ends with 143 once released. */
  killed?: boolean;
  lines: string[];
  stdins: string[];
  stdinFiles: string[];
}

const READS = /^(cat \/etc\/os-release|uname -m|id -u|sudo -n true|ss -ltnp|ufw status|docker --version|docker compose version|docker ps -aq \| xargs -r docker inspect --format '[^']*'|cat \/var\/lib\/parley-relay-setup\/active|curl -sk --max-time 5 --resolve '[^']*' -o \/dev\/null -w '%\{http_code\}' '[^']*'|tail -n 20 \/var\/lib\/parley-relay-setup\/[a-z][a-z0-9-]*\.log|\[ ! -d \/var\/lib\/parley-relay-setup \] \|\| ! command -v flock >\/dev\/null 2>&1 \|\| flock -n \/var\/lib\/parley-relay-setup\/lock true|systemctl (is-active|show) .*|nginx -T|docker exec '[0-9a-f]{64}' (caddy version|nginx -v|nginx -T)|base64 -w0 '[^']*'|cat \/opt\/parley-relay\/(previous\/)?\.env|cat \/opt\/parley-relay\/(compose\.yml|Caddyfile))$/;

function connection(server: FakeServer): SshConnection {
  return {
    async exec(line, options) {
      server.lines.push(line);
      if (options.stdin !== undefined) server.stdins.push(options.stdin);
      if (options.stdinFile !== undefined) server.stdinFiles.push(options.stdinFile);
      const { command, sudo } = unwrap(line);
      const reply = (code: number, stdout = ''): { code: number; stdout: string; stderr: string } => ({ code, stdout, stderr: '' });
      if (sudo && line.startsWith("sudo -S") && options.stdin !== `${SECRETS.sudoPassword}\n`) return reply(1);
      if (server.output?.match.test(command)) for (const line of server.output.lines) options.onLine?.(line);
      if (server.gate?.match.test(command)) {
        const { release, started } = server.gate;
        server.gate = undefined;
        started();
        await release;
      }
      if (server.dropOn?.test(command)) throw new ConnectionLostError();
      if (command.includes('kill -s TERM -- -"$pid"')) {
        server.killed = true;
        return reply(0);
      }
      if (command === 'cat /etc/os-release') return reply(0, server.osRelease);
      if (command === 'uname -m') return reply(0, `${server.arch ?? 'x86_64'}\n`);
      if (command === 'id -u') return reply(0, server.uid);
      if (command === 'sudo -n true') return reply(server.sudoNoPasswd ? 0 : 1);
      if (command === 'ss -ltnp') return reply(0, server.listen);
      if (command === 'true') return reply(0);
      if (command === 'ufw status') return reply(1);
      if (command === 'docker --version' || command === 'docker compose version') return reply(server.installed ? 0 : 127);
      if (command.startsWith('cat /opt/parley-relay/previous/.env')) return server.previousEnv !== undefined ? reply(0, server.previousEnv) : reply(1);
      if (command.startsWith('cat /opt/parley-relay/.env')) {
        if (server.env !== undefined) return reply(0, server.env);
        return server.installed ? reply(0, 'RELAY_DOMAIN=203-0-113-7.sslip.io\nRELAY_MODE=caddy\n') : reply(1);
      }
      if (command === 'cat /opt/parley-relay/compose.yml') return server.composeFile === undefined ? reply(1) : reply(0, server.composeFile);
      if (command === 'cat /opt/parley-relay/Caddyfile') return server.caddyfile === undefined ? reply(1) : reply(0, server.caddyfile);
      if (command.startsWith('actual=$(docker image inspect')) return reply(1);
      // Checks of the plan: pass when everything is installed.
      if (/^(docker --version && |test -d |cd \/opt\/parley-relay && printf|docker image inspect |docker compose --project-directory \/opt\/parley-relay ps )/.test(command)) {
        return reply(server.installed ? 0 : 1);
      }
      if (server.killed === true) return reply(143);
      if (server.failCommand?.test(command)) {
        options.onLine?.(`error: authentication with ${server.echoSecretOnFailure ?? ''} failed`);
        return reply(100);
      }
      options.onLine?.(`ok: ${command.slice(0, 40)}`);
      return reply(0);
    },
    close() {
      server.lines.push('<closed>');
    },
  };
}

type Harness = Awaited<ReturnType<typeof setup>>;

/** `run` answers at once; the outcome comes as the next `phase` event (spec 8.1). */
async function runToEnd(h: Harness, removeData = false): Promise<RelaySetupPhase> {
  const from = h.events.length;
  expect(await h.service.call('run', { removeData })).toEqual({ phase: 'running' });
  let phase: RelaySetupPhase | undefined;
  await vi.waitFor(() => {
    const event = h.events.slice(from).find((e) => e.event === 'phase');
    expect(event).toBeDefined();
    phase = event?.event === 'phase' ? event.phase : undefined;
  });
  return phase as RelaySetupPhase;
}

const mutations = (server: FakeServer): string[] => server.lines.map((l) => unwrap(l.startsWith('<') ? "sh -c 'exec </dev/null; <closed>'" : l).command).filter((c) => !READS.test(c) && c !== 'true' && c !== '<closed>' && !/^(docker --version && |test -d |cd \/opt\/parley-relay && printf|docker image inspect |docker compose --project-directory \/opt\/parley-relay ps )/.test(c));

async function setup(over: Partial<FakeServer> = {}, deps: Partial<RelaySetupDeps> = {}, connectOutcome?: (req: ConnectRequest, calls: number) => ConnectOutcome | undefined) {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'relay-setup-'));
  const server: FakeServer = { osRelease: UBUNTU, uid: '0\n', sudoNoPasswd: true, installed: false, listen: 'LISTEN 0 128 0.0.0.0:22 0.0.0.0:* users:(("sshd",pid=1,fd=3))\n', lines: [], stdins: [], stdinFiles: [], ...over };
  const events: RelaySetupEvent[] = [];
  const requests: ConnectRequest[] = [];
  const knownHosts = createKnownHosts(path.join(dir, 'known_hosts'));
  const configure = vi.fn(async () => undefined);
  const connect: ConnectFn = async (request, hosts) => {
    requests.push(request);
    const forced = connectOutcome?.(request, requests.length);
    if (forced !== undefined) return forced;
    const verdict = await hosts.verdict(request.host, request.port, KEY);
    if (verdict.kind === 'changed') return { kind: 'hostkey-changed', key: KEY, known: verdict.known };
    if (verdict.kind === 'unknown' && request.trusted !== KEY.fingerprint) return { kind: 'hostkey-unknown', key: KEY };
    return { kind: 'ok', connection: connection(server) };
  };
  const logFile = path.join(dir, 'relay-setup.log');
  const service = createRelaySetup({
    knownHosts,
    connect,
    log: createRunLog(logFile, () => []),
    image: { ref: 'parley-relay:stand', published: true },
    health: async () => ({ status: 200 }),
    healthAttempts: 2,
    healthDelayMs: 0,
    sleep: async () => undefined,
    resolver: { resolve4: async () => ['203.0.113.7'], resolve6: async () => [] },
    configureBridge: configure,
    emit: (event) => events.push(event),
    listKeys: async () => ['id_ed25519'],
    agentAvailable: () => true,
    idleMs: 60_000,
    ...deps,
  });
  return { service, server, events, requests, dir, logFile, knownHosts, configure };
}

const request = (over: Partial<RelaySetupRequest> = {}): RelaySetupRequest => ({
  host: '203.0.113.7',
  port: 22,
  user: 'root',
  auth: { kind: 'agent' },
  secrets: {},
  intent: 'install',
  ...over,
});

const planOf = (phase: RelaySetupPhase) => {
  if (phase.phase !== 'plan') throw new Error(`expected a plan, got ${phase.phase}`);
  return phase.plan;
};

async function trusted(h: Awaited<ReturnType<typeof setup>>, req: RelaySetupRequest = request()): Promise<RelaySetupPhase> {
  const first = await h.service.call('begin', req);
  expect(first.phase).toBe('hostkey');
  return h.service.call('trust', {});
}

describe('input is refused before any connection (acceptance 7)', () => {
  it.each([
    ['host', { host: '1.2.3.4; rm -rf /' }],
    ['host', { host: '$(reboot)' }],
    ['host', { host: 'a.com\nb' }],
    ['domain', { domain: 'my domain.com' }],
    ['user', { user: 'root; id' }],
    ['port', { port: '22; id' }],
    ['guestMode', { guestMode: 'unknown' }],
    ['guestOrigin', { guestMode: 'external', guestOrigin: 'https://guest.example.com/secret' }],
  ])('bad %s', async (_field, over) => {
    const h = await setup();
    await expect(h.service.call('begin', request(over as Partial<RelaySetupRequest>))).rejects.toMatchObject({ code: 'bad_input' });
    expect(h.requests).toHaveLength(0);
    expect(h.server.lines).toHaveLength(0);
  });
});

describe('guest installation health and rollback', () => {
  const headers = (mode: string, protocol = '1') => new Headers({ 'X-Parley-Guest-Mode': mode, 'X-Parley-Guest-Protocol': protocol, 'X-Parley-Guest-Client': '1' });
  it('checks the selected version after installation, keeps phone setup and rechecks a warning', async () => {
    let compatible = false;
    const h = await setup({}, { health: async () => ({ status: 200, headers: headers('hosted', compatible ? '1' : '2') }) });
    const plan = planOf(await trusted(h, request({ guestMode: 'hosted' })));
    expect(plan.notes.join(' ')).toContain('https://203-0-113-7.sslip.io');
    expect(await runToEnd(h)).toMatchObject({ phase: 'done', configured: true, warning: expect.any(String) });
    expect(h.configure).toHaveBeenCalledWith('203-0-113-7.sslip.io');
    compatible = true;
    expect(await h.service.call('check', {})).toEqual({ phase: 'done', configured: true, address: '203-0-113-7.sslip.io' });
    h.service.dispose();
  });
  it('retains hosted expectations while proxy-pending and on repeated checks', async () => {
    let compatible = false;
    const h = await setup({ listen: 'LISTEN 0 128 0.0.0.0:80 0.0.0.0:* users:(("apache2",pid=2,fd=3))\n' }, {
      health: async (url) => ({ status: 200, ...(url.endsWith('/v1/health') || compatible ? { headers: headers('hosted') } : {}) }),
    });
    await trusted(h, request({ guestMode: 'hosted' }));
    expect(await runToEnd(h)).toMatchObject({ phase: 'proxy-pending', snippet: expect.stringContaining('ProxyPass / http://') });
    expect(h.configure).not.toHaveBeenCalled();
    expect(await h.service.call('check', {})).toMatchObject({ phase: 'done', warning: expect.any(String) });
    compatible = true;
    expect(await h.service.call('check', {})).not.toHaveProperty('warning');
    h.service.dispose();
  });
  it.each(['off', 'hosted', 'unknown'] as const)('checks restored %s settings rather than the setting being rolled back', async (mode) => {
    const common = 'RELAY_MODE=caddy\nRELAY_DOMAIN=relay.example.com\nRELAY_IMAGE=parley-relay:synthetic\n';
    const h = await setup({ installed: true, env: common + 'RELAY_GUEST_MODE=external\nRELAY_GUEST_ORIGINS=https://guest.example.com\n',
      previousEnv: common + (mode === 'off' ? '' : `RELAY_GUEST_MODE=${mode}\nRELAY_GUEST_ORIGINS=https://relay.example.com\n`),
    });
    await trusted(h, request({ intent: 'rollback' }));
    const done = await runToEnd(h);
    expect(done).toMatchObject({ phase: 'done', configured: true });
    if (mode !== 'off') expect(done).toHaveProperty('warning');
    else expect(done).not.toHaveProperty('warning');
    expect(h.configure).toHaveBeenCalledWith('relay.example.com');
    h.service.dispose();
  });
  it('warns if a requested off still serves hosted, without failing phone setup', async () => {
    const h = await setup({}, { health: async () => ({ status: 200, headers: headers('hosted') }) });
    await trusted(h, request({ guestMode: 'off' }));
    expect(await runToEnd(h)).toMatchObject({ phase: 'done', configured: true, warning: expect.any(String) });
    h.service.dispose();
  });
});

describe('host key (acceptance 6)', () => {
  it('asks first, runs nothing until confirmed, and remembers the key', async () => {
    const h = await setup();
    const first = await h.service.call('begin', request());
    expect(first).toMatchObject({ phase: 'hostkey', fingerprint: KEY.fingerprint, keyType: 'ssh-ed25519' });
    expect(h.server.lines).toHaveLength(0);
    const second = await h.service.call('trust', {});
    expect(second.phase).toBe('plan');
    expect(h.requests.map((r) => r.trusted)).toEqual([null, KEY.fingerprint]);
    expect(await readFile(path.join(h.dir, 'known_hosts'), 'utf8')).toContain(KEY.fingerprint);
  });

  it('a changed key stops the run without a single command and without a way on', async () => {
    const h = await setup();
    await h.knownHosts.trust('203.0.113.7', 22, { ...KEY, fingerprint: 'SHA256:' + 'o'.repeat(43) });
    const phase = await h.service.call('begin', request({ auth: { kind: 'password' }, secrets: { password: SECRETS.password } }));
    expect(phase).toMatchObject({ phase: 'hostkey-changed', presented: KEY.fingerprint });
    expect(h.server.lines).toHaveLength(0);
    await expect(h.service.call('trust', {})).rejects.toBeInstanceOf(ControlCallError);
    await expect(h.service.call('run', { removeData: false })).rejects.toBeInstanceOf(ControlCallError);
  });
});

describe('unsupported system (acceptance 9)', () => {
  it('stops after the probe; only reads were sent', async () => {
    const h = await setup({ osRelease: ALPINE });
    const phase = await trusted(h);
    expect(phase).toMatchObject({ phase: 'unsupported', os: 'Alpine Linux v3.20' });
    expect(mutations(h.server)).toEqual([]);
    expect(h.server.lines.at(-1)).toBe('<closed>');
    await expect(h.service.call('run', { removeData: false })).rejects.toBeInstanceOf(ControlCallError);
  });
});

describe('install, re-run, health and the bridge', () => {
  it('first run shows the whole plan, runs it only on «Run», then health → configure', async () => {
    const h = await setup();
    const shown = planOf(await trusted(h));
    expect(shown.blocked).toBeNull();
    expect(shown.address).toBe('203-0-113-7.sslip.io');
    expect(mutations(h.server)).toEqual([]);

    const done = await runToEnd(h);
    expect(done).toEqual({ phase: 'done', address: '203-0-113-7.sslip.io', configured: true });
    expect(h.configure).toHaveBeenCalledWith('203-0-113-7.sslip.io');
    expect(mutations(h.server).join('\n')).toContain('images/create?fromImage=parley-relay&tag=stand');
    expect(mutations(h.server).join('\n')).toContain('setsid flock -n');
    expect(h.events.filter((e) => e.event === 'step' && e.status === 'done').length).toBeGreaterThan(3);
    expect(h.server.lines.at(-1)).toBe('<closed>');
  });

  it('a second run without changes only checks', async () => {
    const h = await setup({ installed: true });
    const plan = planOf(await trusted(h));
    expect(plan.steps.length).toBeGreaterThan(0);
    const done = await runToEnd(h);
    expect(done.phase).toBe('done');
    expect(mutations(h.server)).toEqual([]);
    expect(h.events.filter((e) => e.event === 'step' && e.status === 'done')).toEqual([]);
  });

  it('an unpublished image cannot be installed', async () => {
    const h = await setup({}, { image: { ref: 'x', published: false } });
    const phase = await h.service.call('begin', request());
    expect(phase).toMatchObject({ phase: 'failed', step: null, message: expect.stringMatching(/published relay image/) });
    expect(h.requests).toEqual([]);
    expect(h.server.lines).toEqual([]);
    await expect(h.service.call('run', { removeData: false })).rejects.toBeInstanceOf(ControlCallError);
    expect(mutations(h.server)).toEqual([]);
  });

  it('an own domain must point to the server', async () => {
    const h = await setup({}, { resolver: { resolve4: async (host) => (host === 'relay.example.com' ? ['198.51.100.9'] : ['203.0.113.7']), resolve6: async () => [] } });
    const plan = planOf(await trusted(h, request({ domain: 'relay.example.com' })));
    expect(plan.blocked).toMatch(/no A or AAAA record/);
    expect(plan).toMatchObject({ steps: [], notes: [], address: null, proxy: null, web: null });
    expect(JSON.stringify(plan)).not.toContain('unknown.invalid');
    const ok = await setup({}, { resolver: { resolve4: async () => ['203.0.113.7'], resolve6: async () => [] } });
    expect(planOf(await trusted(ok, request({ domain: 'relay.example.com' }))).address).toBe('relay.example.com');
  });

  it('a relay that does not answer keeps «Check» available', async () => {
    let up = false;
    const h = await setup({}, { health: async () => ({ status: up ? 200 : 502 }) });
    await trusted(h);
    const failed = await runToEnd(h);
    expect(failed).toMatchObject({ phase: 'failed', step: 'health' });
    up = true;
    expect(await h.service.call('check', {})).toMatchObject({ phase: 'done', configured: true });
  });

  it('port 80 taken: runs without Caddy and finishes with the snippet, «Check» then configures', async () => {
    const h = await setup({ listen: 'LISTEN 0 511 0.0.0.0:80 0.0.0.0:* users:(("nginx",pid=8,fd=6))\n' });
    await trusted(h, request({ domain: 'relay.example.com' }));
    const phase = await runToEnd(h);
    expect(phase).toMatchObject({ phase: 'proxy-pending', address: 'relay.example.com' });
    expect(h.configure).not.toHaveBeenCalled();
    expect(mutations(h.server).join('\n')).not.toMatch(/\/etc\/(nginx|apache2|httpd|caddy)/);
    expect(await h.service.call('check', {})).toMatchObject({ phase: 'done' });
    expect(h.configure).toHaveBeenCalledWith('relay.example.com');
  });
});

describe('remove (acceptance 4)', () => {
  it('keeps the data until a separate confirmation, then rebuilds the plan with it', async () => {
    const h = await setup({ installed: true });
    const first = planOf(await trusted(h, request({ intent: 'remove' })));
    expect(first.steps.flatMap((s) => s.commands).join('\n')).not.toContain('down -v');
    const withData = planOf(await h.service.call('plan', { removeData: true }));
    expect(withData.steps.flatMap((s) => s.commands).join('\n')).toContain('down -v');
    expect(await runToEnd(h, true)).toEqual({ phase: 'removed', docker: 'kept' });
  });
});

describe('credentials (acceptance 8)', () => {
  it('sudo password: asked, wrong one refused, right one sent through stdin only', async () => {
    const h = await setup({ uid: '1000\n', sudoNoPasswd: false });
    const asked = await trusted(h);
    expect(asked.phase).toBe('need-sudo');
    expect(await h.service.call('provide', { sudoPassword: 'wrong-password' })).toEqual({ phase: 'need-sudo' });
    const plan = await h.service.call('provide', { sudoPassword: SECRETS.sudoPassword });
    expect(plan.phase).toBe('plan');
    for (const line of h.server.lines) expect(line).not.toContain(SECRETS.sudoPassword);
    expect(h.server.stdins.length).toBeGreaterThan(0);
  });

  it('no password, passphrase or sudo password reaches the log, the window or the disk', async () => {
    const h = await setup(
      { uid: '1000\n', sudoNoPasswd: false, failCommand: /docker pull/, echoSecretOnFailure: SECRETS.sudoPassword },
      {},
    );
    const returned: unknown[] = [];
    const push = (value: unknown): void => void returned.push(value);
    push(await h.service.call('begin', request({ auth: { kind: 'password' }, secrets: { password: SECRETS.password, passphrase: SECRETS.passphrase, sudoPassword: SECRETS.sudoPassword } })));
    push(await h.service.call('trust', {}));
    push(await runToEnd(h));
    // The step that fails prints the sudo password itself: the window and the log still get a masked line.
    const everything = JSON.stringify([returned, h.events, await h.service.call('state', {})]) + (await readFile(h.logFile, 'utf8'));
    for (const secret of Object.values(SECRETS)) expect(everything).not.toContain(secret);
    expect(everything).toContain('***');
    expect(everything).toContain('failed');
    for (const name of await readdir(h.dir)) {
      const file = path.join(h.dir, name);
      if ((await stat(file)).isFile()) for (const secret of Object.values(SECRETS)) expect(await readFile(file, 'utf8')).not.toContain(secret);
    }
    expect((await stat(h.logFile)).mode & 0o777).toBe(0o600);
  });

  it('credentials are gone after the run: nothing can be continued', async () => {
    const h = await setup();
    await trusted(h, request({ auth: { kind: 'password' }, secrets: { password: SECRETS.password } }));
    await runToEnd(h);
    await expect(h.service.call('run', { removeData: false })).rejects.toBeInstanceOf(ControlCallError);
  });

  it('cancel and idle timeout close the connection', async () => {
    vi.useFakeTimers();
    try {
      const h = await setup({}, { idleMs: 1000 });
      await trusted(h);
      await vi.advanceTimersByTimeAsync(1500);
      expect(h.server.lines.at(-1)).toBe('<closed>');
      await expect(h.service.call('run', { removeData: false })).rejects.toBeInstanceOf(ControlCallError);
    } finally {
      vi.useRealTimers();
    }
  });
});

describe('sslip for a non-public address (R8)', () => {
  it.each(['192.168.1.10', '10.0.0.5', '100.64.3.1', '172.20.0.9', '127.0.0.1', '169.254.1.1'])('%s is refused without a domain', async (ip) => {
    const h = await setup({}, { resolver: { resolve4: async () => [ip], resolve6: async () => [] } });
    const plan = planOf(await trusted(h, request({ host: ip })));
    expect(plan.blocked).toMatch(/not reachable from the internet/);
    expect(plan).toMatchObject({ steps: [], notes: [], address: null, proxy: null, web: null });
    expect(JSON.stringify(plan)).not.toContain('unknown.invalid');
    await expect(h.service.call('run', { removeData: false })).rejects.toBeInstanceOf(ControlCallError);
  });
});

describe('a cancel never cuts a run in half (R4)', () => {
  function gate(match: RegExp) {
    let release!: () => void;
    let started!: () => void;
    const hold = new Promise<void>((r) => (release = r));
    const begun = new Promise<void>((r) => (started = r));
    return { gate: { match, release: hold, started }, release, begun };
  }
  const stepEvents = (h: Awaited<ReturnType<typeof setup>>): string[] => h.events.filter((e) => e.event === 'step').map((e) => (e.event === 'step' ? `${e.id}:${e.status}` : ''));

  it('begin is refused during a run; a step that cannot be interrupted finishes, then the run is cancelled and the connection closed', async () => {
    const g = gate(/apt-get update/);
    const h = await setup({ gate: g.gate });
    await trusted(h);
    const running = runToEnd(h);
    await g.begun;
    await expect(h.service.call('begin', request())).rejects.toMatchObject({ code: 'bad_request' });
    expect(await h.service.call('cancel', {})).toBeNull();
    expect(h.events).toContainEqual(expect.objectContaining({ event: 'cancelling' }));
    g.release();
    const phase = await running;
    expect(phase).toMatchObject({ phase: 'cancelled', step: 'dir', message: expect.stringContaining('Run the setup again to finish') });
    expect(stepEvents(h)).toContain('docker:done');
    expect(stepEvents(h)).toEqual(expect.arrayContaining(['dir:stopped', 'files:stopped', 'image:stopped', 'start:stopped']));
    // The step that was running finished; later steps never started; no kill was sent.
    expect(mutations(h.server).join('\n')).not.toContain('install -d -m 0755 /opt/parley-relay');
    expect(mutations(h.server).join('\n')).not.toContain('kill -s TERM');
    expect(h.server.lines.at(-1)).toBe('<closed>');
  });

  it('during the image step the second command kills the group: image stopped, phase cancelled, no later step', async () => {
    const g = gate(/images\/create\?fromImage=parley-relay/);
    const h = await setup({ gate: g.gate });
    await trusted(h);
    const running = runToEnd(h);
    await g.begun;
    const cancelling = h.service.call('cancel', {});
    // The fake releases the stuck command when the kill arrives, as a real killed process ends.
    await vi.waitFor(() => expect(h.server.killed).toBe(true));
    g.release();
    await cancelling;
    const phase = await running;
    expect(phase).toMatchObject({ phase: 'cancelled', step: 'image', message: expect.stringContaining('A download may finish on the server by itself') });
    expect(stepEvents(h)).toEqual(expect.arrayContaining(['image:stopped', 'start:stopped']));
    expect(stepEvents(h)).not.toContain('image:failed');
    expect(h.events).not.toContainEqual(expect.objectContaining({ event: 'cancelling' }));
    expect(mutations(h.server).join('\n')).not.toContain('up -d');
    expect(mutations(h.server).filter((c) => c.includes('kill -s TERM'))).toHaveLength(1);
    expect(h.server.lines.at(-1)).toBe('<closed>');
  });

  it('during start: «cancelling», start runs to the end, the wait for the relay is skipped → cancelled at health, Check is possible', async () => {
    const g = gate(/--quiet-pull/);
    const h = await setup({ gate: g.gate });
    await trusted(h);
    const running = runToEnd(h);
    await g.begun;
    await h.service.call('cancel', {});
    expect(h.events).toContainEqual(expect.objectContaining({ event: 'cancelling' }));
    g.release();
    expect(await running).toMatchObject({ phase: 'cancelled', step: 'health' });
    expect(stepEvents(h)).toContain('start:done');
    expect(mutations(h.server).join('\n')).not.toContain('kill -s TERM');
    expect(await h.service.call('check', {})).toEqual({ phase: 'done', address: '203-0-113-7.sslip.io', configured: true });
  });

  it('a cancel while the relay is awaited stops the wait: cancelled at health, Check tests again', async () => {
    let stuck!: () => void;
    const waiting = new Promise<void>((r) => (stuck = r));
    let answer = 503;
    const h = await setup({ installed: true }, {
      health: async () => {
        stuck();
        return { status: answer };
      },
      healthAttempts: 50,
      healthDelayMs: 60_000,
      sleep: undefined,
    });
    await trusted(h);
    const running = runToEnd(h);
    await waiting;
    expect(await h.service.call('cancel', {})).toBeNull();
    expect(await running).toMatchObject({ phase: 'cancelled', step: 'health' });
    answer = 200;
    expect((await h.service.call('check', {})).phase).toBe('done');
  });

  it('a dropped connection ends the run with the text of spec 7.3, not «step failed»', async () => {
    const h = await setup({ dropOn: /images\/create/ });
    await trusted(h);
    const phase = await runToEnd(h);
    expect(phase).toMatchObject({ phase: 'failed', step: 'image', message: expect.stringContaining('Commands keep running on the server and finish on their own') });
    expect(stepEvents(h)).toContain('image:stopped');
    expect(stepEvents(h)).not.toContain('image:failed');
  });
});

describe('the run record lives in main (spec 8.1)', () => {
  function held(match: RegExp) {
    let release!: () => void;
    let started!: () => void;
    const gate = { match, release: new Promise<void>((r) => (release = r)), started: () => started() };
    return { gate, release, begun: new Promise<void>((r) => (started = r)) };
  }
  const JSON_LINES = [
    '{"status":"Pulling fs layer","id":"821d9dafb26d"}',
    '{"status":"Downloading","progressDetail":{"current":5,"total":10},"id":"821d9dafb26d"}',
  ];

  it('run answers at once; state shows steps, lines and progress during the run and the outcome after it', async () => {
    const g = held(/--quiet-pull/);
    const img = held(/images\/create\?fromImage=parley-relay/);
    const h = await setup({ gate: img.gate, output: { match: /images\/create\?fromImage=parley-relay/, lines: JSON_LINES } });
    await trusted(h);
    expect(await h.service.call('state', {})).toBeNull();
    expect(await h.service.call('run', { removeData: false })).toEqual({ phase: 'running' });
    await img.begun;
    // During the image step the bar belongs to it ...
    expect((await h.service.call('state', {}))?.progress).toMatchObject({ step: 'image', layersTotal: 1 });
    h.server.gate = g.gate;
    img.release();
    await g.begun;

    // ... and goes with it when the step ends.
    const mid = (await h.service.call('state', {}))!;
    expect(mid.phase).toEqual({ phase: 'running' });
    expect(mid).toMatchObject({ intent: 'install', host: '203.0.113.7', cancelling: false });
    expect(mid.steps.map((st) => [st.id, st.status])).toEqual([['docker', 'done'], ['dir', 'done'], ['files', 'done'], ['image', 'done'], ['start', 'running']]);
    expect(mid.steps.find((st) => st.id === 'docker')?.lines.length).toBeGreaterThan(0);
    expect(mid.progress).toBeNull();
    expect(mid.plan.steps.length).toBe(5);

    g.release();
    await vi.waitFor(async () => expect((await h.service.call('state', {}))?.phase.phase).toBe('done'));
    const end = (await h.service.call('state', {}))!;
    expect(end.phase).toEqual({ phase: 'done', address: '203-0-113-7.sslip.io', configured: true });
    expect(end.steps.at(-1)?.status).toBe('done');
    expect(h.events.at(-1)).toMatchObject({ event: 'phase', phase: { phase: 'done' } });
  });

  it('seq grows by one on every event and the state carries the number of the last one', async () => {
    const h = await setup({ output: { match: /images\/create\?fromImage=parley-relay/, lines: JSON_LINES } });
    await trusted(h);
    const done = await runToEnd(h);
    expect(done.phase).toBe('done');
    const seqs = h.events.map((e) => e.seq);
    expect(seqs.length).toBeGreaterThan(5);
    expect(seqs).toEqual(seqs.map((_, i) => i + 1));
    expect((await h.service.call('state', {}))?.seq).toBe(seqs.at(-1));
  });

  it('a window that read the state at seq N replays the events after N to reach the same record', async () => {
    const g = held(/--quiet-pull/);
    const h = await setup({ gate: g.gate });
    await trusted(h);
    await h.service.call('run', { removeData: false });
    await g.begun;
    const snapshot = (await h.service.call('state', {}))!;
    g.release();
    await vi.waitFor(async () => expect((await h.service.call('state', {}))?.phase.phase).toBe('done'));
    const final = (await h.service.call('state', {}))!;
    const later = h.events.filter((e) => e.seq > snapshot.seq);
    expect(later.length).toBeGreaterThan(0);
    const replayed = structuredClone(snapshot);
    for (const e of later) {
      replayed.seq = e.seq;
      if (e.event === 'step') replayed.steps.find((st) => st.id === e.id)!.status = e.status;
      if (e.event === 'line') replayed.steps.find((st) => st.id === e.step)!.lines.push(e.text);
      if (e.event === 'phase') replayed.phase = e.phase;
    }
    expect(replayed).toEqual(final);
  });

  it('keeps at most 200 lines per step; the log file keeps all of them', async () => {
    const flood = Array.from({ length: 300 }, (_, i) => `line ${i}`);
    const h = await setup({ output: { match: /apt-get update/, lines: flood } });
    await trusted(h);
    await runToEnd(h);
    const docker = (await h.service.call('state', {}))!.steps.find((st) => st.id === 'docker')!;
    expect(docker.lines.length).toBe(200);
    expect(docker.lines).toContain('line 299');
    expect(docker.lines).not.toContain('line 0');
    const log = await readFile(h.logFile, 'utf8');
    expect(log).toContain('line 0\n');
    expect(log).toContain('line 299\n');
  });

  it('dismiss is refused during the run; afterwards it forgets the record; begin forgets it too', async () => {
    const g = held(/--quiet-pull/);
    const h = await setup({ gate: g.gate });
    await trusted(h);
    await h.service.call('run', { removeData: false });
    await g.begun;
    await expect(h.service.call('dismiss', {})).rejects.toMatchObject({ code: 'bad_request' });
    expect(await h.service.call('state', {})).not.toBeNull();
    g.release();
    await vi.waitFor(async () => expect((await h.service.call('state', {}))?.phase.phase).toBe('done'));
    // The record outlives the connection (it ended with the run): a reloaded window still finds it.
    expect(await h.service.call('state', {})).not.toBeNull();
    expect(await h.service.call('dismiss', {})).toBeNull();
    expect(await h.service.call('state', {})).toBeNull();

    const again = await setup();
    await trusted(again);
    await runToEnd(again);
    expect(await again.service.call('state', {})).not.toBeNull();
    await again.service.call('begin', request());
    expect(await again.service.call('state', {})).toBeNull();
  });

  it('begin is refused while the record says «running», also while the relay is awaited', async () => {
    let answer!: () => void;
    const waiting = new Promise<void>((r) => (answer = r));
    const h = await setup({ installed: true }, { health: async () => { answer(); return new Promise<{ status: number }>(() => undefined); } });
    await trusted(h);
    await h.service.call('run', { removeData: false });
    await waiting;
    await expect(h.service.call('begin', request())).rejects.toMatchObject({ code: 'bad_request' });
    await expect(h.service.call('dismiss', {})).rejects.toMatchObject({ code: 'bad_request' });
  });

  it('Check updates the outcome in the record and tells the window', async () => {
    let up = false;
    const h = await setup({}, { health: async () => ({ status: up ? 200 : 502 }) });
    await trusted(h);
    expect(await runToEnd(h)).toMatchObject({ phase: 'failed', step: 'health' });
    expect((await h.service.call('state', {}))?.phase).toMatchObject({ phase: 'failed', step: 'health' });
    up = true;
    const from = h.events.length;
    expect(await h.service.call('check', {})).toMatchObject({ phase: 'done' });
    expect((await h.service.call('state', {}))?.phase).toMatchObject({ phase: 'done', configured: true });
    expect(h.events.slice(from).filter((e) => e.event === 'phase').map((e) => (e.event === 'phase' ? e.phase.phase : ''))).toEqual(['running', 'done']);
  });

  it('seq is one counter for the whole service: a new record never restarts it', async () => {
    const h = await setup();
    await trusted(h);
    await runToEnd(h);
    const last = (await h.service.call('state', {}))!.seq;
    await h.service.call('dismiss', {});
    // The host key is known by now: the second begin goes straight to the plan.
    expect((await h.service.call('begin', request())).phase).toBe('plan');
    const from = h.events.length;
    await runToEnd(h);
    expect(h.events[from]!.seq).toBe(last + 1);
    expect((await h.service.call('state', {}))!.seq).toBeGreaterThan(last);
  });

  it('a throw inside the run still ends it: the outcome is failed and begin / dismiss work again', async () => {
    let boom = true;
    const h = await setup({}, {
      emit: (event) => {
        if (boom && event.event === 'step' && event.status === 'running') {
          boom = false;
          throw new Error('window gone');
        }
      },
    });
    await trusted(h);
    await h.service.call('run', { removeData: false });
    await vi.waitFor(async () => expect((await h.service.call('state', {}))?.phase.phase).toBe('failed'));
    expect(h.server.lines.at(-1)).toBe('<closed>');
    expect(await h.service.call('dismiss', {})).toBeNull();
    expect((await h.service.call('begin', request())).phase).toBe('plan');
  });

  it('a throw inside Check leaves a failed outcome, not a record stuck at «running»', async () => {
    let broken = false;
    const h = await setup({}, {
      health: async () => ({ status: 502 }),
      sleep: async () => {
        if (broken) throw new Error('timer broke');
      },
    });
    await trusted(h);
    expect(await runToEnd(h)).toMatchObject({ phase: 'failed', step: 'health' });
    broken = true;
    expect(await h.service.call('check', {})).toMatchObject({ phase: 'failed', step: 'health' });
    expect((await h.service.call('state', {}))?.phase.phase).toBe('failed');
    expect(await h.service.call('dismiss', {})).toBeNull();
  });

  it('dispose drops the record', async () => {
    const h = await setup();
    await trusted(h);
    await runToEnd(h);
    h.service.dispose();
    expect(await h.service.call('state', {})).toBeNull();
  });
});

describe('failures are reported without leaking', () => {
  it('auth failure and key passphrase prompts', async () => {
    const h = await setup({}, {}, (_req, n) => (n === 1 ? { kind: 'passphrase-required', wrong: false } : undefined));
    expect(await h.service.call('begin', request({ auth: { kind: 'key', file: 'id_ed25519' } }))).toEqual({ phase: 'need-passphrase', wrong: false });
    await expect(h.service.call('provide', { passphrase: '' })).rejects.toMatchObject({ code: 'bad_input' });
    expect((await h.service.call('provide', { passphrase: SECRETS.passphrase })).phase).toBe('hostkey');
    expect(h.requests.at(-1)?.secrets.passphrase).toBe(SECRETS.passphrase);

    const denied = await setup({}, {}, () => ({ kind: 'auth-failed' }));
    expect(await denied.service.call('begin', request())).toEqual({ phase: 'auth-failed' });
  });
});


describe('configured relay info', () => {
  const address = 'relay.example.com:8443';
  const connection = { host: '203.0.113.7', port: 2222, user: 'relay', auth: { kind: 'agent' as const } };
  const profiles = () => ({
    current: vi.fn(async () => address),
    read: vi.fn(async () => ({ connection, guestMode: 'external' as const, guestOrigins: ['https://guest.example.com'] })),
    suggest: vi.fn(async () => null),
    save: vi.fn(async () => undefined),
    forget: vi.fn(async () => undefined),
  });

  it('returns only local profile data without network or SSH by default', async () => {
    const health = vi.fn(async () => ({ status: 200 }));
    const h = await setup({}, { profiles: profiles(), health });
    expect(await h.service.call('info', {})).toEqual({ address, published: true, profile: connection, suggestion: null,
      guestMode: 'external', guestOrigins: ['https://guest.example.com'] });
    expect(h.requests).toEqual([]);
    expect(health).not.toHaveBeenCalled();
  });

  it('verifies only the configured address and never infers guests from old health', async () => {
    const health = vi.fn(async () => ({ status: 200 }));
    const h = await setup({}, { profiles: profiles(), health });
    expect(await h.service.call('info', { verify: true })).toMatchObject({ address, guestMode: 'unknown', guestOrigins: [] });
    expect(health.mock.calls).toEqual([[`https://${address}/v1/health`, { credentials: 'omit', redirect: 'manual' }]]);
    expect(h.requests).toEqual([]);
  });

  it('blocks an unavailable update before SSH', async () => {
    const h = await setup({}, { profiles: profiles(), image: { ref: 'x', published: false } });
    expect(await h.service.call('begin', request({ existing: { action: 'update', address } }))).toMatchObject({ phase: 'failed', message: expect.stringMatching(/published relay image/) });
    expect(h.requests).toEqual([]);
  });

  it('rejects a stale selected address before SSH', async () => {
    const h = await setup({}, { profiles: profiles() });
    expect(await h.service.call('begin', request({ existing: { action: 'link', address: 'other.example.com' } }))).toMatchObject({ phase: 'failed' });
    expect(h.requests).toEqual([]);
  });
});


describe('link and update of the configured Relay', () => {
  const address = 'relay.example.com:8443';
  const image = 'parley-relay:stand';
  const values: EnvValues = { mode: 'caddy', domain: 'relay.example.com', httpPort: 80, httpsPort: 8443, proxyPort: 8787,
    image: 'parley-relay:previous', guestMode: 'off' };
  function installed(v: EnvValues = values): Partial<FakeServer> {
    const files = managedFiles(v);
    return { installed: true, env: renderEnv(v), composeFile: files[0]!.content,
      caddyfile: files.find((f) => f.name === 'Caddyfile')?.content };
  }
  function profiles(current: string | null = address) {
    return { current: vi.fn(async () => current), read: vi.fn(async () => null), suggest: vi.fn(async () => null),
      save: vi.fn(async () => undefined), forget: vi.fn(async () => undefined) };
  }
  const existing = (action: 'link' | 'update'): RelaySetupRequest => request({ existing: { action, address } });

  async function previewImages(): Promise<PreviewImages> {
    const dir = await mkdtemp(path.join(os.tmpdir(), 'relay-service-preview-'));
    onTestFinished(() => rm(dir, { recursive: true, force: true }));
    const images = [];
    for (const arch of ['amd64', 'arm64'] as const) {
      const config = JSON.stringify({ architecture: arch, os: 'linux' });
      const id = createHash('sha256').update(config).digest('hex');
      const configFile = `${id}.json`;
      await writeFile(path.join(dir, configFile), config);
      await writeFile(path.join(dir, 'manifest.json'), JSON.stringify([{ Config: configFile, RepoTags: null, Layers: [] }]));
      const file = `relay-${arch}.tar.gz`;
      execFileSync('tar', ['-czf', path.join(dir, file), '-C', dir, 'manifest.json', configFile]);
      images.push({ arch, id: `sha256:${id}`, file, sha256: createHash('sha256').update(await readFile(path.join(dir, file))).digest('hex') });
    }
    await writeFile(path.join(dir, 'manifest.json'), JSON.stringify({ version: 1, images }));
    return loadPreviewImages({ PARLEY_RELAY_PREVIEW_DIR: dir }, false)!;
  }

  it.each(['amd64', 'arm64'] as const)('updates with the verified %s test image, without exposing its local path', async (arch) => {
    const preview = await previewImages();
    const saved = profiles();
    const h = await setup({ ...installed(), arch: arch === 'amd64' ? 'x86_64' : 'aarch64' }, {
      profiles: saved, image: { ref: 'unpublished', published: false }, preview,
    });
    const info = await h.service.call('info', {});
    expect(info).toMatchObject({ published: false, preview: true });
    const shown = planOf(await trusted(h, existing('update')));
    expect(shown).toMatchObject({ address, blocked: null });
    expect(shown.steps[0]?.id).toBe('preview');
    expect(shown.notes.join(' ')).toMatch(/local test image.*not a published release/);
    expect(JSON.stringify(shown)).toContain(preview[arch]!.ref);
    expect(JSON.stringify(shown)).not.toContain(`docker pull ${preview[arch]!.ref}`);
    expect(h.server.stdinFiles).toEqual([]);
    expect(await runToEnd(h)).toEqual({ phase: 'done', address, configured: true });
    expect(h.server.stdinFiles).toEqual([preview[arch]!.file]);
    expect(h.server.lines.filter((line) => line.includes('cat /opt/parley-relay/.env'))).toHaveLength(2);
    expect(saved.save).toHaveBeenCalled();
    for (const exposed of [info, shown, h.events, await h.service.call('state', {}), saved.save.mock.calls, await readFile(h.logFile, 'utf8')]) {
      expect(JSON.stringify(exposed)).not.toContain(preview[arch]!.file);
    }
    expect(h.configure).not.toHaveBeenCalled();
  });

  it('keeps published images ahead of preview and never uses preview for a fresh install', async () => {
    const preview = await previewImages();
    const published = await setup(installed({ ...values, image: preview.amd64!.ref }), { profiles: profiles(), preview });
    expect(await published.service.call('info', {})).not.toHaveProperty('preview');
    const shown = planOf(await trusted(published, existing('update')));
    expect(shown.steps.some((s) => s.id === 'preview')).toBe(false);
    expect(JSON.stringify(shown)).toContain(image);
    const fresh = await setup({}, { preview, image: { ref: 'unpublished', published: false } });
    expect(await fresh.service.call('begin', request())).toMatchObject({ phase: 'failed', message: expect.stringMatching(/published relay image/) });
    expect(fresh.requests).toEqual([]);
    published.service.dispose();
  });

  it('does not advertise or connect for an empty preview source', async () => {
    const h = await setup(installed(), { profiles: profiles(), preview: {}, image: { ref: 'unpublished', published: false } });
    expect(await h.service.call('info', {})).not.toHaveProperty('preview');
    expect(await h.service.call('begin', existing('update'))).toMatchObject({ phase: 'failed' });
    expect(h.requests).toEqual([]);
  });

  it('blocks a missing architecture image without any writes', async () => {
    const { amd64 } = await previewImages();
    const h = await setup({ ...installed(), arch: 'aarch64' }, { profiles: profiles(), preview: { amd64: amd64! },
      image: { ref: 'unpublished', published: false } });
    const shown = planOf(await trusted(h, existing('update')));
    expect(shown.blocked).toMatch(/arm64/);
    expect(shown.steps).toEqual([]);
    await expect(h.service.call('run', { removeData: false })).rejects.toBeInstanceOf(ControlCallError);
    expect(mutations(h.server)).toEqual([]);
    h.service.dispose();
  });

  it.each(['aarch64', 'riscv64'])('blocks a recheck that changes architecture to unavailable %s', async (arch) => {
    const { amd64 } = await previewImages();
    const h = await setup(installed(), { profiles: profiles(), preview: { amd64: amd64! }, image: { ref: 'unpublished', published: false } });
    await trusted(h, existing('update'));
    h.server.arch = arch;
    const refreshed = planOf(await h.service.call('run', { removeData: false }));
    expect(refreshed.blocked).not.toBeNull();
    expect(refreshed.steps).toEqual([]);
    expect(h.server.stdinFiles).toEqual([]);
    expect(mutations(h.server)).toEqual([]);
    await expect(h.service.call('run', { removeData: false })).rejects.toBeInstanceOf(ControlCallError);
    h.service.dispose();
  });

  it('requires confirmation of a different preview selected by the rechecked architecture', async () => {
    const preview = await previewImages();
    const h = await setup(installed(), { profiles: profiles(), preview, image: { ref: 'unpublished', published: false } });
    await trusted(h, existing('update'));
    h.server.arch = 'aarch64';
    const refreshed = planOf(await h.service.call('run', { removeData: false }));
    expect(refreshed).toMatchObject({ blocked: null });
    expect(JSON.stringify(refreshed)).toContain(preview.arm64!.ref);
    expect(JSON.stringify(refreshed)).not.toContain(preview.amd64!.ref);
    expect(h.server.stdinFiles).toEqual([]);
    expect(mutations(h.server)).toEqual([]);
    expect(await runToEnd(h)).toMatchObject({ phase: 'done' });
    expect(h.server.stdinFiles).toEqual([preview.arm64!.file]);
  });

  it('keeps matching and incompatible preview updates free of transfer steps', async () => {
    const preview = await previewImages();
    const h = await setup(installed({ ...values, image: preview.amd64!.ref }), {
      profiles: profiles(), preview, image: { ref: 'unpublished', published: false },
    });
    expect(planOf(await trusted(h, existing('update')))).toMatchObject({ unchanged: true, steps: [], blocked: null });
    await expect(h.service.call('run', { removeData: false })).rejects.toBeInstanceOf(ControlCallError);
    h.service.dispose();
    const incompatible = await setup({ ...installed(), composeFile: 'manual changes' }, {
      profiles: profiles(), preview, image: { ref: 'unpublished', published: false },
    });
    const shown = planOf(await trusted(incompatible, existing('update')));
    expect(shown.blocked).not.toBeNull();
    expect(shown.steps).toEqual([]);
    expect(mutations(incompatible.server)).toEqual([]);
    incompatible.service.dispose();
  });

  it('blocks before writing if the local archive disappears before the run recheck', async () => {
    const preview = await previewImages();
    const h = await setup(installed(), { profiles: profiles(), preview, image: { ref: 'unpublished', published: false } });
    await trusted(h, existing('update'));
    await rm(preview.amd64!.file);
    const refreshed = planOf(await h.service.call('run', { removeData: false }));
    expect(refreshed.blocked).toMatch(/local preview image is invalid/);
    expect(refreshed.steps).toEqual([]);
    expect(JSON.stringify(refreshed)).not.toContain(preview.amd64!.file);
    expect(h.server.stdinFiles).toEqual([]);
    expect(mutations(h.server)).toEqual([]);
    await expect(h.service.call('run', { removeData: false })).rejects.toBeInstanceOf(ControlCallError);
    h.service.dispose();
  });

  it('links without an image, runs only probes and closes SSH without configuring the bridge', async () => {
    const saved = profiles();
    const h = await setup(installed(), { profiles: saved, image: { ref: 'unpublished', published: false } });
    expect(await trusted(h, existing('link'))).toEqual({ phase: 'linked', address });
    expect(saved.save).toHaveBeenCalledWith(address, { host: '203.0.113.7', port: 22, user: 'root', auth: { kind: 'agent' } }, 'off', []);
    expect(h.configure).not.toHaveBeenCalled();
    expect(h.server.lines.at(-1)).toBe('<closed>');
    expect(mutations(h.server)).toEqual([]);
    expect(await h.service.call('state', {})).toBeNull();
    await expect(h.service.call('run', { removeData: false })).rejects.toBeInstanceOf(ControlCallError);
  });

  it.each([{}, installed({ ...values, domain: 'different.example.com' }), { ...installed(), composeFile: 'unrecognised compose' }])('does not replace a profile for an absent, different or incompatible installation', async (server) => {
    const saved = profiles();
    const h = await setup(server, { profiles: saved });
    expect(await trusted(h, existing('link'))).toMatchObject({ phase: 'failed' });
    expect(saved.save).not.toHaveBeenCalled();
    expect(mutations(h.server)).toEqual([]);
  });

  it('updates with the existing topology, rechecks before run and saves without reconnecting the bridge', async () => {
    const saved = profiles();
    const h = await setup(installed(), { profiles: saved });
    const shown = planOf(await trusted(h, existing('update')));
    expect(shown).toMatchObject({ address, blocked: null });
    expect(mutations(h.server)).toEqual([]);
    expect(await runToEnd(h)).toEqual({ phase: 'done', address, configured: true });
    expect(h.server.lines.filter((line) => unwrap(line.startsWith('<') ? "sh -c 'exec </dev/null; <closed>'" : line).command === 'cat /opt/parley-relay/.env')).toHaveLength(2);
    expect(saved.save).toHaveBeenCalledWith(address, expect.objectContaining({ host: '203.0.113.7' }), 'off', []);
    expect(h.configure).not.toHaveBeenCalled();
  });

  it('refuses to run an unchanged plan', async () => {
    const h = await setup(installed({ ...values, image }), { profiles: profiles() });
    expect(planOf(await trusted(h, existing('update')))).toMatchObject({ unchanged: true, steps: [] });
    await expect(h.service.call('run', { removeData: false })).rejects.toBeInstanceOf(ControlCallError);
    expect(mutations(h.server)).toEqual([]);
    h.service.dispose();
  });

  it('returns a new preview when the installation changed instead of running old commands', async () => {
    const saved = profiles();
    const h = await setup(installed(), { profiles: saved });
    await trusted(h, existing('update'));
    h.server.env = renderEnv({ ...values, guestMode: 'external', guestOrigins: ['https://guest.example.com'] });
    expect(planOf(await h.service.call('run', { removeData: false }))).toMatchObject({ address, blocked: null });
    expect(mutations(h.server)).toEqual([]);
    expect(saved.save).not.toHaveBeenCalled();
    expect(h.events).toEqual([]);
    h.service.dispose();
  });

  it('returns a blocked preview when a recheck finds manual edits', async () => {
    const h = await setup(installed(), { profiles: profiles() });
    await trusted(h, existing('update'));
    h.server.composeFile += '# manual change\n';
    expect(planOf(await h.service.call('run', { removeData: false })).blocked).toBeTruthy();
    expect(mutations(h.server)).toEqual([]);
    h.service.dispose();
  });

  it('stores install settings only after health succeeds, allowing Check to finish saving', async () => {
    const saved = profiles(null);
    let ready = false;
    const h = await setup({}, { profiles: saved, health: async () => ({ status: ready ? 200 : 503 }) });
    await trusted(h);
    expect(await runToEnd(h)).toMatchObject({ phase: 'failed', step: 'health' });
    expect(saved.save).not.toHaveBeenCalled();
    ready = true;
    expect(await h.service.call('check', {})).toMatchObject({ phase: 'done' });
    expect(saved.save).toHaveBeenCalledWith('203-0-113-7.sslip.io', expect.any(Object), 'off', []);
  });

  it('stores the restored guest settings after rollback, and forgets only a successfully removed installation', async () => {
    const saved = profiles();
    const h = await setup({ ...installed(), previousEnv: renderEnv({ ...values, guestMode: 'external', guestOrigins: ['https://guest.example.com'] }) }, {
      profiles: saved, image: { ref: 'unpublished', published: false },
      health: async () => ({ status: 200, headers: new Headers({ 'X-Parley-Guest-Mode': 'external', 'X-Parley-Guest-Protocol': '1' }) }),
    });
    await trusted(h, request({ intent: 'rollback' }));
    expect(await runToEnd(h)).toMatchObject({ phase: 'done', address });
    expect(saved.save).toHaveBeenCalledWith(address, expect.any(Object), 'external', ['https://guest.example.com']);
    await h.service.call('begin', request({ intent: 'remove' }));
    expect(await runToEnd(h)).toMatchObject({ phase: 'removed' });
    expect(saved.forget).toHaveBeenCalledTimes(1);
    expect(saved.forget).toHaveBeenCalledWith(address);
  });

  it('retains Check when profile persistence fails and does not claim the bridge is disconnected', async () => {
    const saved = profiles();
    saved.save.mockRejectedValueOnce(new Error('synthetic-secret-disk-failure'));
    const h = await setup(installed(), { profiles: saved });
    await trusted(h, existing('update'));
    const phase = await runToEnd(h);
    expect(phase).toMatchObject({ phase: 'failed', step: 'profile' });
    expect(JSON.stringify(phase)).not.toContain('synthetic-secret-disk-failure');
    expect(await h.service.call('check', {})).toEqual({ phase: 'done', address, configured: true });
    expect(saved.save).toHaveBeenCalledTimes(2);
    expect(h.configure).not.toHaveBeenCalled();
  });

  it('does not change the saved profile after failed remote commands or a guest mismatch', async () => {
    const saved = profiles();
    const h = await setup(installed(), { profiles: saved, health: async () => ({ status: 200,
      headers: new Headers({ 'X-Parley-Guest-Mode': 'external', 'X-Parley-Guest-Protocol': '1' }) }) });
    await trusted(h, existing('update'));
    expect(await runToEnd(h)).toMatchObject({ phase: 'done', warning: expect.any(String) });
    expect(saved.save).not.toHaveBeenCalled();
    h.server.failCommand = /up -d/;
    await h.service.call('begin', existing('update'));
    expect(await runToEnd(h)).toMatchObject({ phase: 'failed', step: 'start' });
    expect(saved.save).not.toHaveBeenCalled();
    expect(saved.forget).not.toHaveBeenCalled();
  });

  it('cancels a pending recheck without starting a run or saving a profile', async () => {
    const saved = profiles();
    const h = await setup(installed(), { profiles: saved });
    await trusted(h, existing('update'));
    let release!: () => void;
    let started!: () => void;
    const begun = new Promise<void>((resolve) => { started = resolve; });
    h.server.gate = { match: /^cat \/opt\/parley-relay\/\.env$/, release: new Promise<void>((resolve) => { release = resolve; }), started };
    const checking = h.service.call('run', { removeData: false });
    await begun;
    await h.service.call('cancel', {});
    release();
    expect(await checking).toMatchObject({ phase: 'cancelled' });
    expect(mutations(h.server)).toEqual([]);
    expect(saved.save).not.toHaveBeenCalled();
    expect(h.events).toEqual([]);
  });

  it('keeps SSH, key and sudo secrets out of a persisted password profile and the run record', async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), 'relay-profile-service-'));
    const saved = createRelayProfiles(dir);
    const h = await setup({ uid: '1000\n', sudoNoPasswd: false }, { profiles: saved });
    await trusted(h, request({ auth: { kind: 'password' }, secrets: { ...SECRETS } }));
    expect(await runToEnd(h)).toMatchObject({ phase: 'done' });
    expect(await saved.read('203-0-113-7.sslip.io')).toEqual({ connection: {
      host: '203.0.113.7', port: 22, user: 'root', auth: { kind: 'password' },
    }, guestMode: 'off', guestOrigins: [] });
    const persisted = await readFile(path.join(dir, 'relay-profiles.json'), 'utf8');
    const state = JSON.stringify(await h.service.call('state', {}));
    for (const secret of Object.values(SECRETS)) {
      expect(persisted).not.toContain(secret);
      expect(state).not.toContain(secret);
      expect(h.server.lines.join('\n')).not.toContain(secret);
    }
  });


  it('closes SSH when linking cannot save the local profile', async () => {
    const saved = profiles();
    saved.save.mockRejectedValueOnce(new Error('synthetic-secret-disk-failure'));
    const h = await setup(installed(), { profiles: saved });
    const phase = await trusted(h, existing('link'));
    expect(phase).toMatchObject({ phase: 'failed', step: 'profile' });
    expect(JSON.stringify(phase)).not.toContain('synthetic-secret-disk-failure');
    expect(h.server.lines.at(-1)).toBe('<closed>');
    expect(mutations(h.server)).toEqual([]);
  });

  it('suspends the preview idle timer as soon as Run starts rechecking', async () => {
    vi.useFakeTimers();
    let h: Harness | undefined;
    try {
      h = await setup(installed(), { profiles: profiles(), idleMs: 1000 });
      await trusted(h, existing('update'));
      let release!: () => void;
      let started!: () => void;
      const begun = new Promise<void>((resolve) => { started = resolve; });
      h.server.gate = { match: /^cat \/opt\/parley-relay\/\.env$/, release: new Promise<void>((resolve) => { release = resolve; }), started };
      const checking = h.service.call('run', { removeData: false });
      await begun;
      await vi.advanceTimersByTimeAsync(1500);
      const closed = h.server.lines.includes('<closed>');
      release();
      const phase = await checking;
      expect(closed).toBe(false);
      expect(phase).toEqual({ phase: 'running' });
      await vi.waitFor(async () => expect((await h!.service.call('state', {}))?.phase.phase).toBe('done'));
    } finally {
      h?.service.dispose();
      vi.useRealTimers();
    }
  });


  it('closes and reports a failed recheck without keeping a stale plan runnable', async () => {
    const saved = profiles();
    const h = await setup(installed(), { profiles: saved });
    await trusted(h, existing('update'));
    h.server.dropOn = /^cat \/opt\/parley-relay\/\.env$/;
    expect(await h.service.call('run', { removeData: false })).toMatchObject({ phase: 'failed', step: 'probe' });
    expect(h.server.lines.at(-1)).toBe('<closed>');
    expect(saved.save).not.toHaveBeenCalled();
    expect(mutations(h.server)).toEqual([]);
    await expect(h.service.call('run', { removeData: false })).rejects.toBeInstanceOf(ControlCallError);
  });


  it('does not reset the bridge if the person changes the configured Relay during update health', async () => {
    const saved = profiles();
    const h = await setup(installed(), { profiles: saved, health: async () => {
      saved.current.mockResolvedValue('different.example.com');
      return { status: 200 };
    } });
    await trusted(h, existing('update'));
    expect(await runToEnd(h)).toEqual({ phase: 'done', address, configured: false });
    expect(h.configure).not.toHaveBeenCalled();
    expect(await h.service.call('check', {})).toMatchObject({ phase: 'done', configured: false });
    expect(h.configure).not.toHaveBeenCalled();
  });

  it('refuses before applying commands if the selected address changes during the recheck', async () => {
    const saved = profiles();
    const h = await setup(installed(), { profiles: saved });
    await trusted(h, existing('update'));
    let release!: () => void;
    let started!: () => void;
    const begun = new Promise<void>((resolve) => { started = resolve; });
    h.server.gate = { match: /^cat \/opt\/parley-relay\/\.env$/, release: new Promise<void>((resolve) => { release = resolve; }), started };
    const checking = h.service.call('run', { removeData: false });
    await begun;
    saved.current.mockResolvedValue('different.example.com');
    release();
    expect(await checking).toMatchObject({ phase: 'failed' });
    expect(mutations(h.server)).toEqual([]);
    expect(h.events).toEqual([]);
    expect(saved.save).not.toHaveBeenCalled();
  });

});
