import { isAbsolute } from 'node:path';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { createPendingSession, planLaunch, planResume } from './launch.js';
import { createWork, readMap } from './store.js';

let root: string;
let project: string;

beforeEach(async () => {
  root = await mkdtemp(path.join(tmpdir(), 'parley-grok-plan-'));
  project = path.join(root, 'project');
  vi.stubEnv('PARLEY_HOME', path.join(root, 'home'));
});
afterEach(async () => {
  vi.unstubAllEnvs();
  await rm(root, { recursive: true, force: true });
});

async function session(role = 'executor') {
  const { work } = await createWork(project, { title: 'Grok test' });
  const id = await createPendingSession(project, work.id, {
    label: 'Grok agent', provider: 'grok', task: 'Check this synthetic project.',
    role: { source: 'builtin', name: role },
  });
  return { workId: work.id, entry: (await readMap(project, work.id)).sessions.find(item => item.id === id)! };
}

it('plans a Grok ACP launch with a role and first brief, never a guessed ID or raw PTY launch', async () => {
  const { workId, entry } = await session();
  await expect(planLaunch(project, workId, entry)).rejects.toThrow('Parley host ACP runtime');
  const options = { grokAcp: true as const, agent: { url: 'http://127.0.0.1:5959', token: 'synthetic-token' } };
  const plan = await planLaunch(project, workId, entry, options);
  expect(plan.command).toBe('grok');
  expect(plan.args).toEqual(['--no-auto-update', 'agent', '--no-leader', 'stdio']);
  expect(plan.providerSessionId).toBeNull();
  expect(plan.grokAcp?.firstContext).toMatch(/implement|executor/i);
  expect(plan.deferredPrompt).toContain('Check this synthetic project.');
  const mcp = plan.grokAcp?.mcpServers[0];
  expect(mcp?.name).toBe('parley');
  expect(isAbsolute(mcp!.command)).toBe(true);
  expect(mcp?.env).toContainEqual({ name: 'PARLEY_AGENT_TOKEN', value: 'synthetic-token' });
  expect(JSON.stringify(plan.env)).not.toContain('synthetic-token');

  const resumed = await planResume(project, workId, { ...entry, providerSessionId: 'native-grok-id' }, options);
  expect(resumed.grokAcp?.savedId).toBe('native-grok-id');
  expect(resumed.grokAcp?.firstContext).toBeUndefined();
  expect(resumed.deferredPrompt).toBeUndefined();
});

it('refuses a read-only Grok role instead of presenting Plan mode as confinement', async () => {
  const { workId, entry } = await session('reviewer');
  await expect(planLaunch(project, workId, entry, { grokAcp: true })).rejects.toThrow(/role-permissions-unavailable/);
});
