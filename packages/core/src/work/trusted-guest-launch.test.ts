import { mkdir, mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { createPendingSession, planLaunch } from './launch.js';
import { createWork, readMap, updateMap } from './store.js';
import { closeWorkDb } from './db.js';
import { isSandboxedGuest, isTrustedGuest } from './guest-session.js';
import type { WorkSession } from './types.js';

let root: string;
let project: string;
let workId: string;
let clone: string;
beforeEach(async () => {
  root = await mkdtemp(path.join(tmpdir(), 'trusted-guest-launch-'));
  project = path.join(root, 'project');
  clone = path.join(root, 'copy', 'clone');
  await mkdir(project);
  await mkdir(clone, { recursive: true });
  vi.stubEnv('PARLEY_HOME', path.join(root, 'home'));
  vi.stubEnv('PARLEY_CLAUDE_BIN', process.execPath);
  workId = (await createWork(project, { title: 'Synthetic trusted guest' })).work.id;
});
afterEach(async () => { closeWorkDb(); vi.unstubAllEnvs(); await rm(root, { recursive: true, force: true }); });

async function make(provider: 'claude' | 'codex' | 'qwen' | 'kimi', guest: false | 'plain' | 'trusted' | 'here'): Promise<WorkSession> {
  const id = await createPendingSession(project, workId, {
    provider, label: 'Session', task: '',
    ...(guest === 'plain' || guest === 'trusted' ? { workspace: { kind: 'clone' as const, path: clone, sha: 'a'.repeat(40), branch: 'parley/guest/synthetic' } } : {}),
  });
  if (guest !== false) {
    await updateMap(project, workId, map => {
      const row = map.sessions.find(item => item.id === id)!;
      row.guest = { state: 'prepared' };
      row.guestLaunch = guest === 'here' ? { version: 1, copyId: 'guest-synthetic', mode: 'here', trusted: true }
        : { version: 1, copyId: 'guest-synthetic', base: 'a'.repeat(40), ...(guest === 'trusted' ? { trusted: true as const } : {}) };
    });
  }
  return (await readMap(project, workId)).sessions.find(row => row.id === id)!;
}
const options = { ownSandbox: true as const, hookUrl: 'http://127.0.0.1:12345/hooks' };
const without = (args: string[], drop: string[]) => args.filter(arg => !drop.includes(arg));

it('plans a trusted Claude guest like an ordinary session, in the copy, with the Parley MCP and no permission prompts', async () => {
  const ordinary = await planLaunch(project, workId, await make('claude', false), {});
  const trusted = await planLaunch(project, workId, await make('claude', 'trusted'), {});
  const arg = (name: string) => trusted.args[trusted.args.indexOf(name) + 1];
  expect(trusted.cwd).toBe(clone);
  expect(ordinary.cwd).toBe(project);
  expect(arg('--permission-mode')).toBe('bypassPermissions');
  expect(trusted.args).not.toContain('--strict-mcp-config');
  expect(trusted.args).not.toContain('--setting-sources');
  // The Parley server is in the MCP config the plan points at, not just anywhere in the argument list (the state folder is named `.parley`).
  const mcp = JSON.parse(await readFile(trusted.args[trusted.args.indexOf('--mcp-config') + 1]!, 'utf8')) as { mcpServers: Record<string, unknown> };
  expect(Object.keys(mcp.mcpServers)).toContain('parley');
  expect(trusted.env.TMPDIR).toBeUndefined();
  const strip = (args: string[]) => without(args, ['--permission-mode', 'bypassPermissions']);
  expect(strip(trusted.args).length).toBe(strip(ordinary.args).length);
  expect(ordinary.args).not.toContain('bypassPermissions');
});

it('plans a trusted Claude guest "here" in the project folder', async () => {
  const launch = await planLaunch(project, workId, await make('claude', 'here'), {});
  expect(launch.cwd).toBe(project);
  expect(launch.args).toContain('bypassPermissions');
});

it('plans a trusted Codex guest like an ordinary session except the cwd and the approval bypass', async () => {
  const ordinary = await planLaunch(project, workId, await make('codex', false), {});
  const trusted = await planLaunch(project, workId, await make('codex', 'trusted'), {});
  expect(trusted.cwd).toBe(clone);
  expect(trusted.args).toContain('--dangerously-bypass-approvals-and-sandbox');
  expect(ordinary.args).not.toContain('--dangerously-bypass-approvals-and-sandbox');
  expect(trusted.args.join(' ')).toContain('mcp_servers.parley');
  expect(trusted.args).not.toContain('--disable');
  expect(trusted.args.some(arg => arg.startsWith('approval_policy'))).toBe(false);
});

it('keeps the sandboxed guest plan unchanged', async () => {
  const launch = await planLaunch(project, workId, await make('claude', 'plain'), options);
  expect(launch.args).toContain('--strict-mcp-config');
  expect(launch.args).not.toContain('bypassPermissions');
});

const readOnly = { requiredPermissions: { readOnly: true as const } };
const settingsOf = async (args: string[]) => JSON.parse(await readFile(args[args.indexOf('--settings') + 1]!, 'utf8')) as Record<string, unknown>;

it('plans a read-only trusted Codex guest with the read-only sandbox and no approvals, not the bypass flag', async () => {
  const trusted = await planLaunch(project, workId, await make('codex', 'trusted'), readOnly);
  expect(trusted.args).not.toContain('--dangerously-bypass-approvals-and-sandbox');
  expect(trusted.args).toEqual(expect.arrayContaining(['approval_policy="never"', 'sandbox_mode="read-only"']));
});

it('plans a read-only trusted Claude guest in dontAsk mode with the planned-session permissions, not the bypass mode', async () => {
  const trusted = await planLaunch(project, workId, await make('claude', 'trusted'), readOnly);
  expect(trusted.args[trusted.args.indexOf('--permission-mode') + 1]).toBe('dontAsk');
  expect(trusted.args).not.toContain('bypassPermissions');
  expect(trusted.args[trusted.args.indexOf('--disallowedTools') + 1]).toBe('Edit,Write,NotebookEdit');
  const settings = await settingsOf(trusted.args);
  expect(settings['permissions']).toMatchObject({ defaultMode: 'dontAsk', deny: expect.arrayContaining(['Bash', 'Edit', 'Write']) });
  expect(settings).not.toHaveProperty('skipDangerousModePermissionPrompt');
});

it.each(['qwen', 'kimi'] as const)('refuses a read-only role for a trusted %s guest instead of starting it in yolo mode', async provider => {
  const session = await make(provider, 'trusted');
  await expect(planLaunch(project, workId, session, readOnly)).rejects.toMatchObject({ code: 'role-permissions-unavailable' });
  const writable = await planLaunch(project, workId, session, {});
  expect(writable.args.join(' ')).toMatch(provider === 'qwen' ? /yolo/ : /--yolo/);
});

it('skips the one-time bypass dialog for a trusted Claude guest only, in a settings file of its own', async () => {
  const trusted = await planLaunch(project, workId, await make('claude', 'trusted'), {});
  const ordinary = await planLaunch(project, workId, await make('claude', false), {});
  expect(await settingsOf(trusted.args)).toMatchObject({ skipDangerousModePermissionPrompt: true });
  expect(await settingsOf(ordinary.args)).not.toHaveProperty('skipDangerousModePermissionPrompt');
  expect(trusted.args[trusted.args.indexOf('--settings') + 1]).not.toBe(ordinary.args[ordinary.args.indexOf('--settings') + 1]);
});

it('treats a damaged trusted marker as a sandboxed guest, not a trusted one', async () => {
  const session = await make('claude', 'trusted');
  expect(isTrustedGuest(session)).toBe(true);
  expect(isTrustedGuest({ ...session, workspace: undefined })).toBe(false);
  expect(isSandboxedGuest({ ...session, workspace: undefined })).toBe(true);
  expect(isTrustedGuest({ ...session, guestLaunch: { ...session.guestLaunch!, base: 'bad' } as never })).toBe(false);
  expect(isTrustedGuest(await make('claude', 'plain'))).toBe(false);
  expect(isTrustedGuest(await make('claude', false))).toBe(false);
});

it('never repeats the owner preparation when a continued trusted round restarts its agent before the first message', async () => {
  const { createGuestStore, registerPreparedGuestSession } = await import('./guest-store.js');
  const { planResume } = await import('./launch.js');
  const made = await make('claude', 'here');
  await updateMap(project, workId, map => { map.sessions.find(row => row.id === made.id)!.task = 'SYNTHETIC_OWNER_PREPARATION'; });
  const store = createGuestStore(registerPreparedGuestSession({ projectPath: project, workId, sessionId: made.id }));
  // The first round has its preparation; a restart of its agent still may resume it.
  const first = (await readMap(project, workId)).sessions.find(row => row.id === made.id)!;
  expect((await planLaunch(project, workId, first, {})).args.join('\n')).toContain('SYNTHETIC_OWNER_PREPARATION');
  store.beginResultCapture(project);
  store.saveResultCapture(null);
  store.saveResult({ ...store.state().result, state: 'in-place' });
  store.saveResultCleanup('done');
  store.resumeRound();
  // The continued round has moved on (an invitation is out) when its agent dies; it has no conversation yet.
  store.issue({ guestName: 'Ann', expiresAt: Date.now() + 60000, webOrigin: 'https://guest.example.test' });
  expect(store.state().state).toBe('issued');
  const resumed = (await readMap(project, workId)).sessions.find(row => row.id === made.id)!;
  expect(resumed.providerSessionId).toBeNull();
  expect((await planResume(project, workId, resumed, {})).args.join('\n')).not.toContain('SYNTHETIC_OWNER_PREPARATION');
});
