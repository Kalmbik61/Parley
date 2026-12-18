/** Installed ACP CLIs against local synthetic model/auth services; the person's profiles are never opened. */
import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir, userInfo } from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { closeWorkDb, createPendingSession, createWork, findRunnerBinary, planLaunch, PROVIDERS, readMap, updateMap } from '@parley/core';
import { startKimiLab, type KimiLab } from '../../test/kimi-lab.js';
import { qwenLogin, startQwenLab, type QwenLab } from '../../test/qwen-lab.js';
import { createHeldLogins, type HeldLogins } from '../own-sandbox/held-login.js';
import { prepareOwnSandboxRun, type OwnSandboxRun } from '../own-sandbox/run.js';
import { createHookServer } from '../hooks/hook-server.js';
import { createGuestInteractiveRuntime } from './interactive.js';

describe.runIf(process.env.PARLEY_GUEST_CLI_LIVE === '1')('guest native ACP with synthetic services', () => {
  let root: string;
  let lab: KimiLab | QwenLab | undefined;
  let run: OwnSandboxRun | undefined;
  let hooks: ReturnType<typeof createHookServer> | undefined;
  let logins: HeldLogins | undefined;
  afterEach(async () => { await run?.finish({ exitCode: 0 }); logins?.stop(); await hooks?.close(); await lab?.close(); closeWorkDb(); vi.unstubAllEnvs(); if (root) await rm(root, { recursive: true, force: true }); });
  it.each(['kimi', 'qwen'] as const)('%s: two turns keep one isolated conversation and use only synthetic sign-in', async provider => {
    root = await realpath(await mkdtemp(path.join(tmpdir(), 'guest-acp-native-')));
    const home = path.join(root, 'native-home');
    const projectPath = path.join(root, 'source'), clone = path.join(root, 'attempt', 'clone');
    await mkdir(projectPath); await mkdir(clone, { recursive: true }); await mkdir(home);
    if (provider === 'kimi') {
      const service = await startKimiLab(path.join(root, 'lab')); lab = service;
      await mkdir(path.join(home, '.kimi-code', 'credentials'), { recursive: true });
      await writeFile(path.join(home, '.kimi-code', 'region'), 'mainland-cn');
      await writeFile(path.join(home, '.kimi-code', 'config.toml'), 'default_model = "lab-model"\n');
      await writeFile(path.join(home, '.kimi-code', 'credentials', 'kimi-code.json'), JSON.stringify(service.issue(3600)));
    } else {
      const service = await startQwenLab(path.join(root, 'lab')); lab = service;
      await mkdir(path.join(home, '.qwen'), { recursive: true });
      await writeFile(path.join(home, '.qwen', 'subscription_credentials.json'), qwenLogin(service.issue(3600)));
    }
    lab.script(Array.from({ length: 12 }, () => async () => ({ text: JSON.stringify(lab!.requests.at(-1)?.messages ?? []).includes('SYNTHETIC_TURN_1')
      ? 'SYNTHETIC_SECOND' : 'SYNTHETIC_FIRST' })));
    vi.stubEnv('PARLEY_HOME', path.join(root, 'parley-home'));
    const work = await createWork(projectPath, { title: 'Synthetic ACP guest' });
    const sessionId = await createPendingSession(projectPath, work.work.id, { provider, label: 'Synthetic', task: '',
      workspace: { kind: 'clone', path: clone, branch: 'parley/guest/synthetic', sha: 'a'.repeat(40) } });
    await updateMap(projectPath, work.work.id, map => { map.sessions[0]!.guest = { state: 'prepared' }; map.sessions[0]!.guestLaunch = { version: 1, copyId: 'guest-synthetic', base: 'a'.repeat(40) }; });
    const session = (await readMap(projectPath, work.work.id)).sessions[0]!;
    const ref = { projectPath, workId: work.work.id, sessionId };
    const events: Record<string, unknown>[] = [];
    const log = { info() {}, warn() {}, error() {} } as never;
    logins = createHeldLogins({ root: path.join(root, 'held'), context: { home, env: { PATH: process.env.PATH } }, log });
    const runtime = createGuestInteractiveRuntime({ home, logins, readToken: async () => null, gate: { reaperReady: async () => true, probesBlock: async () => null },
      prepare: input => prepareOwnSandboxRun({ ...input, inherited: { PATH: process.env.PATH }, extraRead: [...(input.extraRead ?? []), ...input.adapter.readAllow(userInfo().homedir)], extraCa: lab!.ca, startProxy: lab!.startProxy }),
    });
    hooks = createHookServer({ log, onHook(request) { events.push(request.body); runtime.onHook(request.ref, request.body); request.respond({}); } });
    const hookUrl = await hooks.listen();
    const plan = await planLaunch(projectPath, work.work.id, session, { ownSandbox: true, hookUrl });
    const token = hooks.register(ref, plan.providerSessionId, provider, undefined, { journal: true, guest: true });
    run = await runtime.prepareLaunch({ ref, session, mode: 'launch', entry: PROVIDERS[provider], command: await realpath(await findRunnerBinary(provider)), args: plan.args,
      env: { ...plan.env, PARLEY_HOOK_TOKEN: token }, hookUrl, providerSessionId: plan.providerSessionId });
    await runtime.waitUntilReady(ref);
    for (let i = 0; i < 2; i++) {
      expect(await runtime.send!(ref, { id: 'synthetic-'+i, author: { kind: 'guest', name: 'Synthetic' }, text: 'SYNTHETIC_TURN_'+i, attachmentIds: [] })).toBe('submitted');
      await expect.poll(() => events.filter(event => event.hook_event_name === 'Stop').length, { timeout: 30000 }).toBe(i + 1);
    }
    expect(events.filter(event => event.hook_event_name === 'Stop').map(event => event.last_assistant_message)).toEqual(['SYNTHETIC_FIRST', 'SYNTHETIC_SECOND']);
    expect(lab.requests.length).toBeGreaterThanOrEqual(2);
    expect(new Set(lab.tokens).size).toBe(1);
  }, 60000);
});
