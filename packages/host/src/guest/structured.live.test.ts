/** Installed Codex, isolated profile and synthetic API only. */
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir, userInfo } from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { buildRoleCatalog, closeWorkDb, createPendingSession, createWork, findRunnerBinary, planLaunch, PROVIDERS, readMap, resolveRoleChoice, updateMap } from '@parley/core';
import { fakeCodexLogin, labOutputs, labShell, labTools, startCodexLab, type CodexLab } from '../../test/codex-lab.js';
import { createHookServer } from '../hooks/hook-server.js';
import { prepareOwnSandboxRun, type OwnSandboxRun } from '../own-sandbox/run.js';
import { createGuestInteractiveRuntime } from './interactive.js';

describe.runIf(process.env.PARLEY_GUEST_CLI_LIVE === '1')('guest Codex app-server with synthetic API', () => {
  let root: string;
  let lab: CodexLab | undefined;
  let run: OwnSandboxRun | undefined;
  let hooks: ReturnType<typeof createHookServer> | undefined;
  afterEach(async () => { await run?.finish({ exitCode: 0 }); await hooks?.close(); await lab?.close(); closeWorkDb(); vi.unstubAllEnvs(); if (root) await rm(root, { recursive: true, force: true }); });
  it.each([true, false])('readOnly=%s: two turns, isolated tools and a public final', async readOnly => {
    root = await realpath(await mkdtemp(path.join(tmpdir(), 'guest-codex-live-')));
    const home = path.join(root, 'native-home');
    const projectPath = path.join(root, 'source');
    await mkdir(path.join(home, '.codex'), { recursive: true }); await mkdir(projectPath);
    await writeFile(path.join(home, '.codex', 'auth.json'), fakeCodexLogin(), { mode: 0o600 });
    vi.stubEnv('PARLEY_HOME', path.join(root, 'parley-home'));
    const work = await createWork(projectPath, { title: 'Synthetic Codex guest' });
    // Настоящее место копии: <project>/.parley/works/<work>/agent-copies/<copy>/<attempt>/clone. Запреты PROJECT,
    // PARLEY_STATE и `.parley/works` перекрывают ранний READ_ALLOW: корни для CLI открывает профиль точечно.
    const clone = path.join(projectPath, '.parley', 'works', work.work.id, 'agent-copies', 'guest-synthetic', '1', 'clone');
    await mkdir(clone, { recursive: true });
    await writeFile(path.join(clone, 'tracked.txt'), 'original');
    const sessionId = await createPendingSession(projectPath, work.work.id, { provider: 'codex', label: 'Synthetic', task: '',
      role: { source: 'builtin', name: readOnly ? 'planner' : 'executor' },
      workspace: { kind: 'clone', path: clone, branch: 'parley/guest/synthetic', sha: 'a'.repeat(40) } });
    await updateMap(projectPath, work.work.id, map => { map.sessions[0]!.guest = { state: 'prepared' }; map.sessions[0]!.guestLaunch = { version: 1, copyId: 'guest-synthetic', base: 'a'.repeat(40) }; });
    const session = (await readMap(projectPath, work.work.id)).sessions[0]!;
    const ref = { projectPath, workId: work.work.id, sessionId };
    lab = await startCodexLab(path.join(root, 'lab'));
    lab.script([labShell("printf changed > tracked.txt; printf SYNTHETIC_TOOL_DONE"), { text: 'SYNTHETIC_FIRST' }, { text: 'SYNTHETIC_SECOND' }], { main: request => labTools(request).length > 0 });
    const cli = await realpath(await findRunnerBinary('codex'));
    const events: Record<string, unknown>[] = [];
    const runtime = createGuestInteractiveRuntime({ home, readToken: async () => null, gate: { reaperReady: async () => true, probesBlock: async () => null },
      prepare: input => prepareOwnSandboxRun({ ...input, extraRead: [...(input.extraRead ?? []), ...input.adapter.readAllow(userInfo().homedir)], extraCa: lab!.ca, startProxy: lab!.startProxy }),
    });
    hooks = createHookServer({ log: { info() {}, warn() {}, error() {} } as never, onHook(request) {
      events.push(request.body); runtime.onHook(request.ref, request.body);
      request.respond(request.body.hook_event_name === 'PermissionRequest'
        ? { hookSpecificOutput: { hookEventName: 'PermissionRequest', decision: { behavior: 'allow' } } } : {});
    } });
    const hookUrl = await hooks.listen();
    const plan = await planLaunch(projectPath, work.work.id, session, { ownSandbox: true, hookUrl });
    const token = hooks.register(ref, plan.providerSessionId, 'codex', undefined, { journal: true, guest: true });
    run = await runtime.prepareLaunch({ ref, session, mode: 'launch', entry: PROVIDERS.codex, command: cli, args: plan.args,
      env: { ...plan.env, PARLEY_HOOK_TOKEN: token }, hookUrl, providerSessionId: plan.providerSessionId });
    await runtime.waitUntilReady(ref);
    for (let i = 0; i < 2; i++) {
      expect(await runtime.send!(ref, { id: 'synthetic-'+i, author: { kind: 'guest', name: 'Synthetic' }, text: 'SYNTHETIC_TURN_'+i, attachmentIds: [] })).toBe('submitted');
      await expect.poll(() => events.filter(event => event.hook_event_name === 'Stop').length, { timeout: 30000 }).toBe(i + 1);
    }
    expect(events.filter(event => event.hook_event_name === 'Stop').map(event => event.last_assistant_message)).toEqual(['SYNTHETIC_FIRST', 'SYNTHETIC_SECOND']);
    expect(await readFile(path.join(clone, 'tracked.txt'), 'utf8'), labOutputs(lab.requests)).toBe(readOnly ? 'original' : 'changed');
    if (readOnly) expect(labOutputs(lab.requests)).toMatch(/not permitted|denied|read.only/i);
    expect(resolveRoleChoice(buildRoleCatalog(), { roleId: readOnly ? 'builtin:planner' : 'builtin:executor', provider: 'codex' }).readOnly).toBe(readOnly);
  }, 60000);
});
