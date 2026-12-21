import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { PROVIDERS } from '../providers.js';
import { accountProviderEntry, customProviderEntry, type CustomEndpointRecord } from '../custom-providers.js';
import { BUILTIN_ROLES } from '../roles/builtin.js';
import { resolveRoleChoice, type ResolvedRoleChoice } from '../roles/catalog.js';
import { guestProviderGate, guestRoleProblem, guestLaunchRole, guestLaunchShapeOk, isSandboxedGuest } from './guest-session.js';
import { createPendingSession, planLaunch, planNew, planResume } from './launch.js';
import { createWork, readMap, updateMap } from './store.js';
import { closeWorkDb } from './db.js';
import { isOwnSession } from './own-session.js';
import type { WorkSession } from './types.js';

let root: string;
let project: string;
let workId: string;
let session: WorkSession;
beforeEach(async () => {
  root = await mkdtemp(path.join(tmpdir(), 'guest-launch-'));
  project = path.join(root, 'project');
  await mkdir(project);
  vi.stubEnv('PARLEY_HOME', path.join(root, 'home'));
  vi.stubEnv('PARLEY_CLAUDE_BIN', process.execPath);
  const work = await createWork(project, { title: 'Synthetic guest' });
  workId = work.work.id;
  const clone = path.join(root, 'copy', 'clone');
  await mkdir(clone, { recursive: true });
  const id = await createPendingSession(project, workId, {
    provider: 'claude', label: 'Guest', task: 'SYNTHETIC_OWNER_PROMPT',
    role: { source: 'builtin', name: 'debugger' }, model: 'sonnet', effort: 'medium',
    workspace: { kind: 'clone', path: clone, sha: 'a'.repeat(40), branch: 'parley/guest/synthetic' },
  });
  await updateMap(project, workId, map => {
    map.sessions[0]!.guest = { state: 'prepared' };
    map.sessions[0]!.guestLaunch = { version: 1, copyId: 'guest-synthetic', base: 'a'.repeat(40) };
  });
  session = (await readMap(project, workId)).sessions.find(row => row.id === id)!;
});
afterEach(async () => { closeWorkDb(); vi.unstubAllEnvs(); await rm(root, { recursive: true, force: true }); });

it('plans an interactive role with isolated settings, no MCP and no Parley briefing', async () => {
  const launch = await planLaunch(project, workId, session, { ownSandbox: true, hookUrl: 'http://127.0.0.1:12345/hooks' });
  expect(isOwnSession(session)).toBe(false);
  const arg = (name: string) => launch.args[launch.args.indexOf(name) + 1];
  expect(arg('--mcp-config')).toBe('{"mcpServers":{}}');
  expect(launch.args).toContain('--strict-mcp-config');
  expect(arg('--setting-sources')).toBe('');
  expect(arg('--permission-mode')).toBe('default');
  expect(arg('--append-system-prompt')).toContain('You are the debugger.');
  expect(arg('--append-system-prompt')).not.toContain('get_map');
  expect(launch.args.at(-1)).toBe('Owner preparation:\nSYNTHETIC_OWNER_PROMPT');
  expect(arg('--model')).toBe('sonnet');
  expect(arg('--effort')).toBe('medium');
  const settings = JSON.parse(arg('--settings')!);
  expect(settings.statusLine).toBeUndefined();
  expect(settings.autoMemoryEnabled).toBe(false);
  expect(settings.hooks.UserPromptSubmit[0].hooks[0].type).toBe('http');
  expect(settings.hooks.Stop[0].hooks[0].type).toBe('http');
  expect(settings.permissions?.allow ?? []).not.toContain('mcp__parley__report');
});

it('passes a leading slash in the owner prompt as labeled text', async () => {
  const launch = await planLaunch(project, workId, { ...session, task: '/model opus' }, { ownSandbox: true, hookUrl: 'http://127.0.0.1:12345/hooks' });
  expect(launch.args.slice(-2)).toEqual(['--', 'Owner preparation:\n/model opus']);
});

it('plans a real Codex TUI with stock OSC flags, disabled hooks/MCP, clone-only trust and no approval bypass', async () => {
  const codexSession = { ...session, provider: 'codex' as const, model: 'synthetic-model', effort: 'high' };
  const options = { ownSandbox: true as const, hookUrl: 'http://127.0.0.1:12345/hooks' };
  const launch = await planLaunch(project, workId, codexSession, options);
  expect(launch.command).toBe('codex');
  expect(launch.args).not.toContain('app-server');
  expect(launch.args).not.toContain('--dangerously-bypass-approvals-and-sandbox');
  expect(launch.args).toContain('--no-daemon');
  for (const feature of ['hooks', 'apps', 'image_generation']) {
    expect(launch.args.findIndex((value, i) => value === '--disable' && launch.args[i + 1] === feature)).toBeGreaterThan(-1);
  }
  expect(launch.args).toContain('web_search="disabled"');
  expect(launch.args).toContain('cli_auth_credentials_store="file"');
  expect(launch.args).toContain('sandbox_mode="danger-full-access"');
  expect(launch.args).toContain('approval_policy="on-request"');
  expect(launch.args).toContain('mcp_servers={}');
  expect(launch.args).toContain('tui.terminal_title=["spinner","status","session-id"]');
  expect(launch.args).toContain('tui.notifications=["approval-requested","agent-turn-complete"]');
  expect(launch.args).toContain('tui.notification_method="osc9"');
  expect(launch.args).toContain('tui.notification_condition="always"');
  expect(launch.args).toContain(`projects={${JSON.stringify(session.workspace!.path)}={trust_level="trusted"}}`);
  const developer = launch.args.find(value => value.startsWith('developer_instructions='));
  expect(developer).toBeDefined();
  expect(JSON.parse(developer!.slice('developer_instructions='.length))).toContain('You are the debugger.');
  expect(launch.args[launch.args.indexOf('--model') + 1]).toBe('synthetic-model');
  expect(launch.args).toContain('model_reasoning_effort="high"');
  expect(launch.args.at(-1)).toBe('Owner preparation:\nSYNTHETIC_OWNER_PROMPT');
  expect(JSON.stringify(launch)).not.toContain('PARLEY_HOOK_TOKEN');

  const readOnly = await planLaunch(project, workId, { ...codexSession, role: { source: 'builtin', name: 'planner' } }, options);
  expect(readOnly.args).toContain('approval_policy="never"');

  const { transitionSession } = await import('./map.js');
  const { registerPreparedGuestSession, createGuestStore } = await import('./guest-store.js');
  const ref = registerPreparedGuestSession({ projectPath: project, workId, sessionId: session.id });
  await updateMap(project, workId, map => { transitionSession(map, session.id, 'active'); });
  const store = createGuestStore(ref);
  store.beginResultCapture(path.join(root, 'copy', 'clone'));
  store.saveResultCapture(null);
  store.saveResult({ ...store.state().result, state: 'empty' });
  store.saveResultCleanup('done');
  store.resumeRound();
  const resumed = (await readMap(project, workId)).sessions.find(row => row.id === session.id)!;
  const relaunched = await planLaunch(project, workId, { ...resumed, provider: 'codex' }, options);
  expect(relaunched.args.join('\n')).not.toContain('Owner preparation');
});

it('plans OpenCode with its private native server rather than a random-port ACP child', async () => {
  const launch = await planLaunch(project, workId, { ...session, provider: 'opencode', role: undefined, model: 'anthropic/fixture-model', effort: null }, {
    ownSandbox: true, hookUrl: 'http://127.0.0.1:12345/hooks',
  });
  expect(launch.args).toEqual(['serve', '--stdio', '--hostname', '127.0.0.1']);
  expect(launch.providerSessionId).toBeTruthy();
  expect(JSON.stringify(launch)).not.toContain('SYNTHETIC_OWNER_PROMPT');
});

it('refuses resume, new, a missing sandbox and launch choices that could replace the saved role', async () => {
  const options = { ownSandbox: true as const, hookUrl: 'http://127.0.0.1:12345/hooks' };
  await expect(planResume(project, workId, session, options)).rejects.toThrow(/guest/i);
  await expect(planNew(project, workId, session, options)).rejects.toThrow(/guest/i);
  await expect(planLaunch(project, workId, session, { hookUrl: options.hookUrl })).rejects.toThrow(/guest/i);
  await expect(planLaunch(project, workId, session, { ...options, model: 'opus' })).rejects.toThrow(/guest/i);
});

it('G26: a resumed round relaunches without repeating the owner preparation; a mid-round relaunch stays refused', async () => {
  const { transitionSession } = await import('./map.js');
  const { createGuestStore, registerPreparedGuestSession } = await import('./guest-store.js');
  const ref = registerPreparedGuestSession({ projectPath: project, workId, sessionId: session.id });
  const options = { ownSandbox: true as const, hookUrl: 'http://127.0.0.1:12345/hooks' };
  await updateMap(project, workId, map => { transitionSession(map, session.id, 'active'); });
  const active = (await readMap(project, workId)).sessions.find(row => row.id === session.id)!;
  await expect(planLaunch(project, workId, active, options)).rejects.toThrow(/cannot restart/);
  const store = createGuestStore(ref);
  store.beginResultCapture(path.join(root, 'copy', 'clone'));
  store.saveResultCapture(null);
  store.saveResult({ ...store.state().result, state: 'empty' });
  store.saveResultCleanup('done');
  store.resumeRound();
  const resumed = (await readMap(project, workId)).sessions.find(row => row.id === session.id)!;
  expect(resumed.guest).toEqual({ state: 'prepared' });
  const launch = await planLaunch(project, workId, resumed, options);
  expect(launch.args).not.toContain('--');
  expect(launch.args.join(' ')).not.toContain('Owner preparation');
});

it('here: plans the agent in the project folder without a copy; a mixed launch shape is refused', async () => {
  const options = { ownSandbox: true as const, hookUrl: 'http://127.0.0.1:12345/hooks' };
  const here: WorkSession = { ...session, guestLaunch: { version: 1, copyId: 'guest-synthetic', mode: 'here' } };
  delete here.workspace;
  const launch = await planLaunch(project, workId, here, options);
  expect(launch.cwd).toBe(project);
  const prompt = launch.args[launch.args.indexOf('--append-system-prompt') + 1]!;
  expect(prompt).toContain('Work in this project folder.');
  expect(prompt).not.toContain('isolated project copy');
  const codex = await planLaunch(project, workId, { ...here, provider: 'codex', model: 'synthetic-model', effort: 'high' }, options);
  expect(codex.cwd).toBe(project);
  // A resumed here round stores its absent workspace as null.
  expect((await planLaunch(project, workId, { ...here, workspace: null }, options)).cwd).toBe(project);
  for (const mixed of [
    { ...session, guestLaunch: { version: 1, copyId: 'guest-synthetic', mode: 'here' } },
    { ...here, guestLaunch: { version: 1, copyId: 'guest-synthetic', mode: 'here', base: 'a'.repeat(40) } },
    { ...here, guestLaunch: { version: 1, copyId: 'guest-synthetic', base: 'a'.repeat(40) } },
    { ...session, guestLaunch: { version: 1, copyId: 'guest-synthetic' } },
    { ...session, guestLaunch: { version: 1, copyId: 'guest-synthetic', base: 'a'.repeat(40), mode: 'copy' } },
  ]) await expect(planLaunch(project, workId, mixed as unknown as WorkSession, options)).rejects.toThrow(/cannot restart/);
});

// ---- G25: матрица допуска провайдеров и ролей гостя (штатный каталог вместо привязки к Claude) ----

const endpoint = (baseUrl = 'https://api.synthetic.example/anthropic'): CustomEndpointRecord => ({
  kind: 'endpoint', id: 'custom-synthetic', label: 'Synthetic endpoint', preset: null, baseUrl, auth: 'bearer',
  models: { opus: 'm-opus', sonnet: 'm-sonnet', haiku: 'm-haiku', subagent: 'm-sub' }, contextWindow: null, linkClaude: false,
});

const resolved = (roleId: string | null, provider = 'claude'): ResolvedRoleChoice =>
  resolveRoleChoice({ roles: BUILTIN_ROLES, diagnostics: [], partial: false }, { roleId, provider });

it('admits the whole standard provider catalog with a precise verdict per record', () => {
  expect(guestProviderGate(PROVIDERS.claude)).toEqual({ ok: true, hookTokenEnv: 'PARLEY_HOOK_TOKEN' });
  // Семейство адреса (GLM, свои endpoints) — тот же проверенный контракт хуков, ключ вместо токена подписки.
  expect(guestProviderGate(PROVIDERS.glm)).toEqual({ ok: true, hookTokenEnv: 'PARLEY_HOOK_CAPABILITY' });
  expect(guestProviderGate(customProviderEntry(endpoint()))).toEqual({ ok: true, hookTokenEnv: 'PARLEY_HOOK_CAPABILITY' });
  // Адрес не пройдёт прокси песочницы и не подменит команду.
  expect(guestProviderGate(customProviderEntry(endpoint('http://api.synthetic.example')))).toMatchObject({ ok: false, reason: expect.stringContaining('address') });
  const tampered = customProviderEntry(endpoint());
  tampered.runner.args = ['--surprise'];
  expect(guestProviderGate(tampered)).toMatchObject({ ok: false, reason: expect.stringContaining('standard Claude Code command') });
  // Семейства общей песочницы используют свои структурированные контракты.
  for (const entry of [PROVIDERS.codex, PROVIDERS.kimi, PROVIDERS.qwen]) {
    expect(guestProviderGate(entry)).toMatchObject({ ok: true });
  }
  // Без адаптера общей песочницы — нет гостевого пути совсем.
  expect(guestProviderGate(PROVIDERS.grok)).toMatchObject({ ok: true });
  expect(guestProviderGate(PROVIDERS.opencode)).toMatchObject({ ok: true });
  const account = accountProviderEntry({ kind: 'claude-account', id: 'custom-acct', label: '', link: false }, PROVIDERS);
  expect(guestProviderGate(account)).toMatchObject({ ok: true });
});

it('admits portable roles and the absence of a role, refuses native CLI roles', () => {
  expect(guestRoleProblem(resolved(null))).toBeNull();
  for (const role of BUILTIN_ROLES) expect(guestRoleProblem(resolved(role.id))).toBeNull();
  const nativeClaude = resolved('builtin:planner');
  expect(guestRoleProblem({ ...nativeClaude, nativeAgent: 'synthetic-native-agent' }))
    .toContain('native CLI agent role');
  expect(guestRoleProblem({ ...nativeClaude, warnings: [{ code: 'role-missing', roleId: 'builtin:planner' }] }))
    .toContain('resolvable role');
  const claudeRole = {
    ...nativeClaude,
    nativeAgent: 'synthetic-native-agent',
    role: { id: 'claude:synthetic', name: 'Synthetic', description: '', provider: 'claude' as const,
      readOnly: true, source: 'claude' as const, path: '/nonexistent', nativeAgent: 'synthetic-native-agent' },
  };
  expect(guestRoleProblem(claudeRole)).toBeNull();
  const codexRole = {
    ...nativeClaude,
    role: { id: 'codex:synthetic', name: 'Synthetic', description: '', provider: 'codex' as const, readOnly: false,
      source: 'codex' as const, path: '/nonexistent', prompt: '', model: null, effort: null, sandboxMode: null },
  };
  expect(guestRoleProblem(codexRole)).toBeNull();
  const parleyRole = {
    ...nativeClaude,
    role: { id: 'parley:synthetic', name: 'Synthetic', description: '', provider: 'claude' as const, readOnly: true,
      source: 'parley' as const, prompt: 'Synthetic role text', tools: [] },
  };
  expect(guestRoleProblem(parleyRole)).toBeNull();
});

it('plans a guest launch for an address record with the capability hook token and no subscription token', async () => {
  const glmSession = { ...session, provider: 'glm' as const, role: undefined, model: null, effort: null };
  const launch = await planLaunch(project, workId, glmSession, { ownSandbox: true, hookUrl: 'http://127.0.0.1:12345/hooks' });
  const settings = JSON.parse(launch.args[launch.args.indexOf('--settings') + 1]!);
  // Токен хуков своего провайдера, как у обычного его запуска (спека подписок 5.3, К13).
  expect(JSON.stringify(settings.hooks)).toContain('PARLEY_HOOK_CAPABILITY');
  expect(JSON.stringify(settings.hooks)).not.toContain('PARLEY_HOOK_TOKEN"');
});

it('launches a portable role from the supplied working catalog with its write restriction', async () => {
  const role = { id: 'parley:synthetic-reader', name: 'Synthetic reader', description: '', provider: 'claude' as const,
    readOnly: true, source: 'parley' as const, prompt: 'SYNTHETIC_READ_ONLY_ROLE', tools: [] };
  const launch = await planLaunch(project, workId, { ...session, role: { source: 'parley', name: 'synthetic-reader' } }, {
    ownSandbox: true, hookUrl: 'http://127.0.0.1:12345/hooks',
    roleCatalog: { roles: [role], diagnostics: [], partial: false },
  });
  expect(launch.args[launch.args.indexOf('--append-system-prompt') + 1]).toContain(role.prompt);
  expect(launch.args).toContain('--disallowedTools');
});

it('does not turn an invalid native definition into a writable fallback', async () => {
  const file = path.join(root, 'native-invalid.md'); await writeFile(file, '---\nname: synthetic\n---\nSynthetic prompt');
  const role = { id: 'claude:synthetic', source: 'claude' as const, provider: 'claude' as const, name: 'synthetic', description: 'Resolved',
    path: file, nativeAgent: 'synthetic', readOnly: false };
  await expect(guestLaunchRole({ ...resolved('builtin:executor'), role, nativeAgent: 'synthetic' })).rejects.toThrow('invalid');
});

it('retains native read-only restrictions when disallowed tools remove its only writer', async () => {
  const file = path.join(root, 'native-deny.md'); await writeFile(file, '---\nname: synthetic\ndescription: Synthetic\ntools: Bash,Read\ndisallowedTools: Bash\n---\nSynthetic prompt');
  const role = { id: 'claude:synthetic', source: 'claude' as const, provider: 'claude' as const, name: 'synthetic', description: 'Synthetic',
    path: file, nativeAgent: 'synthetic', readOnly: false };
  expect((await guestLaunchRole({ ...resolved('builtin:executor'), role, nativeAgent: 'synthetic' })).role.readOnly).toBe(true);
});

it('accepts trusted only as true on a copy and on here, and tells a sandboxed guest from a trusted one', () => {
  const base = 'a'.repeat(40);
  const copy = { kind: 'clone', path: '/synthetic/clone', sha: base } as WorkSession['workspace'];
  const launch = (extra: object) => ({ guestLaunch: { version: 1, copyId: 'guest-synthetic', base, ...extra } as WorkSession['guestLaunch'], workspace: copy });
  expect(guestLaunchShapeOk(launch({ trusted: true }))).toBe(true);
  expect(guestLaunchShapeOk(launch({}))).toBe(true);
  for (const bad of [false, 'true', 1, null]) expect(guestLaunchShapeOk(launch({ trusted: bad }))).toBe(false);
  const here = (extra: object) => ({ guestLaunch: { version: 1, copyId: 'guest-synthetic', mode: 'here', ...extra } as WorkSession['guestLaunch'], workspace: null });
  expect(guestLaunchShapeOk(here({ trusted: true }))).toBe(true);
  expect(guestLaunchShapeOk(here({ trusted: false }))).toBe(false);

  expect(isSandboxedGuest({})).toBe(false);
  expect(isSandboxedGuest({ guest: { state: 'prepared' }, ...launch({}) })).toBe(true);
  expect(isSandboxedGuest({ guest: { state: 'prepared' }, ...launch({ trusted: true }) })).toBe(false);
  expect(isSandboxedGuest({ guest: { state: 'prepared' } })).toBe(true);
});
