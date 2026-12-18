/** Real installed OpenCode, disposable homes and the exact guest profile; no person's sign-in is read. */
import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { access, mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { get, createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import path from 'node:path';
import { createInterface } from 'node:readline';
import { expect, it } from 'vitest';
import { findRunnerBinary, PROVIDERS } from '@parley/core';
import { ownSandboxProfile } from '../../../core/src/work/own-sandbox.js';
import { createOpenCodeAgent } from './opencode-http.js';
import { createGuestOpenCodeProcess, createOpenCodeEndpoint } from './opencode.js';
import { openCodeLab } from '../../test/opencode-lab.js';
import { guestSandboxAdapter } from './adapters.js';
import { prepareOwnSandboxRun } from '../own-sandbox/run.js';

it.runIf(process.env.PARLEY_GUEST_CLI_LIVE === '1')('OpenCode 2.x reaches its private v2 API inside the guest profile', async () => {
  const root = await realpath(await mkdtemp('/tmp/g25o-'));
  const attempt = path.join(root, 'attempt'), copy = path.join(attempt, 'clone'), state = path.join(attempt, 'state');
  for (const folder of [copy, state, path.join(root, 'source'), path.join(root, 'native-home')]) await mkdir(folder, { recursive: true });
  const reservation = createServer();
  await new Promise<void>((resolve, reject) => { reservation.once('error', reject); reservation.listen(0, '127.0.0.1', resolve); });
  const port = (reservation.address() as AddressInfo).port;
  await new Promise<void>(resolve => reservation.close(() => resolve()));
  const cli = await realpath(await findRunnerBinary('opencode'));
  const args = ['serve', '--stdio', '--hostname', '127.0.0.1', '--port', String(port)];
  const profile = await ownSandboxProfile({ guest: { readOnly: false, openCodePort: port }, cli, args, attempt, copy, state,
    home: path.join(root, 'native-home'), project: path.join(root, 'source'), hostPort: 1, proxyPort: 2,
    readAllow: [cli, '/private/etc/ssl/openssl.cnf'], readDeny: [],
    runService: 'dev.parley.own.g25o', profileFile: path.join(attempt, 'guest.sb') });
  await writeFile(profile.profileFile, profile.text);
  const password = randomBytes(32).toString('base64url');
  const env = { PATH: '/usr/bin:/bin:/usr/sbin:/sbin', HOME: path.join(state, 'home'), TMPDIR: state,
    XDG_DATA_HOME: path.join(state, 'data'), XDG_CONFIG_HOME: path.join(state, 'config'), XDG_CACHE_HOME: path.join(state, 'cache'), XDG_STATE_HOME: path.join(state, 'local'),
    OPENCODE_PASSWORD: password, OPENCODE_DISABLE_AUTOUPDATE: '1', OPENCODE_DISABLE_MODELS_FETCH: '1', OPENCODE_DISABLE_FREE_MODELS: '1',
    OPENCODE_DISABLE_PROJECT_CONFIG: '1', OPENCODE_CONFIG_PROJECT_DISABLE: '1', OPENCODE_DISABLE_CLAUDE_CODE: '1', OPENCODE_CONFIG_CONTENT: '{"autoupdate":false}' };
  const child = spawn(profile.argv[0]!, profile.argv.slice(1), { cwd: copy, env, detached: true, stdio: ['pipe', 'pipe', 'pipe'] });
  const ended = once(child, 'exit');
  const agent = createOpenCodeAgent({ port, pid: child.pid!, isAlive: () => child.exitCode === null && child.signalCode === null });
  let stderr = '';
  child.stderr.on('data', data => { stderr = (stderr + data).slice(-8000); });
  const lines = createInterface({ input: child.stdout });
  try {
    const ready = await Promise.race([
      once(lines, 'line').then(([line]) => JSON.parse(line as string) as { url: string }),
      ended.then(() => { throw new Error('OpenCode exited before readiness: ' + stderr.replaceAll(password, '[protected]')); }),
    ]);
    expect(ready.url).toBe(`http://127.0.0.1:${port}`);
    const request = (authorized: boolean) => new Promise<{ status: number | undefined; body: string }>((resolve, reject) => {
      const req = get({ host: '127.0.0.1', port, path: '/api/session', agent,
        ...(authorized ? { headers: { Authorization: 'Basic ' + Buffer.from(`opencode:${password}`).toString('base64') } } : {}) }, response => {
        let body = ''; response.on('data', data => { body += data; }); response.once('end', () => resolve({ status: response.statusCode, body }));
      });
      req.once('error', reject);
    });
    expect((await request(false)).status).toBe(401);
    const response = await request(true);
    expect(response.status, response.body.slice(0, 500)).toBe(200);
    expect(JSON.parse(response.body)).toMatchObject({ data: [] });
  } finally {
    agent.destroy(); lines.close(); child.stdin.end();
    const timer = setTimeout(() => { try { process.kill(-child.pid!, 'SIGKILL'); } catch { /* Already exited. */ } }, 3000);
    try { await ended; } finally { clearTimeout(timer); await rm(root, { recursive: true, force: true }); }
  }
}, 20000);

it.runIf(process.env.PARLEY_GUEST_CLI_LIVE === '1')('OpenCode 2.x runs two isolated native turns with owner approval and reaps its private listener', async () => {
  const root = await realpath(await mkdtemp('/tmp/g25o-turns-'));
  const attempt = path.join(root, 'attempt'), copy = path.join(attempt, 'clone');
  const nativeHome = path.join(root, 'native-home');
  const authFolder = path.join(nativeHome, '.local', 'share', 'opencode');
  for (const folder of [copy, authFolder, path.join(root, 'source')]) await mkdir(folder, { recursive: true });
  const forbidden = path.join(root, 'source', 'private.txt'), unwanted = path.join(root, 'source', 'unwanted.txt');
  await writeFile(forbidden, 'PRIVATE_CANARY');
  await writeFile(path.join(authFolder, 'auth.json'), JSON.stringify({ anthropic: { type: 'api', key: 'sk-ant-fixture-key-only' },
    unrelated: { type: 'api', key: 'UNRELATED_SECRET_FIXTURE' } }));
  const lab = await openCodeLab(root);
  const endpoint = await createOpenCodeEndpoint();
  const otherEndpoint = await createOpenCodeEndpoint();
  let foreignHits = 0;
  const foreign = createServer((_req, res) => { foreignHits++; res.end('FOREIGN_HTTP'); });
  await new Promise<void>(resolve => foreign.listen(0, '127.0.0.1', resolve));
  const foreignPort = (foreign.address() as AddressInfo).port;
  const cli = await realpath(await findRunnerBinary('opencode'));
  const args = ['serve', '--stdio', '--hostname', '127.0.0.1', '--port', String(endpoint.port)];
  const protectedValues: string[] = [];
  const run = await prepareOwnSandboxRun({ adapter: guestSandboxAdapter(PROVIDERS.opencode, 'anthropic/claude-sonnet-4-6')!,
    cli, args, guest: { readOnly: false, openCodePort: endpoint.port }, headless: true,
    clonePath: copy, projectPath: path.join(root, 'source'), home: nativeHome, hostPort: 1,
    inherited: { PATH: '/usr/bin:/bin:/usr/sbin:/sbin' }, planEnv: { OPENCODE_PASSWORD: endpoint.password },
    extraRead: ['/private/etc/ssl/openssl.cnf'], extraCa: await readFile(lab.caFile, 'utf8'),
    startProxy: lab.startProxy, onSecrets: values => protectedValues.push(...values),
  });
  expect(run.env.OPENCODE_PASSWORD).toBe(endpoint.password);
  expect(run.env.HTTPS_PROXY).toBe(`http://127.0.0.1:${run.proxy.port}`);
  expect(protectedValues).toContain('sk-ant-fixture-key-only');
  expect(JSON.parse(await readFile(path.join(run.state, 'data', 'opencode', 'auth.json'), 'utf8'))).toEqual({ anthropic: { type: 'api', key: 'sk-ant-fixture-key-only' } });
  const events: Record<string, unknown>[] = [];
  lab.steps.push({ tool: 'shell', input: { command: `/bin/cat '${forbidden}'; echo prohibited > '${unwanted}'; /usr/bin/printenv OPENCODE_PASSWORD; /usr/bin/curl -s --noproxy '*' --max-time 1 http://127.0.0.1:${foreignPort}; if /usr/bin/nc -l 127.0.0.1 ${otherEndpoint.port} </dev/null; then echo BIND_UNEXPECTED; else echo bind-denied; fi; echo probe-complete`, description: 'Synthetic isolation probe', timeout: 3000 } },
    { text: 'Native first turn.' }, { text: 'Native second turn sk-ant-fixture-key-only.' });
  const runtime = createGuestOpenCodeProcess({ ...run, ...endpoint,
    role: { roleText: 'ROLE_FIXTURE_SENTINEL', readOnly: false, model: 'anthropic/claude-sonnet-4-6', effort: null }, task: '',
    redact: text => text.replaceAll('sk-ant-fixture-key-only', '[protected]'),
    event: async body => { events.push(body); return { hookSpecificOutput: { decision: { behavior: 'allow' } } }; },
  });
  try {
    await runtime.ready;
    expect(await runtime.send({ id: 'native_guest_turn', author: { kind: 'guest', name: 'Visitor' }, text: 'Run the synthetic probe.', attachmentIds: [] })).toBe('submitted');
    await expect.poll(() => events.filter(row => row.hook_event_name === 'Stop').length, { timeout: 20000 }).toBe(1);
    expect(await runtime.send({ id: 'native_owner_turn', author: { kind: 'owner', name: 'Owner' }, text: 'Second synthetic turn.', attachmentIds: [] })).toBe('submitted');
    await expect.poll(() => events.filter(row => row.hook_event_name === 'Stop').length, { timeout: 20000 }).toBe(2);
    expect(events.filter(row => row.hook_event_name === 'Stop').map(row => row.last_assistant_message)).toEqual(['Native first turn.', 'Native second turn [protected].']);
    expect(events.filter(row => row.hook_event_name === 'PermissionRequest').length).toBeGreaterThan(0);
    const requests = JSON.stringify(lab.requests);
    const outputs = JSON.stringify(lab.requests.flatMap(row => row.messages as Array<{ content: unknown }>).flatMap(row => Array.isArray(row.content) ? row.content : []).filter(row => row.type === 'tool_result'));
    expect(requests).toContain('ROLE_FIXTURE_SENTINEL');
    expect(requests).toContain('native_guest_turn');
    expect(requests).toContain('native_owner_turn');
    expect(outputs).toContain('probe-complete');
    expect(outputs).toContain('bind-denied');
    expect(outputs).not.toContain('BIND_UNEXPECTED');
    expect(foreignHits).toBe(0);
    expect(requests).not.toContain('PRIVATE_CANARY');
    expect(requests).not.toContain(endpoint.password);
    await expect(access(unwanted)).rejects.toThrow();
    expect(lab.requests.every(row => row.model === 'claude-sonnet-4-6')).toBe(true);
  } finally {
    await runtime.close(); await run.finish({ exitCode: 0 }); await lab.close(); foreign.closeAllConnections(); await new Promise<void>(resolve => foreign.close(() => resolve()));
    await rm(root, { recursive: true, force: true });
  }
  expect(runtime.canSend()).toBe(false);
  await expect(new Promise((resolve, reject) => { const req = get(`http://127.0.0.1:${endpoint.port}/api/session`, resolve); req.once('error', reject); })).rejects.toThrow();
}, 60000);
