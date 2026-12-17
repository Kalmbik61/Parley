import { execFile } from 'node:child_process';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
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

it.each(['codex', 'kimi', 'qwen', 'grok'] as const)('%s: Host preserves the provider and resolves owner permission through the structured child', async provider => {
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
