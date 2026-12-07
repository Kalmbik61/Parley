import { isAbsolute } from 'node:path';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { createPendingSession, planLaunch, planResume } from './launch.js';
import { createWork, readMap } from './store.js';
import { agentFileText } from '../parley-agents/file.js';
import { agentsDir } from '../parley-agents/catalog.js';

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

async function session(role = 'executor', source: 'builtin' | 'parley' = 'builtin') {
  const { work } = await createWork(project, { title: 'Grok test' });
  const id = await createPendingSession(project, work.id, {
    label: 'Grok agent', provider: 'grok', task: 'Check this synthetic project.',
    role: { source, name: role },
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

it('carries the current Parley session layer as TUI rules on every launch and resume', async () => {
  await mkdir(project, { recursive: true });
  await writeFile(path.join(project, 'PARLEY.md'), 'Use synthetic fixtures only.');
  const { workId, entry } = await session();
  const options = { grokAcp: true as const, agent: { url: 'http://127.0.0.1:5959', token: 'synthetic-token' } };
  const plan = await planLaunch(project, workId, entry, options);
  expect(plan.grokAcp?.rules).toContain('Team rules of this project (PARLEY.md):\nUse synthetic fixtures only.');
  expect(plan.grokAcp?.rules).toBe(plan.grokAcp?.firstContext);

  await writeFile(path.join(project, 'PARLEY.md'), 'Use amended fixtures only.');
  const resumed = await planResume(project, workId, { ...entry, providerSessionId: 'native-grok-id' }, options);
  expect(resumed.grokAcp?.rules).toContain('Team rules of this project (PARLEY.md):\nUse amended fixtures only.');
  expect(resumed.grokAcp?.firstContext).toBeUndefined();
});

it('refuses a read-only Grok role instead of presenting Plan mode as confinement', async () => {
  const { workId, entry } = await session('reviewer');
  await expect(planLaunch(project, workId, entry, { grokAcp: true })).rejects.toThrow(/role-permissions-unavailable/);
});

it('роль Parley запускается на Grok: текст агента идёт в первом контексте ACP', async () => {
  await mkdir(agentsDir(path.join(root, 'home')), { recursive: true });
  await writeFile(path.join(agentsDir(path.join(root, 'home')), 'watcher.md'), agentFileText({ name: 'Watcher', description: 'Watches', tools: [], instructions: 'Watch the build and report.\n' }));
  const { workId, entry } = await session('watcher', 'parley');
  const plan = await planLaunch(project, workId, entry, { grokAcp: true as const, agent: { url: 'http://127.0.0.1:5959', token: 'synthetic-token' } });
  expect(plan.grokAcp?.firstContext).toContain('Your role in this workspace: Watcher (parley:watcher).');
  expect(plan.grokAcp?.firstContext).toContain('Watch the build and report.');
});
