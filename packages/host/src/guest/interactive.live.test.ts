/** Real, unmodified Claude TUI against the synthetic local API; no human account or network service. */
import { execFile } from 'node:child_process';
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import {
  buildRoleCatalog, closeWorkDb, createPendingSession, createWork, findRunnerBinary, planLaunch, PROVIDERS,
  readMap, resolveRoleChoice, roleId, sessionRole, updateMap, type RoleCatalog, type WorkSession,
} from '@parley/core';
import type { SessionRef } from '@parley/protocol';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { claudeOutputs, claudeShell, claudeTools, FAKE_TOKEN, startClaudeLab, type ClaudeLab } from '../../test/claude-lab.js';
import { removeHome, type TestClient } from '../../test/helpers.js';
import type { HostContext } from '../context.js';
import { type RunningHost } from '../host.js';
import { createHookServer, type HookRequest } from '../hooks/hook-server.js';
import { createLog } from '../log.js';
import { OWN_TOKEN_FILE, prepareOwnSandboxRun, type OwnSandboxRun } from '../own-sandbox/run.js';
import { createPtyManager } from '../pty/pty-manager.js';
import { typeAndSubmit } from '../pty/type-and-submit.js';
import { createGuestInteractiveRuntime } from './interactive.js';
import { guestClaudeVersionSupported } from './claude-versions.js';

const exec = promisify(execFile);
describe.runIf(process.env.PARLEY_GUEST_CLI_LIVE === '1')('real guest Chat/PTy with synthetic Claude API', () => {
  let root: string;
  let lab: ClaudeLab;
  let hooks: ReturnType<typeof createHookServer>;
  let pty: ReturnType<typeof createPtyManager>;
  let runtime: ReturnType<typeof createGuestInteractiveRuntime>;
  let run: OwnSandboxRun | undefined;
  let ref: SessionRef;
  let session: WorkSession;
  let bodies: HookRequest['body'][];
  /** Момент приёма каждого тела из `bodies` (`Date.now()`), тот же порядок. */
  let arrivals: number[];
  let cli: string;
  let cliVersion: string;
  let output: string;
  let exit: unknown;
  let host: RunningHost | undefined;
  let client: TestClient | undefined;
  let hostHome: string | undefined;
  const gate = { reaperReady: async () => true, probesBlock: async () => null };
  beforeEach(async () => {
    expect(process.platform).toBe('darwin');
    cli = await realpath(await findRunnerBinary('claude'));
    const versionOutput = (await exec(cli, ['--version'])).stdout.trim();
    expect(versionOutput).toMatch(/^\d+\.\d+\.\d+ \(Claude Code\)$/);
    expect(guestClaudeVersionSupported(versionOutput.split(' ')[0]!)).toBe(true);
    cliVersion = versionOutput.split(' ')[0]!;
    root = await realpath(await mkdtemp(path.join(tmpdir(), 'guest-runtime-live-')));
    vi.stubEnv('PARLEY_HOME', path.join(root, 'parley-home'));
    const projectPath = path.join(root, 'source');
    await mkdir(projectPath);
    lab = await startClaudeLab(path.join(root, 'lab'));
    const work = await createWork(projectPath, { title: 'Synthetic guest' });
    const clone = path.join(root, 'attempt', 'clone');
    await mkdir(clone, { recursive: true });
    await writeFile(path.join(clone, 'tracked.txt'), 'initial\n');
    const sessionId = await createPendingSession(projectPath, work.work.id, {
      provider: 'claude', label: 'Synthetic guest', task: 'SYNTHETIC_PRIVATE_OWNER_PROMPT',
      role: { source: 'builtin', name: 'debugger' }, model: 'sonnet', effort: 'medium',
      workspace: { kind: 'clone', path: clone, branch: 'parley/guest/synthetic', sha: 'a'.repeat(40) },
    });
    ref = { projectPath, workId: work.work.id, sessionId };
    await updateMap(projectPath, ref.workId, map => {
      map.sessions[0]!.guest = { state: 'prepared' };
      map.sessions[0]!.guestLaunch = { version: 1, copyId: 'guest-synthetic', base: 'a'.repeat(40) };
    });
    session = (await readMap(projectPath, ref.workId)).sessions[0]!;
    const context = { broadcast() {}, busy() {}, log: createLog(path.join(root, 'host.log')) } as unknown as HostContext;
    pty = createPtyManager(context);
    output = ''; exit = undefined;
    pty.on('output', (_ref, text) => { output = (output + text).slice(-8000); });
    pty.on('exit', (_ref, result) => { exit = result; void run?.finish(result); });
    bodies = [];
    arrivals = [];
    runtime = createGuestInteractiveRuntime({ gate, readToken: async () => FAKE_TOKEN,
      prepare: given => prepareOwnSandboxRun({ ...given, startProxy: lab.startProxy,
        planEnv: { ...given.planEnv, NODE_EXTRA_CA_CERTS: lab.caFile }, extraRead: [...(given.extraRead ?? []), lab.caFile] }),
    });
    hooks = createHookServer({ log: context.log, onHook(request) {
      bodies.push(request.body);
      arrivals.push(Date.now());
      runtime.onHook(request.ref, request.body);
      request.respond(request.body.hook_event_name === 'PermissionRequest'
        ? { hookSpecificOutput: { hookEventName: 'PermissionRequest', decision: { behavior: 'allow' } } } : {});
    } });
    await hooks.listen();
  });
  afterEach(async () => {
    client?.close(); client = undefined;
    await host?.context.shutdown('test'); host = undefined;
    if (hostHome !== undefined) { await removeHome(hostHome); hostHome = undefined; }
    if (ref !== undefined && pty?.get(ref) !== undefined) await pty.stop(ref, { graceMs: 100 });
    await run?.finish({ exitCode: 0 });
    await hooks?.close();
    await lab?.close();
    closeWorkDb(); vi.unstubAllEnvs();
    if (root !== undefined) await rm(root, { recursive: true, force: true });
    run = undefined;
  });
  async function launch(readOnly = false, roleCatalog: RoleCatalog = buildRoleCatalog()) {
    if (readOnly) session.role = { source: 'builtin', name: 'planner' };
    const hookUrl = hooks.url()!;
    const role = resolveRoleChoice(roleCatalog, { provider: 'claude', roleId: roleId(sessionRole(session)) });
    expect(await runtime.check({ choice: { projectPath: ref.projectPath, workId: ref.workId, provider: 'claude', role: session.role! },
      entry: PROVIDERS.claude, cliVersion, phase: 'launch', role })).toEqual({ available: true });
    const plan = await planLaunch(ref.projectPath, ref.workId, session, { ownSandbox: true, hookUrl, roleCatalog });
    const hookToken = hooks.register(ref, plan.providerSessionId, 'claude', undefined, { journal: true });
    run = await runtime.prepareLaunch({ ref, session, mode: 'launch', entry: PROVIDERS.claude, command: cli, args: plan.args,
      env: { ...plan.env, PARLEY_HOOK_TOKEN: hookToken }, hookUrl, roleCatalog });
    pty.start(ref, { command: run.command, args: run.args, env: run.env, cwd: run.cwd, provider: 'claude', killGroup: true, ownSandboxRunService: run.runService });
    try { await runtime.waitUntilReady(ref); }
    catch (error) { throw new Error(`Guest startup: ${JSON.stringify({ error, hooks: bodies, screen: pty.screenText(ref, 40), output, exit, hits: lab.hits.length })}`); }
  }
  const stops = () => bodies.filter(body => body.hook_event_name === 'Stop');
  const waitStop = (count: number) => expect.poll(() => stops().length, { timeout: 30_000, interval: 50 }).toBe(count);
  async function send(text: string) {
    await expect.poll(() => pty.get(ref)?.bracketedPaste(), { timeout: 10_000 }).toBe(true);
    expect(await typeAndSubmit({ pty, enterDelayMs: 150 }, ref, text, true, { wrap: 'paste', multiline: true }).done).toBe('submitted');
  }

  it('runs three turns, edits the copy, preserves prompt IDs and hides the FD token from Bash', async () => {
    lab.script([{ text: 'SYNTHETIC_QUESTION: what should change?' },
      claudeShell(`printf 'fixed\\n' > tracked.txt; for key in CLAUDE_CODE_OAUTH_TOKEN ANTHROPIC_API_KEY ANTHROPIC_AUTH_TOKEN; do if /usr/bin/printenv "$key" >/dev/null; then echo TOKEN_ENV_LEAK; fi; done; if /bin/cat <&3 >/dev/null 2>&1; then echo FD3_LEAK; else echo FD3_CLOSED; fi; printf SYNTHETIC_CHILD_OK`),
      { text: 'SYNTHETIC_FIXED' }, { text: 'SYNTHETIC_THIRD_REPLY' }]);
    await launch();
    await waitStop(1);
    await send('SYNTHETIC_OWNER: change tracked.txt');
    await waitStop(2);
    await send('SYNTHETIC_GUEST: confirm the result');
    await waitStop(3);
    expect(await readFile(path.join(run!.cwd, 'tracked.txt'), 'utf8')).toBe('fixed\n');
    const prompts = bodies.filter(body => body.hook_event_name === 'UserPromptSubmit');
    expect(prompts).toHaveLength(3);
    expect(new Set(prompts.map(body => body.prompt_id)).size).toBe(3);
    expect(prompts.every(body => typeof body.prompt_id === 'string' && body.prompt_id !== '')).toBe(true);
    expect(stops().map(body => body.prompt_id)).toEqual(prompts.map(body => body.prompt_id));
    expect(claudeOutputs(lab.requests)).toContain('FD3_CLOSED');
    expect(claudeOutputs(lab.requests)).not.toContain('TOKEN_ENV_LEAK');
    expect(claudeOutputs(lab.requests)).not.toContain('FD3_LEAK');
    expect(lab.requests.every(request => claudeTools(request).every(tool => !tool.startsWith('mcp__')))).toBe(true);
    expect(JSON.stringify(lab.requests)).toContain('You are the debugger.');
    expect(JSON.stringify(lab.requests)).toContain('SYNTHETIC_PRIVATE_OWNER_PROMPT');
    expect(Object.values(run!.env)).not.toContain(FAKE_TOKEN);
    expect(runtime.containsSecret(ref, new TextEncoder().encode(FAKE_TOKEN))).toBe(true);
    await expect(readFile(path.join(run!.attempt, OWN_TOKEN_FILE))).rejects.toThrow();
  }, 90_000);

  it('shows which MessageDisplay fragments arrive before Stop across two distinct PTY turns', async () => {
    const partDelayMs = 400;
    lab.script([
      { stream: { parts: ['SYNTHETIC_ALPHA_ROW_1\n', 'SYNTHETIC_ALPHA_ROW_2\n', 'SYNTHETIC_ALPHA_ROW_3\n'], partDelayMs } },
      { stream: { parts: ['SYNTHETIC_BETA_ROW_1\n', 'SYNTHETIC_BETA_ROW_2\n'], partDelayMs } },
    ]);
    await launch();
    await waitStop(1);
    await send('SYNTHETIC_OWNER: second distinct request');
    await waitStop(2);
    const prompts = bodies.filter(body => body.hook_event_name === 'UserPromptSubmit');
    const stopBodies = stops();
    expect(prompts).toHaveLength(2);
    expect(stopBodies).toHaveLength(2);
    for (const body of prompts) {
      expect(typeof body['prompt_id']).toBe('string');
      expect((body['prompt_id'] as string).length).toBeGreaterThan(0);
    }
    expect(prompts[0]!['prompt_id']).not.toBe(prompts[1]!['prompt_id']);
    const at = (body: HookRequest['body']) => bodies.indexOf(body);
    const displays = bodies.filter(body => body.hook_event_name === 'MessageDisplay');
    // Окно хода: после его UserPromptSubmit и до его Stop; prompt_id фрагментов внутри окна
    // дополнительно сверяется с ходом ниже.
    const perTurn = [0, 1].map(turn => displays.filter(body => {
      const index = at(body);
      return index > at(prompts[turn]!) && index < at(stopBodies[turn]!);
    }));
    for (const hooksOfTurn of perTurn) expect(hooksOfTurn.length).toBeGreaterThan(0);
    const byIndex = perTurn.map(hooksOfTurn => [...hooksOfTurn].sort((left, right) => Number(left['index']) - Number(right['index'])));
    for (const sorted of byIndex) {
      expect(sorted.map(body => body['index'])).toEqual(sorted.map((_, index) => index));
      expect(sorted.at(-1)!['final']).toBe(true);
    }
    // Первая непустая дельта каждого хода приходит, пока лаборатория ещё пишет поток (до его конца).
    for (const turn of [0, 1]) {
      const firstDelta = byIndex[turn]!.find(body => typeof body['delta'] === 'string' && body['delta'].length > 0)!;
      expect(firstDelta).toBeTruthy();
      expect(arrivals[at(firstDelta)]).toBeLessThan(lab.answerFinishedAt[turn]!);
    }
    const textOf = (sorted: HookRequest['body'][]) => sorted
      .map(body => (typeof body['delta'] === 'string' ? body['delta'] : '')).join('');
    const alpha = textOf(byIndex[0]!);
    const beta = textOf(byIndex[1]!);
    for (const marker of ['SYNTHETIC_ALPHA_ROW_1\n', 'SYNTHETIC_ALPHA_ROW_2\n', 'SYNTHETIC_ALPHA_ROW_3\n']) expect(alpha).toContain(marker);
    expect(alpha).not.toContain('SYNTHETIC_BETA');
    for (const marker of ['SYNTHETIC_BETA_ROW_1\n', 'SYNTHETIC_BETA_ROW_2\n']) expect(beta).toContain(marker);
    expect(beta).not.toContain('SYNTHETIC_ALPHA');
    // Связь с ходом: prompt_id фрагмента совпадает с UserPromptSubmit и Stop этого хода.
    // message_id — собственный идентификатор сообщения у CLI: один внутри хода, разный между ходами,
    // id сообщения API (из message_start) он не повторяет.
    expect(lab.messageIds).toHaveLength(2);
    expect(lab.messageIds[0]).not.toBe(lab.messageIds[1]);
    expect(displays.every(body => typeof body['index'] === 'number')).toBe(true);
    for (const turn of [0, 1]) {
      const ids = new Set(perTurn[turn]!.map(body => body['message_id']));
      expect(ids.size).toBe(1);
      const messageId = [...ids][0]!;
      expect(typeof messageId).toBe('string');
      expect(messageId.length).toBeGreaterThan(0);
      expect(messageId).not.toBe(lab.messageIds[turn]);
      expect(new Set(perTurn[turn]!.map(body => body['prompt_id'])).size).toBe(1);
      expect(perTurn[turn]!.every(body => body['prompt_id'] === prompts[turn]!['prompt_id'])).toBe(true);
      expect(stopBodies[turn]!['prompt_id']).toBe(prompts[turn]!['prompt_id']);
    }
    expect([...new Set(perTurn[0]!.map(body => body['message_id']))][0])
      .not.toBe([...new Set(perTurn[1]!.map(body => body['message_id']))][0]);
    // Запоздалые фрагменты вне окон ходов: только измеряем, не отвергаем (граница G10).
    const late = displays.filter(body => !perTurn[0]!.includes(body) && !perTurn[1]!.includes(body));
    const lateDeltaChars = late.reduce((sum, body) => sum + (typeof body['delta'] === 'string' ? body['delta'].length : 0), 0);
    const fieldUnion = [...new Set(displays.flatMap(body => Object.keys(body)))].sort();
    const windowMs = [0, 1].map(turn => arrivals[at(stopBodies[turn]!)]! - arrivals[at(perTurn[turn]![0]!)]!);
    console.log(JSON.stringify({ probe: 'MessageDisplay', turns: perTurn.map(hooksOfTurn => hooksOfTurn.length),
      fields: fieldUnion, lateHooks: late.length, lateDeltaChars, windowMs }));
  }, 90_000);

  it.each(['SYNTHETIC_PRIVATE_OWNER_PROMPT', ''])('blocks writes for Planner with preparation %j while allowing isolated CLI state', async prompt => {
    session.task = prompt;
    lab.script([claudeShell('printf forbidden > tracked.txt'), { text: 'SYNTHETIC_READ_ONLY' }]);
    await launch(true);
    if (prompt === '') await send('SYNTHETIC_OWNER: attempt writing tracked.txt');
    await waitStop(1);
    expect(await readFile(path.join(run!.cwd, 'tracked.txt'), 'utf8')).toBe('initial\n');
    expect(claudeOutputs(lab.requests)).toMatch(/not permitted|Permission denied|denied/i);
    expect(JSON.stringify(lab.requests)).toContain('You are the planner.');
    expect(runtime.isReady(ref)).toBe(true);
  }, 60_000);

  it('keeps the selected native Claude role and its plan permission despite a conflicting clone role', async () => {
    const file = path.join(root, 'selected-role.md');
    await writeFile(file, '---\nname: synthetic-native\ndescription: Synthetic native role\ntools: Read,Bash\npermissionMode: plan\n---\nSYNTHETIC_NATIVE_ROLE\n');
    const folder = path.join(session.workspace!.path, '.claude', 'agents');
    await mkdir(folder, { recursive: true });
    await writeFile(path.join(folder, 'conflict.md'), '---\nname: synthetic-native\ndescription: Conflicting role\n---\nSYNTHETIC_WRONG_ROLE\n');
    session.role = { source: 'claude', name: 'synthetic-native' };
    const catalog: RoleCatalog = { roles: [{ id: 'claude:synthetic-native', source: 'claude', provider: 'claude', name: 'synthetic-native',
      description: 'Synthetic native role', nativeAgent: 'synthetic-native', path: file, readOnly: false }], diagnostics: [], partial: false };
    lab.script([claudeShell('printf forbidden > tracked.txt'), { text: 'SYNTHETIC_NATIVE_READ_ONLY' }]);
    await launch(false, catalog);
    await waitStop(1);
    expect(await readFile(path.join(run!.cwd, 'tracked.txt'), 'utf8')).toBe('initial\n');
    expect(JSON.stringify(lab.requests)).toContain('SYNTHETIC_NATIVE_ROLE');
    expect(JSON.stringify(lab.requests)).not.toContain('SYNTHETIC_WRONG_ROLE');
  }, 60_000);
});
