import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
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

it('refuses resume, new, a missing sandbox and launch choices that could replace the saved role', async () => {
  const options = { ownSandbox: true as const, hookUrl: 'http://127.0.0.1:12345/hooks' };
  await expect(planResume(project, workId, session, options)).rejects.toThrow(/guest/i);
  await expect(planNew(project, workId, session, options)).rejects.toThrow(/guest/i);
  await expect(planLaunch(project, workId, session, { hookUrl: options.hookUrl })).rejects.toThrow(/guest/i);
  await expect(planLaunch(project, workId, session, { ...options, model: 'opus' })).rejects.toThrow(/guest/i);
});
