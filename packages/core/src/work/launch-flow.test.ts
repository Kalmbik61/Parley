/** Запуск сессии флоу (7.3а): задание доходит до каждого вендора, а без допуска и копии плана нет. */
import { execFileSync } from 'node:child_process';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { flowFollowUp } from './flow-brief.js';
import { createPendingSession, planLaunch, planNew, planResume, type LaunchOptions } from './launch.js';
import { QWEN_SYSTEM_SETTINGS_ENV } from './qwen-settings-file.js';
import { createWork, flowWorkId, readMap, readWorksIndex, updateMap } from './store.js';
import type { WorkSession } from './types.js';

const BRIEF = '## Your role\nBuild it.\n\n## Task\nMake the button blue.\n';
let root = '';
let project = '';
let copy = '';
const git = (...args: string[]): unknown => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.invalid', '-C', project, ...args], { stdio: 'ignore' });

beforeEach(async () => {
  root = await mkdtemp(path.join(tmpdir(), 'parley-launch-flow-'));
  project = path.join(root, 'project');
  copy = path.join(root, 'copy');
  await Promise.all([mkdir(project), mkdir(path.join(root, 'home'))]);
  git('init', '-q');
  git('commit', '-q', '--allow-empty', '-m', 'base');
  git('worktree', 'add', '-q', '-b', 'parley/w-0001/s-01', copy);
  vi.stubEnv('HOME', path.join(root, 'home'));
  vi.stubEnv('PARLEY_HOME', path.join(root, 'home'));
  vi.stubEnv('CLAUDE_CONFIG_DIR', undefined);
  vi.stubEnv('CODEX_HOME', path.join(root, 'home', '.codex'));
  vi.stubEnv('PARLEY_SKILL_NAVIGATOR', '0');
  vi.stubEnv(QWEN_SYSTEM_SETTINGS_ENV, path.join(root, 'home', 'qwen.json'));
});
afterEach(async () => {
  vi.unstubAllEnvs();
  await rm(root, { recursive: true, force: true });
});

async function flowSession(provider: string): Promise<{ workId: string; session: WorkSession }> {
  const { work } = await createWork(project, { title: 'Blue button', flowTask: 'task-1' });
  const id = await createPendingSession(project, work.id, { provider, label: 'develop', task: BRIEF, origin: 'flow', flowAttempt: 'attempt-1' }, (map, sessionId) => {
    map.sessions.find((session) => session.id === sessionId)!.worktree = { path: copy, branch: `parley/${work.id}/${sessionId}`, base: 'a'.repeat(40), createdAt: 'now' };
  });
  return { workId: work.id, session: (await readMap(project, work.id)).sessions.find((session) => session.id === id)! };
}
const flow: LaunchOptions = { flow: { permissionMode: 'ask' }, grokAcp: true };

describe('сессия флоу', () => {
  it.each(['claude', 'codex', 'qwen', 'opencode', 'kimi', 'grok'])('%s получает задание попытки целиком, а при продолжении — слова движка', async (provider) => {
    const { workId, session } = await flowSession(provider);
    const options = provider === 'grok' ? flow : { flow: flow.flow! };
    const start = await planLaunch(project, workId, session, options);
    expect(start.cwd).toBe(copy);
    expect(start.deferredPrompt ?? start.args.at(-1)).toBe(BRIEF);

    const prompt = flowFollowUp({ kind: 'answer', question: 'Which blue?', answer: '--dark' });
    const saved = { ...session, providerSessionId: provider === 'opencode' ? 'ses_1' : '11111111-1111-4111-8111-111111111111' };
    const next = await planResume(project, workId, saved, { ...options, prompt });
    expect(next.deferredPrompt ?? next.args.at(-1)).toBe(prompt);
  });

  it('без допуска, копии, с ролью или пустым запуском плана нет', async () => {
    const { workId, session } = await flowSession('claude');
    const refused = 'The flow session could not be verified.';
    await expect(planLaunch(project, workId, session)).rejects.toThrow(refused);
    await expect(planResume(project, workId, session, { prompt: 'Go' })).rejects.toThrow(refused);
    await expect(planNew(project, workId, session, flow)).rejects.toThrow(refused);
    await expect(planLaunch(project, workId, { ...session, worktree: null }, flow)).rejects.toThrow(refused);
    await expect(planLaunch(project, workId, { ...session, worktree: { ...session.worktree!, createdAt: null } }, flow)).rejects.toThrow(refused);
    await expect(planLaunch(project, workId, { ...session, role: { source: 'builtin', name: 'reviewer' } }, flow)).rejects.toThrow(refused);
    const ordinary = { ...session, origin: 'agent' };
    delete ordinary.flowAttempt;
    await expect(planLaunch(project, workId, ordinary, flow)).rejects.toThrow(refused);
  });

  it('свой шаблон, которому нечем передать задание, отклоняется до запуска', async () => {
    await writeFile(path.join(root, 'home', 'providers.json'), JSON.stringify({ claude: { args: ['--session-id', '{sessionUuid}'] } }));
    const { workId, session } = await flowSession('claude');
    await expect(planLaunch(project, workId, session, flow)).rejects.toThrow('no {prompt}');
  });

  it('признаки двух видов карта не принимает, а скрытый Workspace находится по задаче', async () => {
    const { workId, session } = await flowSession('claude');
    expect(flowWorkId(project, 'task-1')).toBe(workId);
    expect(flowWorkId(project, 'task-2')).toBeNull();
    expect((await readWorksIndex()).works).toMatchObject([{ id: workId, flowTask: 'task-1' }]);
    const base = { provider: 'claude', label: 'x', task: 'x' };
    for (const init of [
      { ...base, origin: 'flow' }, { ...base, flowAttempt: 'attempt-2' }, { ...base, origin: 'board', flowAttempt: 'attempt-2' },
      { ...base, origin: 'flow', flowAttempt: 'attempt-2', recipeStart: { key: 'k', row: 0, at: new Date().toISOString() } },
    ]) await expect(createPendingSession(project, workId, init)).rejects.toThrow('invalid flow session');
    for (const change of [{ scheduledAgent: true as const }, { origin: 'board' }, { flowAttempt: undefined }]) {
      await expect(updateMap(project, workId, (map) => {
        Object.assign(map.sessions.find(({ id }) => id === session.id)!, change);
      })).rejects.toThrow();
    }
    expect((await readMap(project, workId)).sessions).toHaveLength(1);
  });
});
