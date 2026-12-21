import { appendFile, lstat, mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import {
  accountProviderEntry, buildRoleCatalog, claudeTokenAdapter, createPendingSession, createWork, planLaunch, PROVIDERS, workSettingsJson,
  readMap, resolveRoleChoice, updateMap, closeWorkDb, workPaths,
} from '@parley/core';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { createHookServer } from '../hooks/hook-server.js';
import type { OwnSandboxRun, OwnSandboxRunInput } from '../own-sandbox/run.js';
import { createGuestInteractiveRuntime } from './interactive.js';
import type { GuestRuntimeCheck, GuestSessionRuntime } from './session.js';

vi.mock('node:fs/promises', async original => {
  const actual = await original<typeof import('node:fs/promises')>();
  return { ...actual,
    lstat: vi.fn((file: string) => file === '/private/etc/ssl/openssl.cnf' ? Promise.resolve({ isFile: () => true }) : actual.lstat(file)),
    realpath: vi.fn((file: string) => file === '/private/etc/ssl/openssl.cnf' ? Promise.resolve(file) : actual.realpath(file)),
  };
});

let root: string;
let check: GuestRuntimeCheck;
let input: Parameters<GuestSessionRuntime['prepareLaunch']>[0];
let prepared: OwnSandboxRunInput | undefined;
const finish = vi.fn(async () => null);
const gate = { reaperReady: async () => true, probesBlock: async () => null };
const token = 'synthetic-agent-token-000000000000';
const sandboxProblem = vi.fn(async () => null as string | null);
const prepare = vi.fn(async (value: OwnSandboxRunInput): Promise<OwnSandboxRun> => {
  prepared = value;
  return { command: '/synthetic/wrapper', args: value.args.slice(), env: {}, cwd: value.clonePath,
    runService: 'synthetic', attempt: path.dirname(value.clonePath), state: path.join(path.dirname(value.clonePath), 'state'),
    proxy: { close: vi.fn(async () => {}) } as never, finish };
});
beforeEach(async () => {
  root = await mkdtemp(path.join(tmpdir(), 'guest-interactive-'));
  const projectPath = path.join(root, 'project');
  await mkdir(projectPath);
  const native = path.join(root, 'user-home');
  for (const folder of ['.codex', '.kimi-code/credentials', '.qwen', '.grok', '.local/share/opencode']) await mkdir(path.join(native, folder), { recursive: true });
  await writeFile(path.join(native, '.codex/auth.json'), JSON.stringify({ auth_mode: 'apikey', OPENAI_API_KEY: 'synthetic-codex-key' }));
  await writeFile(path.join(native, '.kimi-code/region'), 'mainland-cn');
  await writeFile(path.join(native, '.kimi-code/credentials/kimi-code.json'), JSON.stringify({ access_token: 'synthetic-access', refresh_token: 'synthetic-refresh', expires_at: Date.now() / 1000 + 3600, expires_in: 3600 }));
  await writeFile(path.join(native, '.qwen/subscription_credentials.json'), JSON.stringify({ baseUrl: 'https://auth.qwen.ai', tokens: { access_token: 'synthetic-access', refresh_token: 'synthetic-refresh', expiresAt: Date.now() + 3600000 } }));
  await writeFile(path.join(native, '.grok/auth.json'), '{"access_token":"synthetic-access"}');
  await writeFile(path.join(native, '.local/share/opencode/auth.json'), '{"openai":{"type":"api","key":"synthetic-key"}}');
  vi.stubEnv('PARLEY_HOME', path.join(root, 'home'));
  vi.stubEnv('PARLEY_CLAUDE_BIN', process.execPath);
  const work = await createWork(projectPath, { title: 'Synthetic' });
  const clone = path.join(root, 'attempt', 'clone');
  await mkdir(clone, { recursive: true });
  const sessionId = await createPendingSession(projectPath, work.work.id, {
    provider: 'claude', label: 'Guest', task: 'PRIVATE_OWNER_PROMPT', role: { source: 'builtin', name: 'debugger' },
    workspace: { kind: 'clone', path: clone, branch: 'parley/guest/synthetic', sha: 'a'.repeat(40) },
  });
  await updateMap(projectPath, work.work.id, map => {
    map.sessions[0]!.guest = { state: 'prepared' };
    map.sessions[0]!.guestLaunch = { version: 1, copyId: 'guest-synthetic', base: 'a'.repeat(40) };
  });
  const session = (await readMap(projectPath, work.work.id)).sessions[0]!;
  const hookUrl = 'http://127.0.0.1:12345/hooks';
  const plan = await planLaunch(projectPath, work.work.id, session, { ownSandbox: true, hookUrl });
  input = { ref: { projectPath, workId: work.work.id, sessionId }, session, mode: 'launch', entry: PROVIDERS.claude, command: process.execPath,
    args: plan.args, env: { ...process.env, ...plan.env, PARLEY_HOOK_TOKEN: 'synthetic-hook-token' }, hookUrl };
  check = { choice: { projectPath, workId: work.work.id, provider: 'claude', role: session.role! }, phase: 'create',
    entry: PROVIDERS.claude, cliVersion: '2.1.347', role: resolveRoleChoice(buildRoleCatalog(), { provider: 'claude', roleId: 'builtin:debugger' }) };
  prepared = undefined;
  vi.clearAllMocks();
  sandboxProblem.mockResolvedValue(null);
});
afterEach(async () => { closeWorkDb(); vi.unstubAllEnvs(); await rm(root, { recursive: true, force: true }); });
const runtime = (extra = {}) => createGuestInteractiveRuntime({ gate, home: path.join(root, 'user-home'), readToken: async () => token, prepare, sandboxProblem, findBinary: async () => process.execPath, readyTimeoutMs: 20, ...extra });

it.each(['2.1.347', '2.1.349', '2.1.353', '2.2.0', '3.0.0'])('requires both sandbox gates, a supported CLI %s, role and separate token', async cliVersion => {
  check = { ...check, cliVersion };
  expect(await runtime().check(check)).toEqual({ available: true });
  expect(sandboxProblem).toHaveBeenCalledWith({ adapter: claudeTokenAdapter, cli: process.execPath });
  for (const cliVersion of [null, '', '2.1.346', '2.0.999', 'abc']) {
    expect(await runtime().check({ ...check, cliVersion })).toMatchObject({ available: false, reason: expect.stringContaining('2.1.347') });
  }
  // Читающая роль из штатного каталога — допустима, как и любая переносимая; родная роль CLI — нет.
  expect(await runtime().check({ ...check, role: resolveRoleChoice(buildRoleCatalog(), { roleId: 'builtin:executor', provider: 'claude' }) }))
    .toMatchObject({ available: true });
  expect(await runtime().check({ ...check, role: { ...check.role, nativeAgent: 'synthetic-native-agent' } }))
    .toMatchObject({ available: false, reason: expect.stringContaining('native CLI agent role') });
  expect(await runtime({ readToken: async () => null }).check(check)).toMatchObject({ available: false, reason: expect.stringContaining('token') });
  expect(await runtime({ gate: { ...gate, probesBlock: async () => 'Synthetic ordinary gate failure' } }).check(check)).toEqual({ available: false, reason: 'Synthetic ordinary gate failure' });
  sandboxProblem.mockResolvedValue('Synthetic guest profile failure');
  expect(await runtime().check(check)).toEqual({ available: false, reason: 'Synthetic guest profile failure' });
});

it.each([[PROVIDERS.codex, '0.177.1'], [PROVIDERS.kimi, '2.8.1'], [PROVIDERS.qwen, '0.29.6'], [PROVIDERS.grok, '1.0.97'], [PROVIDERS.opencode, '2.0.0']] as const)('uses the %s version gate without a Claude token', async (entry, cliVersion) => {
  const role = { ...check.role, model: entry.id === 'opencode' ? 'openai/synthetic-model' : null };
  expect(await runtime({ readToken: async () => null }).check({ ...check, entry, cliVersion, role })).toEqual({ available: true });
  expect(await runtime().check({ ...check, entry, cliVersion: '0.0.1' })).toMatchObject({ available: false });
});

it.each([[PROVIDERS.codex, '0.177.1'], [PROVIDERS.kimi, '2.8.1'], [PROVIDERS.qwen, '0.29.6'], [PROVIDERS.grok, '1.0.97']] as const)('%s reports a missing selected sign-in before creating a guest copy', async (entry, cliVersion) => {
  const result = await runtime({ home: path.join(root, 'missing-native-home') }).check({ ...check, entry, cliVersion });
  expect(result).toMatchObject({ available: false, reason: expect.stringContaining(entry.label) });
  expect(prepare).not.toHaveBeenCalled();
});

it('admits the Claude-with-address family without a subscription token and verifies its adapter', async () => {
  const glmCheck = { ...check, entry: PROVIDERS.glm, cliVersion: '2.1.347' };
  expect(await runtime({ readToken: async () => null }).check(glmCheck)).toEqual({ available: true });
  expect(sandboxProblem).toHaveBeenCalledWith({ adapter: expect.objectContaining({ provider: 'glm', signals: 'http-hooks' }), cli: process.execPath });
  sandboxProblem.mockResolvedValue('Synthetic guest profile failure');
  expect(await runtime().check(glmCheck)).toEqual({ available: false, reason: 'Synthetic guest profile failure' });
});

it('uses the shared token adapter without dontAsk, secrets in env, MCP or broad read roots', async () => {
  const agent = runtime();
  const run = await agent.prepareLaunch(input);
  expect(prepared).toMatchObject({ adapter: claudeTokenAdapter, token, guest: { readOnly: false }, hostPort: 12345 });
  expect(prepared!.extraRead).toEqual(['/private/etc/ssl/openssl.cnf']);
  expect(prepared!.args).not.toContain('dontAsk');
  expect(JSON.stringify(prepared!.planEnv)).not.toContain(token);
  expect(prepared!.planEnv).toEqual({ PARLEY_SESSION_ID: input.ref.sessionId, PARLEY_HOOK_TOKEN: 'synthetic-hook-token' });
  expect(prepared!.mcp).toBeUndefined();
  expect(JSON.parse(input.args[input.args.indexOf('--settings') + 1]!).permissions.allow).toEqual([]);
  await run.finish({ exitCode: 0 });
  await run.finish({ exitCode: 0 });
  expect(finish).toHaveBeenCalledOnce();
});

it('here: runs in the project folder with its own attempt folder and the here profile; a here card with a copy is refused', async () => {
  const session = { ...input.session, guestLaunch: { version: 1 as const, copyId: 'guest-synthetic', mode: 'here' as const } };
  delete session.workspace;
  const run = await runtime().prepareLaunch({ ...input, session });
  expect(prepared).toMatchObject({ clonePath: input.ref.projectPath, guest: { readOnly: false, here: true },
    attemptPath: path.join(workPaths(input.ref.projectPath, input.ref.workId).dir, 'agent-copies', 'guest-synthetic', '1') });
  await run.finish({ exitCode: 0 });
  prepared = undefined;
  await expect(runtime().prepareLaunch({ ...input, session: { ...session, workspace: input.session.workspace! } })).rejects.toMatchObject({ data: { reason: expect.stringContaining('cannot restart') } });
  expect(prepared).toBeUndefined();
  // A copy card never gets the here profile or an attempt path.
  await (await runtime().prepareLaunch(input)).finish({ exitCode: 0 });
  expect(prepared!.guest).toEqual({ readOnly: false });
  expect(prepared!.attemptPath).toBeUndefined();
});

it('uses the native Claude file sign-in when no separate agent token is connected', async () => {
  const home = path.join(root, 'native-user');
  await mkdir(path.join(home, '.claude'), { recursive: true });
  await writeFile(path.join(home, '.claude', '.credentials.json'), JSON.stringify({ claudeAiOauth: {
    accessToken: 'synthetic-native-access-token', refreshToken: 'synthetic-refresh-must-stay-local', expiresAt: Date.now() + 3600000,
  } }));
  const agent = runtime({ home, readToken: async () => null });
  expect(await agent.check(check)).toEqual({ available: true });
  const run = await agent.prepareLaunch(input);
  expect(prepared!.token).toBe('synthetic-native-access-token');
  expect(JSON.stringify(prepared)).not.toContain('synthetic-refresh-must-stay-local');
  await run.finish({ exitCode: 0 });
});

it('uses the Claude Code keychain sign-in when there is neither a separate token nor a credentials file', async () => {
  const keychain = vi.fn(async () => JSON.stringify({ claudeAiOauth: {
    accessToken: 'synthetic-keychain-access-token', refreshToken: 'synthetic-refresh-must-stay-local', expiresAt: Date.now() + 3600000,
  } }));
  const agent = runtime({ home: path.join(root, 'keychain-user'), readToken: async () => null, keychain });
  expect(await agent.check(check)).toEqual({ available: true });
  const run = await agent.prepareLaunch(input);
  expect(keychain).toHaveBeenCalledWith('Claude Code-credentials');
  expect(prepared!.token).toBe('synthetic-keychain-access-token');
  expect(JSON.stringify(prepared)).not.toContain('synthetic-refresh-must-stay-local');
  await run.finish({ exitCode: 0 });
  expect(await runtime({ readToken: async () => null, keychain: async () => null }).check(check))
    .toMatchObject({ available: false, reason: expect.stringContaining('macOS keychain') });
});

it('uses the selected subscription account instead of the separate Claude token', async () => {
  const entry = accountProviderEntry({ kind: 'claude-account', id: 'custom-synthetic-account', label: 'Synthetic account', link: false }, PROVIDERS, path.join(root, 'profiles'));
  await mkdir(entry.runner.configDir!, { recursive: true });
  await writeFile(path.join(entry.runner.configDir!, '.credentials.json'), JSON.stringify({ claudeAiOauth: { accessToken: 'synthetic-selected-account-token',
    refreshToken: 'synthetic-refresh-must-stay-local', expiresAt: Date.now() + 3600000 } }));
  const readToken = vi.fn(async () => 'synthetic-wrong-separate-token');
  const agent = runtime({ home: root, readToken });
  const args = [...input.args];
  args[args.indexOf('--settings') + 1] = workSettingsJson({ guest: { readOnly: false }, hookUrl: input.hookUrl, hookTokenEnv: 'PARLEY_HOOK_CAPABILITY' });
  const run = await agent.prepareLaunch({ ...input, entry, session: { ...input.session, provider: entry.id }, args,
    env: { PARLEY_HOOK_CAPABILITY: 'synthetic-account-hook' } });
  expect(readToken).not.toHaveBeenCalled();
  expect(prepared!.token).toBe('synthetic-selected-account-token');
  expect(JSON.stringify(prepared)).not.toContain('synthetic-refresh-must-stay-local');
  await run.finish({ exitCode: 0 });
});

it('launches the address family with the record key, capability hook token and no subscription token', async () => {
  const glmSession = { ...input.session, provider: 'glm' as const, role: undefined, model: undefined, effort: undefined };
  const plan = await planLaunch(input.ref.projectPath, input.ref.workId, glmSession, { ownSandbox: true, hookUrl: input.hookUrl });
  const glmInput = { ...input, session: glmSession, entry: PROVIDERS.glm, args: plan.args,
    env: { ...plan.env, PARLEY_HOOK_CAPABILITY: 'synthetic-capability-token',
      ANTHROPIC_BASE_URL: 'https://api.synthetic.example', ANTHROPIC_AUTH_TOKEN: 'synthetic-address-key-00000000' } };
  const agent = runtime({ readToken: async () => null });
  const run = await agent.prepareLaunch(glmInput);
  expect(prepared).toMatchObject({ adapter: expect.objectContaining({ provider: 'glm' }), guest: { readOnly: false }, hostPort: 12345 });
  expect(prepared!.token).toBeUndefined();
  expect(prepared!.planEnv).toEqual({ PARLEY_SESSION_ID: input.ref.sessionId, PARLEY_HOOK_CAPABILITY: 'synthetic-capability-token',
    ANTHROPIC_BASE_URL: 'https://api.synthetic.example', ANTHROPIC_AUTH_TOKEN: 'synthetic-address-key-00000000' });
  await run.finish({ exitCode: 0 });
  // Чужое имя токена хуков не принимается: настройки и окружение должны сойтись.
  await expect(runtime().prepareLaunch({ ...glmInput, env: { ...glmInput.env, PARLEY_HOOK_CAPABILITY: undefined, PARLEY_HOOK_TOKEN: 'synthetic-wrong-token' } }))
    .rejects.toMatchObject({ data: { reason: expect.stringContaining('authenticated Chat settings') } });
});

it('derives the sandbox write gate from the resolved role, not a role name', async () => {
  const plannerSession = { ...input.session, role: { source: 'builtin' as const, name: 'planner' } };
  const plan = await planLaunch(input.ref.projectPath, input.ref.workId, plannerSession, { ownSandbox: true, hookUrl: input.hookUrl });
  await runtime().prepareLaunch({ ...input, session: plannerSession, args: plan.args });
  expect(prepared).toMatchObject({ guest: { readOnly: true } });
  // Роль без имени (обычный выбор провайдера) пишет.
  const bareSession = { ...input.session, role: undefined };
  const barePlan = await planLaunch(input.ref.projectPath, input.ref.workId, bareSession, { ownSandbox: true, hookUrl: input.hookUrl });
  await runtime().prepareLaunch({ ...input, session: bareSession, args: barePlan.args });
  expect(prepared).toMatchObject({ guest: { readOnly: false } });
});

it('uses the working role catalog again when preparing the isolated run', async () => {
  const role = { id: 'parley:synthetic-reader', name: 'Synthetic reader', description: '', provider: 'claude' as const,
    readOnly: true, source: 'parley' as const, prompt: 'SYNTHETIC_READ_ONLY_ROLE', tools: [] };
  const roleCatalog = { roles: [role], diagnostics: [], partial: false };
  const session = { ...input.session, role: { source: 'parley' as const, name: 'synthetic-reader' } };
  const plan = await planLaunch(input.ref.projectPath, input.ref.workId, session, { ownSandbox: true, hookUrl: input.hookUrl, roleCatalog });
  await runtime().prepareLaunch({ ...input, session, args: plan.args, roleCatalog });
  expect(prepared!.guest).toEqual({ readOnly: true });
});

it('uses only the selected native Claude definition, preserving its read-only tools', async () => {
  const file = path.join(root, 'selected-role.md');
  const text = '---\nname: synthetic-reader\ndescription: Synthetic reader\ntools: Read,Grep,Glob\n---\nSYNTHETIC_NATIVE_ROLE\n';
  await writeFile(file, text);
  const role = { id: 'claude:synthetic-reader', name: 'synthetic-reader', description: 'Synthetic reader', provider: 'claude' as const,
    source: 'claude' as const, readOnly: false, path: file, nativeAgent: 'synthetic-reader' };
  const roleCatalog = { roles: [role], diagnostics: [], partial: false };
  const session = { ...input.session, role: { source: 'claude' as const, name: 'synthetic-reader' } };
  const plan = await planLaunch(input.ref.projectPath, input.ref.workId, session, { ownSandbox: true, hookUrl: input.hookUrl, roleCatalog });
  expect(plan.args[plan.args.indexOf('--agent') + 1]).toBe('synthetic-reader');
  await runtime().prepareLaunch({ ...input, session, args: plan.args, roleCatalog });
  const agents = JSON.parse(plan.args[plan.args.indexOf('--agents') + 1]!);
  expect(agents['synthetic-reader']).toMatchObject({ tools: ['Read', 'Grep', 'Glob'], prompt: 'SYNTHETIC_NATIVE_ROLE\n' });
  expect(prepared!.guest).toEqual({ readOnly: true });
});

it('keeps an early private startup hook, waits for readiness and releases it on exit', async () => {
  const agent = runtime();
  const run = await agent.prepareLaunch(input);
  expect(agent.isReady(input.ref)).toBe(false);
  expect(agent.hasRun(input.ref)).toBe(true);
  agent.onHook(input.ref, { hook_event_name: 'UserPromptSubmit', prompt_id: 'private-1', prompt: 'PRIVATE_OWNER_PROMPT' });
  await agent.waitUntilReady(input.ref);
  expect(agent.isReady(input.ref)).toBe(true);
  await run.finish({ exitCode: 0 });
  expect(agent.isReady(input.ref)).toBe(false);
  expect(agent.hasRun(input.ref)).toBe(false);
  await expect(agent.waitUntilReady(input.ref)).rejects.toThrow();
});

it.each(['directory', 'link', 'missing'])('refuses a %s instead of the exact system startup file before preparation', async kind => {
  if (kind === 'directory') vi.mocked(lstat).mockResolvedValueOnce({ isFile: () => false } as never);
  else if (kind === 'link') vi.mocked(realpath).mockResolvedValueOnce('/synthetic/redirected-config');
  else vi.mocked(lstat).mockRejectedValueOnce(new Error('Synthetic missing system file'));
  await expect(runtime().prepareLaunch(input)).rejects.toMatchObject({ data: { reason: expect.stringContaining('without links') } });
  expect(prepare).not.toHaveBeenCalled();
});

it('refuses missing readiness, missing token and an unavailable profile before PTY', async () => {
  const agent = runtime();
  const run = await agent.prepareLaunch(input);
  await expect(agent.waitUntilReady(input.ref)).rejects.toMatchObject({ data: { reason: expect.stringContaining('ready') } });
  await run.finish({ exitCode: -1 });
  await expect(runtime({ readToken: async () => null }).prepareLaunch(input)).rejects.toThrow();
  sandboxProblem.mockResolvedValue('Synthetic guest profile failure');
  await expect(runtime().prepareLaunch(input)).rejects.toThrow();
});

it('detects known provider and hook secrets in bytes only while this run exists', async () => {
  const marker = 'SYNTHETIC_PROVIDER_SECRET_MARKER';
  const agent = runtime({ prepare: async (given: OwnSandboxRunInput) => {
    given.onSecrets?.([marker]);
    return prepare(given);
  } });
  const run = await agent.prepareLaunch(input);
  const bytes = new TextEncoder().encode(`Answer contains ${marker}`);
  expect(agent.containsSecret(input.ref, bytes)).toBe(true);
  expect(agent.containsSecret(input.ref, bytes.subarray(5))).toBe(true);
  expect(agent.containsSecret(input.ref, new TextEncoder().encode(input.env.PARLEY_HOOK_TOKEN!))).toBe(true);
  expect(agent.containsSecret(input.ref, new TextEncoder().encode('synthetic safe answer'))).toBe(false);
  await run.finish({ exitCode: 0 });
  expect(agent.containsSecret(input.ref, bytes)).toBe(false);
});

it('drops the secret detector and private launch state after preparation fails', async () => {
  const marker = 'SYNTHETIC_FAILED_RUN_SECRET';
  const agent = runtime({ prepare: async (given: OwnSandboxRunInput) => {
    given.onSecrets?.([marker]);
    throw new Error('Synthetic preparation failure');
  } });
  await expect(agent.prepareLaunch(input)).rejects.toThrow('Synthetic preparation failure');
  expect(agent.hasRun(input.ref)).toBe(false);
  expect(agent.containsSecret(input.ref, new TextEncoder().encode(marker))).toBe(false);
});

it('measures only the protected suffix length inside Host while the process lives', async () => {
  const marker = 'SYNTHETIC_PREVIEW_SECRET';
  const agent = runtime({ prepare: async (given: OwnSandboxRunInput) => {
    given.onSecrets?.([marker]);
    return prepare(given);
  } });
  const run = await agent.prepareLaunch(input);
  expect(agent.protectedSuffixBytes?.(input.ref, Buffer.from(`Key: ${marker.slice(0, 10)}`))).toBe(10);
  expect(agent.protectedSuffixBytes?.(input.ref, Buffer.from(`Key: ${marker} extra`))).toBe(0);
  expect(agent.protectedSuffixBytes?.(input.ref, Buffer.from('synthetic-hook-toke'))).toBe('synthetic-hook-toke'.length);
  await run.finish({ exitCode: 0 });
  expect(agent.protectedSuffixBytes?.(input.ref, Buffer.from(marker.slice(0, 10)))).toBe(0);
});

it('launches Codex in a real PTY with Host-held hook token and drives the rollout watcher from terminal signals', async () => {
  await updateMap(input.ref.projectPath, input.ref.workId, map => {
    map.sessions[0]!.provider = 'codex';
    map.sessions[0]!.model = 'synthetic-model';
    map.sessions[0]!.effort = 'high';
  });
  const session = (await readMap(input.ref.projectPath, input.ref.workId)).sessions[0]!;
  const events: Record<string, unknown>[] = [];
  const hooks = createHookServer({ log: { warn() {}, info() {}, error() {} } as never, onHook(request) {
    events.push(request.body); agent.onHook(request.ref, request.body); request.respond({});
  } });
  const hookUrl = await hooks.listen();
  const agent = runtime({ readyTimeoutMs: 30, prepare: async value => {
    const run = await prepare(value);
    await mkdir(run.state, { recursive: true });
    return { ...run, state: await realpath(run.state) };
  } });
  try {
    const plan = await planLaunch(input.ref.projectPath, input.ref.workId, session, { ownSandbox: true, hookUrl });
    const hookToken = hooks.register(input.ref, plan.providerSessionId, 'codex', undefined, { journal: true, guest: true });
    const run = await agent.prepareLaunch({ ...input, session, entry: PROVIDERS.codex, args: plan.args,
      env: { PARLEY_HOOK_TOKEN: hookToken }, hookUrl, providerSessionId: plan.providerSessionId });
    expect(prepared!.headless).toBeUndefined();
    expect(prepared!.planEnv).toEqual({ PARLEY_SESSION_ID: input.ref.sessionId });
    expect(prepared!.args).toEqual(plan.args);
    expect(agent.canSend(input.ref)).toBeUndefined();
    expect(agent.send?.(input.ref, { id: 'synthetic-1', author: { kind: 'guest', name: 'Guest' }, text: 'hi', attachmentIds: [] })).toBeUndefined();

    // A real login or trust screen finishes the bounded wait without tearing down or faking Ready.
    await expect(agent.waitUntilReady(input.ref)).resolves.toBeUndefined();
    expect(agent.hasRun(input.ref)).toBe(true);
    expect(agent.isReady(input.ref)).toBe(false);
    expect(agent.agentStatus?.(input.ref)).toEqual({ state: 'stopped' });

    const thread = '019ce3d5-1111-7be2-922e-b8185a8d7c19';
    const folder = path.join(run.state, 'codex', 'sessions', '2026', '12', '17');
    await mkdir(folder, { recursive: true });
    const file = path.join(folder, `rollout-2026-12-17T10-00-00-${thread}.jsonl`);
    const row = (type: string, payload: Record<string, unknown>, ordinal = 0) => `${JSON.stringify({ timestamp: '2026-12-17T10:00:00.000Z', ordinal, type, payload })}\n`;
    await writeFile(file, row('session_meta', { id: thread, cwd: run.cwd, source: 'cli' }));

    agent.onCodexSignal(input.ref, { kind: 'ready', foregroundThreadPrefix: thread.slice(0, 25) });
    await agent.waitUntilReady(input.ref);
    expect(agent.isReady(input.ref)).toBe(true);
    expect(agent.agentStatus?.(input.ref)).toEqual({ state: 'ready' });
    expect(events).toMatchObject([{ hook_event_name: 'SessionStart', session_id: plan.providerSessionId }]);

    await appendFile(file, row('event_msg', { type: 'item_completed', thread_id: thread, turn_id: 'turn-1',
      item: { type: 'UserMessage', id: 'u-1', content: [{ type: 'text', text: 'Synthetic turn' }] } }, 1));
    agent.onCodexSignal(input.ref, { kind: 'working', foregroundThreadPrefix: thread.slice(0, 25) });
    await vi.waitFor(() => expect(events).toHaveLength(2));
    expect(agent.agentStatus?.(input.ref)).toEqual({ state: 'working' });

    await appendFile(file, row('event_msg', { type: 'task_complete', turn_id: 'turn-1', last_agent_message: 'Synthetic answer' }, 2));
    agent.onCodexSignal(input.ref, { kind: 'ready', foregroundThreadPrefix: thread.slice(0, 25) });
    await vi.waitFor(() => expect(events).toHaveLength(3));
    expect(events[2]).toMatchObject({ hook_event_name: 'Stop', prompt_id: 'turn-1', last_assistant_message: 'Synthetic answer', session_id: plan.providerSessionId });

    await run.finish({ exitCode: 0 });
    expect(agent.hasRun(input.ref)).toBe(false);
    expect(agent.agentStatus?.(input.ref)).toBeUndefined();
  } finally { await hooks.close(); }
});
