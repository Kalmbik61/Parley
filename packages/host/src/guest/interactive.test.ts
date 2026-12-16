import { lstat, mkdir, mkdtemp, realpath, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import {
  buildRoleCatalog, claudeTokenAdapter, createPendingSession, createWork, planLaunch, PROVIDERS,
  readMap, resolveRoleChoice, updateMap, closeWorkDb,
} from '@parley/core';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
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
  input = { ref: { projectPath, workId: work.work.id, sessionId }, session, mode: 'launch', command: process.execPath,
    args: plan.args, env: { ...process.env, ...plan.env, PARLEY_HOOK_TOKEN: 'synthetic-hook-token' }, hookUrl };
  check = { choice: { projectPath, workId: work.work.id, provider: 'claude', role: session.role! }, phase: 'create',
    entry: PROVIDERS.claude, cliVersion: '2.1.347', role: resolveRoleChoice(buildRoleCatalog(), { provider: 'claude', roleId: 'builtin:debugger' }) };
  prepared = undefined;
  vi.clearAllMocks();
  sandboxProblem.mockResolvedValue(null);
});
afterEach(async () => { closeWorkDb(); vi.unstubAllEnvs(); await rm(root, { recursive: true, force: true }); });
const runtime = (extra = {}) => createGuestInteractiveRuntime({ gate, readToken: async () => token, prepare, sandboxProblem, readyTimeoutMs: 20, ...extra });

it.each(['2.1.347', '2.1.348', '2.1.350'])('requires both sandbox gates, a verified CLI %s, role and separate token', async cliVersion => {
  check = { ...check, cliVersion };
  expect(await runtime().check(check)).toEqual({ available: true });
  expect(sandboxProblem).toHaveBeenCalledWith({ adapter: claudeTokenAdapter, cli: process.execPath });
  for (const cliVersion of [null, '', '2.1.346', '2.1.349', '2.1.351', '2.1.348-beta', '2.1.350-beta']) {
    expect(await runtime().check({ ...check, cliVersion })).toMatchObject({ available: false, reason: expect.stringContaining('2.1.347') });
  }
  expect(await runtime().check({ ...check, entry: PROVIDERS.glm })).toMatchObject({ available: false });
  expect(await runtime().check({ ...check, role: resolveRoleChoice(buildRoleCatalog(), { roleId: 'builtin:executor', provider: 'claude' }) })).toMatchObject({ available: false });
  expect(await runtime({ readToken: async () => null }).check(check)).toMatchObject({ available: false, reason: expect.stringContaining('token') });
  expect(await runtime({ gate: { ...gate, probesBlock: async () => 'Synthetic ordinary gate failure' } }).check(check)).toEqual({ available: false, reason: 'Synthetic ordinary gate failure' });
  sandboxProblem.mockResolvedValue('Synthetic guest profile failure');
  expect(await runtime().check(check)).toEqual({ available: false, reason: 'Synthetic guest profile failure' });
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
