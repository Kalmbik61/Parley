import { execFile } from 'node:child_process';
import { appendFile, mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { afterEach, expect, it, vi } from 'vitest';
import { closeWorkDb, createWork, probeCliVersion, readMap } from '@parley/core';
import type { SessionRef } from '@parley/protocol';
import { guestCliFixture } from '../../test/guest-cli.js';
import { connectRaw, hello, waitConnected, type TestClient } from '../../test/helpers.js';
import { startHost, type RunningHost } from '../host.js';
import { createGuestInteractiveRuntime } from './interactive.js';

let root: string;
let host: RunningHost | undefined;
let client: TestClient | undefined;
afterEach(async () => { client?.socket.destroy(); await host?.context.shutdown('test'); closeWorkDb(); vi.unstubAllEnvs(); if (root) await rm(root, { recursive: true, force: true }); });

it.each(['kimi', 'qwen', 'grok'] as const)('%s: Host preserves the provider and resolves owner permission through the structured child', async provider => {
  root = await mkdtemp(path.join(tmpdir(), 'guest-structured-host-'));
  const project = path.join(root, 'source'); await mkdir(project);
  const git = (...args: string[]) => promisify(execFile)('git', ['-C', project, '-c', 'user.name=Synthetic', '-c', 'user.email=test@example.invalid', '-c', 'commit.gpgsign=false', ...args],
    { env: { PATH: process.env.PATH, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1' } });
  await git('init', '-q'); await writeFile(path.join(project, 'tracked.txt'), 'synthetic base'); await git('add', 'tracked.txt'); await git('commit', '-qm', 'Synthetic base');
  const cli = path.join(root, 'cli.cjs'); await writeFile(cli, guestCliFixture);
  vi.stubEnv('PARLEY_CODEX_BIN', process.execPath);
  vi.stubEnv('PARLEY_KIMI_BIN', process.execPath);
  vi.stubEnv('PARLEY_QWEN_BIN', process.execPath);
  const native = path.join(root, 'native-home');
  for (const folder of ['.codex', '.kimi-code/credentials', '.qwen', '.grok']) await mkdir(path.join(native, folder), { recursive: true });
  await writeFile(path.join(native, '.codex/auth.json'), '{"auth_mode":"apikey","OPENAI_API_KEY":"synthetic-key"}');
  await writeFile(path.join(native, '.kimi-code/region'), 'mainland-cn');
  await writeFile(path.join(native, '.kimi-code/credentials/kimi-code.json'), JSON.stringify({ access_token: 'synthetic-access', refresh_token: 'synthetic-refresh', expires_at: Date.now() / 1000 + 3600, expires_in: 3600 }));
  await writeFile(path.join(native, '.qwen/subscription_credentials.json'), JSON.stringify({ baseUrl: 'https://auth.qwen.ai', tokens: { access_token: 'synthetic-access', refresh_token: 'synthetic-refresh', expiresAt: Date.now() + 3600000 } }));
  await writeFile(path.join(native, '.grok/auth.json'), '{"access_token":"synthetic-access"}');
  const grok = path.join(root, 'grok');
  await writeFile(grok, `#!${process.execPath}\nif (process.argv.includes('--version') || process.argv.includes('version')) { console.log('grok 1.0.97 (945b2101f8a1)'); process.exit(0); }\nprocess.argv[2]='grok';\n${guestCliFixture}`, { mode: 0o700 });
  vi.stubEnv('PARLEY_GROK_BIN', grok);
  vi.stubEnv('GROK_HOME', path.join(native, '.grok'));
  const readToken = vi.fn(async () => null);
  let childPid = 0;
  const runtime = createGuestInteractiveRuntime({ home: native, readToken, gate: { reaperReady: async () => true, probesBlock: async () => null },
    sandboxProblem: async () => null, prepare: async input => {
      const attempt = path.dirname(input.clonePath), state = path.join(attempt, 'state');
      await mkdir(state, { recursive: true }); await writeFile(path.join(attempt, 'own-secrets.txt'), '', { mode: 0o600 });
      return { command: process.execPath, args: [cli, provider], cwd: input.clonePath, env: { SYNTHETIC_APPROVAL: '1' }, runService: undefined as never,
        state, attempt, proxy: {} as never, finish: async () => null };
    },
  });
  host = await startHost({ home: path.join(root, 'host-home'), guestRuntime: runtime, auth: { refreshKimi: async () => true },
    probeVersion: async command => command === 'grok' ? probeCliVersion(command)
      : ({ codex: '0.177.1', kimi: '2.8.1', qwen: '0.29.6' })[command as 'codex' | 'kimi' | 'qwen'] ?? null });
  client = connectRaw(host.paths.socket); await waitConnected(client.socket); await hello(client, (await readFile(host.paths.token, 'utf8')).trim());
  let nextId = 1;
  const call = async (method: string, params: object): Promise<unknown> => {
    const id = ++nextId; client!.send({ id, method, params });
    for (;;) { const response = await client!.next(); if (response.id !== id) continue; if (response.error) throw new Error(JSON.stringify(response.error)); return response.result; }
  };
  const work = await createWork(project, { title: 'Synthetic structured host' });
  const created = await call('guest.sessions.create', { projectPath: project, workId: work.work.id, provider, label: 'Synthetic', prompt: '', role: null }) as { ref: SessionRef };
  const session = (await readMap(project, work.work.id)).sessions.find(item => item.id === created.ref.sessionId)!;
  childPid = session.pid!;
  expect(session).toMatchObject({ provider, lifecycle: 'active' }); expect(childPid).toBeGreaterThan(0);
  expect(readToken).not.toHaveBeenCalled();
  const ack = await call('guest.chat.request', { ref: created.ref, message: { type: 'chat.send', clientMsgId: 'synthetic-owner', text: 'SYNTHETIC_HOST_TURN', attachmentIds: [] } }) as { id: string };
  expect(ack).toMatchObject({ type: 'chat.ack' });
  let permission: string | undefined;
  await expect.poll(async () => {
    const snapshot = await call('feed.snapshot', { ref: created.ref }) as { items: Array<{ kind: string; state?: string; cardId?: string }> };
    permission = snapshot.items.find(item => item.kind === 'permission' && item.state === 'pending')?.cardId;
    return permission;
  }, { timeout: 10000 }).toBeTypeOf('string');
  expect(await call('guest.chat.request', { ref: created.ref, message: { type: 'chat.history', afterSeq: 0, limit: 100 } })).toMatchObject({ messages: [{ author: { kind: 'owner' } }] });
  expect(await call('feed.decide', { ref: created.ref, cardId: permission, decision: { kind: 'permission', behavior: 'allow' } })).toMatchObject({ applied: true });
  await expect.poll(() => call('guest.chat.request', { ref: created.ref, message: { type: 'chat.history', afterSeq: 0, limit: 100 } }), { timeout: 10000 }).toMatchObject({
    type: 'chat.history', messages: [{ id: ack.id, delivery: 'done', author: { kind: 'owner' } },
      { author: { kind: 'agent' }, replyTo: ack.id, text: 'approved:once' }],
  });
  expect((await readMap(project, work.work.id)).sessions.find(item => item.id === created.ref.sessionId)?.pid).toBe(childPid);
}, 30000);

it('Codex: real PTY emits OSC ready into the rollout watcher, reports bounded failure/recovery status and stops on process death', async () => {
  root = await mkdtemp(path.join(tmpdir(), 'guest-status-host-'));
  const project = path.join(root, 'source'); await mkdir(project);
  const git = (...args: string[]) => promisify(execFile)('git', ['-C', project, '-c', 'user.name=Synthetic', '-c', 'user.email=test@example.invalid', '-c', 'commit.gpgsign=false', ...args],
    { env: { PATH: process.env.PATH, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1' } });
  await git('init', '-q'); await writeFile(path.join(project, 'tracked.txt'), 'synthetic base'); await git('add', 'tracked.txt'); await git('commit', '-qm', 'Synthetic base');
  const thread = '019ce3d5-1111-7be2-922e-b8185a8d7c19';
  const cli = path.join(root, 'tui.cjs');
  await writeFile(cli, `
const fs = require('node:fs'), path = require('node:path');
const id = '${thread}', prefix = id.slice(0, 25);
const dir = path.join(process.env.CODEX_HOME, 'sessions', '2026', '12', '17');
fs.mkdirSync(dir, { recursive: true });
const file = path.join(dir, 'rollout-2026-12-17T10-00-00-' + id + '.jsonl');
const row = (type, payload, ordinal) => JSON.stringify({ timestamp: '2026-12-17T10:00:00.000Z', ordinal, type, payload }) + '\\n';
fs.writeFileSync(file, row('session_meta', { id, cwd: process.cwd(), source: 'cli' }, 0));
process.stdout.write('\\x1b]0;Ready | ' + prefix + '\\x07');
setInterval(() => {}, 1000);
`);
  vi.stubEnv('PARLEY_CODEX_BIN', process.execPath);
  const native = path.join(root, 'native-home');
  await mkdir(path.join(native, '.codex'), { recursive: true });
  await writeFile(path.join(native, '.codex/auth.json'), '{"auth_mode":"apikey","OPENAI_API_KEY":"synthetic-key"}');
  const runtime = createGuestInteractiveRuntime({ home: native, readToken: async () => null, gate: { reaperReady: async () => true, probesBlock: async () => null },
    sandboxProblem: async () => null, prepare: async input => {
      const attempt = await realpath(path.dirname(input.clonePath)), state = path.join(attempt, 'state');
      await mkdir(path.join(state, 'codex'), { recursive: true }); await writeFile(path.join(attempt, 'own-secrets.txt'), '', { mode: 0o600 });
      return { command: process.execPath, args: [cli], cwd: await realpath(input.clonePath), env: { CODEX_HOME: path.join(state, 'codex') }, runService: undefined as never,
        state, attempt, proxy: {} as never, finish: async () => null };
    },
  });
  host = await startHost({ home: path.join(root, 'host-home'), guestRuntime: runtime, probeVersion: async () => '0.177.1' });
  client = connectRaw(host.paths.socket); await waitConnected(client.socket); await hello(client, (await readFile(host.paths.token, 'utf8')).trim());
  let nextId = 1;
  const call = async (method: string, params: object): Promise<unknown> => {
    const id = ++nextId; client!.send({ id, method, params });
    for (;;) { const response = await client!.next(); if (response.id !== id) continue; if (response.error) throw new Error(JSON.stringify(response.error)); return response.result; }
  };
  const work = await createWork(project, { title: 'Synthetic status host' });
  const created = await call('guest.sessions.create', { projectPath: project, workId: work.work.id, provider: 'codex', label: 'Synthetic', prompt: '', role: null }) as { ref: SessionRef };
  const session = (await readMap(project, work.work.id)).sessions.find(item => item.id === created.ref.sessionId)!;
  expect(session.pid).toBeGreaterThan(0);
  expect(await call('guest.sessions.status', { ref: created.ref })).toMatchObject({ agent: { state: 'ready' } });

  const folder = path.join(await realpath(path.dirname(session.workspace!.path)), 'state', 'codex', 'sessions', '2026', '12', '17');
  const file = path.join(folder, `rollout-2026-12-17T10-00-00-${thread}.jsonl`);
  const row = (type: string, payload: Record<string, unknown>, ordinal: number) => JSON.stringify({ timestamp: '2026-12-17T10:00:00.000Z', ordinal, type, payload }) + '\n';
  await appendFile(file, row('event_msg', { type: 'item_completed', thread_id: thread, turn_id: 'turn-1',
    item: { type: 'UserMessage', id: 'u-1', content: [{ type: 'text', text: 'trigger network' }] } }, 1)
    + row('event_msg', { type: 'task_complete', turn_id: 'turn-1',
      error: { message: 'HOST_RAW_NETWORK_SECRET /private/host/copy', codex_error_info: { responseStreamConnectionFailed: { httpStatusCode: 502 } } } }, 2));
  await expect.poll(() => call('guest.sessions.status', { ref: created.ref }), { timeout: 10000 }).toMatchObject({
    agent: { state: 'ready', issue: 'network' },
  });
  const afterFailure = JSON.stringify(await call('guest.chat.request', { ref: created.ref, message: { type: 'chat.history', afterSeq: 0, limit: 100 } }));
  expect(afterFailure).not.toMatch(/HOST_RAW_NETWORK_SECRET|\/private\/host\/copy/);

  await appendFile(file, row('event_msg', { type: 'item_completed', thread_id: thread, turn_id: 'turn-2',
    item: { type: 'UserMessage', id: 'u-2', content: [{ type: 'text', text: 'retry manually' }] } }, 3)
    + row('event_msg', { type: 'task_complete', turn_id: 'turn-2', last_agent_message: 'manual-recovery-ok' }, 4));
  await expect.poll(() => call('guest.chat.request', { ref: created.ref, message: { type: 'chat.history', afterSeq: 0, limit: 100 } }), { timeout: 10000 })
    .toMatchObject({ messages: expect.arrayContaining([expect.objectContaining({ text: 'manual-recovery-ok' })]) });
  expect(await call('guest.sessions.status', { ref: created.ref })).toMatchObject({ agent: { state: 'ready' } });
  expect((await call('guest.sessions.status', { ref: created.ref }) as { agent?: { issue?: string } }).agent?.issue).toBeUndefined();

  process.kill(session.pid!, 'SIGKILL');
  await expect.poll(async () => (await readMap(project, work.work.id)).sessions.find(item => item.id === created.ref.sessionId)?.lifecycle, { timeout: 10000 }).toBe('sleeping');
  expect((await call('guest.sessions.status', { ref: created.ref }) as { agent?: { state?: string } }).agent?.state).not.toBe('ready');
}, 30000);
