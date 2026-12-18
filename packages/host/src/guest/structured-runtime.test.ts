import { mkdtemp, mkdir, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';
import { closeWorkDb, createPendingSession, createWork, planLaunch, PROVIDERS, readMap, updateMap } from '@parley/core';
import { guestCliFixture } from '../../test/guest-cli.js';
import { createHookServer } from '../hooks/hook-server.js';
import type { OwnSandboxRunInput } from '../own-sandbox/run.js';
import { createGuestInteractiveRuntime } from './interactive.js';
import { openCodeCliFixture } from '../../test/opencode-cli.js';

let root: string;
afterEach(async () => { closeWorkDb(); vi.unstubAllEnvs(); if (root) await rm(root, { recursive: true, force: true }); });
vi.mock('node:fs/promises', async original => {
  const actual = await original<typeof import('node:fs/promises')>();
  return { ...actual, lstat: vi.fn((file: string) => file === '/private/etc/ssl/openssl.cnf' ? Promise.resolve({ isFile: () => true }) : actual.lstat(file)),
    realpath: vi.fn((file: string) => file === '/private/etc/ssl/openssl.cnf' ? Promise.resolve(file) : actual.realpath(file)) };
});

it.each(['kimi', 'qwen', 'opencode', 'grok', 'opencode-invalid'] as const)('%s: selection → launch → authenticated prompt/answer, without a Claude token or terminal publication', async scenario => {
  const provider = scenario === 'opencode-invalid' ? 'opencode' : scenario;
  root = await realpath(await mkdtemp(path.join(tmpdir(), 'guest-runtime-matrix-')));
  vi.stubEnv('PARLEY_HOME', path.join(root, 'parley-home'));
  const projectPath = path.join(root, 'source');
  const clone = path.join(root, 'attempt', 'clone');
  await mkdir(projectPath); await mkdir(clone, { recursive: true });
  const cli = path.join(root, provider === 'opencode' ? 'cli.mjs' : 'cli.cjs');
  await writeFile(cli, guestCliFixture);
  const work = await createWork(projectPath, { title: 'Synthetic runtime' });
  const sessionId = await createPendingSession(projectPath, work.work.id, { provider, label: 'Synthetic', task: '',
    ...(provider === 'opencode' ? { model: 'openai/test-model' } : {}),
    workspace: { kind: 'clone', path: clone, branch: 'parley/guest/synthetic', sha: 'a'.repeat(40) } });
  await updateMap(projectPath, work.work.id, map => { map.sessions[0]!.guest = { state: 'prepared' }; map.sessions[0]!.guestLaunch = { version: 1, copyId: 'guest-synthetic', base: 'a'.repeat(40) }; });
  const session = (await readMap(projectPath, work.work.id)).sessions[0]!;
  const ref = { projectPath, workId: work.work.id, sessionId };
  const events: Record<string, unknown>[] = [];
  const readToken = vi.fn(async () => null);
  const finish = vi.fn(async () => null);
  let prepared: OwnSandboxRunInput | undefined;
  const runtime = createGuestInteractiveRuntime({ home: path.join(root, 'native-home'), readToken, gate: { reaperReady: async () => true, probesBlock: async () => null },
    sandboxProblem: async () => null,
    prepare: async input => {
      prepared = input;
      if (provider === 'opencode') {
        await writeFile(cli, openCodeCliFixture(input.guest!.openCodePort!, false, 'openai'));
        const auth = path.join(path.dirname(clone), 'state', 'data', 'opencode');
        await mkdir(auth, { recursive: true });
        await writeFile(path.join(auth, 'auth.json'), '{"openai":{"type":"api","key":"fixture-key"}}');
      }
      return { command: process.execPath, args: [cli, provider], cwd: clone,
      env: provider === 'opencode' && scenario !== 'opencode-invalid' ? { OPENCODE_PASSWORD: input.planEnv.OPENCODE_PASSWORD } : {}, runService: undefined as never,
      attempt: path.dirname(clone), state: path.join(path.dirname(clone), 'state'), proxy: {} as never, finish }; },
  });
  const hooks = createHookServer({ log: { warn() {}, info() {}, error() {} } as never, onHook(request) {
    events.push(request.body); runtime.onHook(request.ref, request.body); request.respond({});
  } });
  let run: Awaited<ReturnType<typeof runtime.prepareLaunch>> | undefined;
  try {
    const hookUrl = await hooks.listen();
    const plan = await planLaunch(projectPath, work.work.id, session, { ownSandbox: true, hookUrl });
    const hookToken = hooks.register(ref, plan.providerSessionId, provider, undefined, { journal: true, guest: true });
    const starting = runtime.prepareLaunch({ ref, session, mode: 'launch', entry: PROVIDERS[provider], command: process.execPath, args: plan.args,
      env: { ...plan.env, PARLEY_HOOK_TOKEN: hookToken }, hookUrl, providerSessionId: plan.providerSessionId });
    if (scenario === 'opencode-invalid') {
      await expect(starting).rejects.toThrow('password was not isolated');
      expect(finish).toHaveBeenCalledTimes(1);
      expect(finish).toHaveBeenCalledWith({ exitCode: 1 });
      expect(runtime.hasRun(ref)).toBe(false);
      return;
    }
    run = await starting;
    expect(run.process?.pid).toBeGreaterThan(0);
    expect(run.process?.headless).toBe(true);
    expect(prepared!.headless).toBe(true);
    expect(prepared!.planEnv.PARLEY_HOOK_TOKEN).toBeUndefined();
    expect(readToken).not.toHaveBeenCalled();
    if (provider === 'opencode') {
      expect(prepared!.guest!.openCodePort).toBeGreaterThanOrEqual(1024);
      expect(prepared!.args).toEqual(['serve', '--stdio', '--hostname', '127.0.0.1', '--port', String(prepared!.guest!.openCodePort)]);
      expect(prepared!.adapter.secretEnv).toContain('OPENCODE_PASSWORD');
    }
    await runtime.waitUntilReady(ref);
    expect(runtime.agentStatus?.(ref)).toEqual({ state: 'ready' });
    for (let i = 0; i < 2; i++) {
      expect(await runtime.send!(ref, { id: 'synthetic-'+i, author: { kind: 'guest', name: 'Synthetic' }, text: 'SYNTHETIC_REPLY_'+i, attachmentIds: [] })).toBe('submitted');
      await expect.poll(() => events.filter(event => event.hook_event_name === 'Stop').length).toBe(i + 1);
    }
    const terminal = vi.fn(); run.process!.onData(terminal);
    expect(terminal).not.toHaveBeenCalled();
    expect(events.filter(event => event.hook_event_name === 'Stop').map(event => event.last_assistant_message).join('\n')).not.toMatch(/HIDDEN_THOUGHT|FOREIGN/);
    expect(events.every(event => event.session_id === plan.providerSessionId)).toBe(true);
    await run.finish({ exitCode: 0 });
    expect(runtime.agentStatus?.(ref)).toBeUndefined();
  } finally { await run?.finish({ exitCode: 0 }); await hooks.close(); }
});
