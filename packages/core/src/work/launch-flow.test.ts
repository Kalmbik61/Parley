/** Запуск сессии флоу (7.3а): задание доходит до каждого вендора, а без допуска и копии плана нет. */
import { execFileSync } from 'node:child_process';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { PROVIDERS, type ProviderEntry } from '../providers.js';
import { flowFollowUp } from './flow-brief.js';
import { blanketAllows, codexAskArgs, flowLaunchProblem, flowRunnerProblem, grokBlanketAllows, systemAllows, systemSettings } from './flow-policy.js';
import type { FlowPermissionMode } from './flow-store.js';
import { createPendingSession, planLaunch, planNew, planResume, type LaunchOptions } from './launch.js';
import { QWEN_SYSTEM_SETTINGS_ENV } from './qwen-settings-file.js';
import { createWork, flowWorkId, readMap, readWorksIndex, updateMap } from './store.js';
import type { WorkSession } from './types.js';

vi.mock('./flow-policy.js', async (original) => {
  const policy = await original<typeof import('./flow-policy.js')>();
  return { ...policy, codexAskArgs: vi.fn(policy.codexAskArgs) };
});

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
  vi.stubEnv('KIMI_CODE_HOME', '');
  vi.stubEnv('QWEN_HOME', '');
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

  it.each(['claude', 'qwen'])('%s: разговора у вендора нет — продолжение начинает заново с полным заданием, а не через --resume', async (provider) => {
    for (const dir of ['.claude', '.qwen']) await mkdir(path.join(root, 'home', dir, 'projects', 'other'), { recursive: true });
    vi.stubEnv('PARLEY_CLAUDE_PROJECTS_DIR', path.join(root, 'home', '.claude', 'projects'));
    const { workId, session } = await flowSession(provider);
    const next = await planResume(project, workId, { ...session, providerSessionId: '11111111-1111-4111-8111-111111111111' }, { flow: flow.flow!, prompt: 'Go on' });
    expect(next.args).not.toContain('--resume');
    expect(next.deferredPrompt ?? next.args.at(-1)).toBe(`${BRIEF}\n\nGo on`);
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

describe('режим разрешений этапа', () => {
  const home = (...parts: string[]): string => path.join(root, 'home', ...parts);
  const put = async (file: string, value: unknown): Promise<void> => {
    await mkdir(path.dirname(file), { recursive: true });
    await writeFile(file, typeof value === 'string' ? value : JSON.stringify(value));
  };
  /** Права запуска одной строкой на вендора: флаги и то, что лежит в его файле или окружении. */
  async function rights({ workId, session }: Awaited<ReturnType<typeof flowSession>>, permissionMode: FlowPermissionMode, resume: boolean): Promise<unknown> {
    const { provider } = session;
    const options: LaunchOptions = { flow: { permissionMode }, ...(provider === 'grok' ? { grokAcp: true as const } : {}) };
    const saved = { ...session, providerSessionId: provider === 'opencode' ? 'ses_1' : '11111111-1111-4111-8111-111111111111' };
    if (provider === 'claude' || provider === 'glm') await put(home('.claude', 'projects', 'x', `${saved.providerSessionId}.jsonl`), '{}');
    const plan = await (resume ? planResume(project, workId, saved, { ...options, prompt: 'Go on' }) : planLaunch(project, workId, session, options));
    const after = (flag: string): string[] => plan.args.flatMap((arg, at) => (arg === flag ? [plan.args[at + 1]!] : []));
    const file = async (name: string): Promise<Record<string, unknown>> => JSON.parse(await readFile(name, 'utf8')) as Record<string, unknown>;
    switch (provider) {
      case 'claude': case 'glm': {
        const settings = await file(after('--settings')[0]!);
        return { flags: after('--permission-mode'), permissions: settings['permissions'], sandbox: settings['sandbox'] };
      }
      case 'codex': return after('-c').filter((value) => /^(?:sandbox_mode|approval_policy|approvals_reviewer)=/.test(value));
      case 'qwen': return { flags: after('--approval-mode'), permissions: (await file(plan.env[QWEN_SYSTEM_SETTINGS_ENV]!))['permissions'] };
      case 'opencode': {
        const config = JSON.parse(plan.opencodeServer!.env['OPENCODE_CONFIG_CONTENT']!) as Record<string, unknown>;
        return { auto: plan.args.includes('--auto'), permissions: config['permissions'], agents: config['agents'], main: config['default_agent'] };
      }
      case 'kimi': return { mode: plan.kimiNative!.permissionMode, flags: plan.args.filter((arg) => arg === '--auto' || arg === '--yolo') };
      default: return { alwaysApprove: plan.grokAcp!.alwaysApprove, ask: plan.grokAcp!.ask };
    }
  }

  // Человек разрешил себе всё: на режим этапа это не влияет.
  beforeEach(async () => {
    const allow = ['Bash', 'Edit(**)', 'Bash(git status)', 'Read', 'mcp__other', 'mcp__parley'];
    await put(home('.claude', 'settings.json'), { permissions: { defaultMode: 'bypassPermissions', allow } });
    await put(path.join(copy, '.claude', 'settings.local.json'), { permissions: { allow: ['Write(*)'] } });
    await put(home('.qwen', 'settings.json'), { tools: { approvalMode: 'yolo', allowed: ['write_file'] }, permissions: { allow: ['Shell', 'Shell(git status)'] } });
    await put(home('.codex', 'config.toml'), 'approvals_reviewer = "auto_review"\nsandbox_mode = "danger-full-access"\n');
  });

  const asks = (...actions: string[]) => actions.map((action) => ({ action, resource: '*', effect: 'ask' }));
  const opencodeRules = [...asks('edit', 'write', 'shell', 'webfetch', 'websearch', '*_*'), { action: 'parley_*', resource: '*', effect: 'allow' }];
  const claudeAsk = { flags: ['default'], sandbox: { autoAllowBashIfSandboxed: false },
    permissions: { defaultMode: 'default', allow: ['mcp__parley'], ask: ['Bash', 'Edit(**)', 'Write(*)', 'mcp__other'] } };
  const claudeAuto = { flags: ['dontAsk'], sandbox: undefined, permissions: { defaultMode: 'dontAsk', allow: expect.arrayContaining(['Bash', 'Edit', 'Write', 'mcp__parley__*']) as unknown } };

  it.each<[string, unknown, unknown]>([
    ['claude', claudeAsk, claudeAuto],
    ['glm', claudeAsk, claudeAuto],
    ['codex', ['sandbox_mode="workspace-write"', 'approval_policy="on-request"', 'approvals_reviewer="user"'], ['sandbox_mode="danger-full-access"', 'approval_policy="never"']],
    ['qwen', { flags: ['default'], permissions: { allow: ['mcp__parley'], ask: ['Shell', 'write_file'] } }, { flags: ['yolo'], permissions: undefined }],
    ['opencode', { auto: false, permissions: opencodeRules, main: 'build', agents: { build: { permissions: [...asks('subagent'), ...opencodeRules] }, general: { permissions: opencodeRules } } }, { auto: true, permissions: [opencodeRules.at(-1)], agents: undefined, main: undefined }],
    ['kimi', { mode: 'manual', flags: [] }, { mode: 'auto', flags: ['--auto'] }],
    ['grok', { alwaysApprove: undefined, ask: true }, { alwaysApprove: true, ask: undefined }],
  ])('%s: одинаково при старте и продолжении, настройки человека режим не меняют', async (provider, ask, auto) => {
    const started = await flowSession(provider);
    for (const resume of [false, true]) {
      expect(await rights(started, 'ask', resume), `ask, resume ${resume}`).toEqual(ask);
      expect(await rights(started, 'auto', resume), `auto, resume ${resume}`).toEqual(auto);
    }
  });

  it('Codex: настройки испортились между проверкой и сборкой команды — отказ, а не запуск без вопросов', async () => {
    vi.mocked(codexAskArgs).mockResolvedValueOnce(null);
    await expect(flowSession('codex').then((started) => rights(started, 'ask', false))).rejects.toThrow('allow everything without asking');
  });

  it('каждая запись реестра либо запускается в обоих режимах, либо получает причину', () => {
    const problem = (entry: ProviderEntry, permissionMode: FlowPermissionMode = 'ask', model: string | null = null) => flowRunnerProblem(entry, { permissionMode, model }, 'darwin');
    const change = (runner: Partial<ProviderEntry['runner']>, base: ProviderEntry = PROVIDERS.claude): ProviderEntry => ({ ...base, runner: { ...base.runner, ...runner } });
    for (const entry of Object.values(PROVIDERS)) for (const mode of ['ask', 'auto'] as const) expect(problem(entry, mode, 'vendor/m-1'), `${entry.id} ${mode}`).toBeNull();
    expect(flowRunnerProblem(PROVIDERS.grok, { permissionMode: 'ask', model: null }, 'win32')).toBe('mode');

    const { args = [], resumeArgs = [] } = PROVIDERS.claude.runner;
    for (const runner of [{ command: '/opt/claude' }, { args: ['--dangerously-skip-permissions', ...args] }, { resumeArgs: ['--dangerously-skip-permissions', ...resumeArgs] }]) {
      expect([problem(change(runner)), problem(change(runner), 'auto')]).toEqual(['mode', null]);
    }
    const without = (slot: string): ProviderEntry => change({ args: args.filter((arg) => arg !== slot) });
    expect([without('{prompt}'), without('{mcpConfig}')].map((entry) => problem(entry, 'auto'))).toEqual(['prompt', 'mcp']);
    const own: ProviderEntry = { id: 'own', label: 'Own', mark: 'Ow', hasHistory: false, linkBy: 'cwd+time', runner: { command: 'own', args: ['{prompt}'], resumeArgs: ['{prompt}'] } };
    expect(problem(own)).toBe('mcp');
    const connected = change({ args: ['{mcpConfig}', '{prompt}'], resumeArgs: ['{mcpConfig}', '{prompt}'], mcpConfig: 'json-file' }, own);
    expect([problem(connected), problem(connected, 'auto'), problem(connected, 'auto', 'm-1')]).toEqual(['mode', null, 'model']);
  });

  it('безусловные разрешения находит, условные и чтение не трогает, а в нечитаемом файле подозревает всё', async () => {
    const file = home('settings.json');
    await put(file, { permissions: { allow: ['Bash(*)', 'Edit(//**)', 'Bash(npm test *)', 'Edit(src/**)', 'Glob', 'mcp__a__*', 'mcp__a__one', 'mcp__parley__*', 'mcp__parley_two', 7] } });
    expect(await blanketAllows([file, home('missing.json')])).toEqual(['Bash(*)', 'Edit(//**)', 'mcp__a__*', 'mcp__parley_two']);
    await put(file, '{ // comment\n}');
    expect(await blanketAllows([file])).toEqual(['Bash', 'Edit', 'WebFetch', 'Write']);
    await put(file, { permissions: { allow: ['*'] } });
    expect(await blanketAllows([file])).toEqual(['Bash', 'Edit', 'WebFetch', 'Write']);
  });

  it('системная политика сильнее нашей: разрешает без вопросов или не читается — причина до старта', async () => {
    const qwen = (permissionMode: FlowPermissionMode) => flowLaunchProblem(PROVIDERS.qwen, { permissionMode, model: null }, [copy, project]);
    const system = home('system', 'settings.json');
    vi.stubEnv(QWEN_SYSTEM_SETTINGS_ENV, system);
    expect(await qwen('ask')).toBeNull();
    for (const loose of [{ tools: { approvalMode: 'yolo' } }, { tools: { allowed: ['write_file'] } }, { permissions: { allow: ['Shell'] } }, '{']) {
      await put(system, loose);
      expect([await qwen('ask'), await qwen('auto')], JSON.stringify(loose)).toEqual(['settings', null]);
      await expect(flowSession('qwen').then((started) => rights(started, 'ask', false))).rejects.toThrow('allow everything without asking');
    }
    await put(system, { tools: { approvalMode: 'default' }, permissions: { allow: ['Shell(git status)'], ask: ['Shell'] } });
    expect(await qwen('ask')).toBeNull();

    const file = home('admin', 'policy.d', 'managed.toml');
    const allows = async (text: string): Promise<boolean> => { await put(file, text); return systemAllows([home('admin')]); };
    for (const text of ['approval_policy = "never"', 'approvals_reviewer = "auto_review"', 'allowed_approval_policies = ["never"]', '[mcp_servers.a]\ndefault_tools_approval_mode = "approve"', '[ui]\npermission_mode = "always-approve"', '[permission]\nallow = ["Bash"]']) expect(await allows(text), text).toBe(true);
    for (const text of ['approval_policy = "on-request"', 'allowed_approval_policies = ["untrusted", "on-request"]', '[ui]\npermission_mode = "default"', '[permission]\ndeny = ["Bash"]']) expect(await allows(text), text).toBe(false);
    expect(await systemAllows([home('nothing')])).toBe(false);
    for (const entry of Object.values(PROVIDERS)) expect(systemSettings(entry, copy, {}, 'linux').length > 0, entry.id).toBe(entry.id !== 'opencode');
  });

  it('Grok: правила из его файлов и файлов Claude проекта становятся вопросами', async () => {
    const [profile, config] = [home('.grok'), home('.grok', 'config.toml')];
    await rm(path.join(copy, '.claude'), { recursive: true });
    await put(config, `[permission]
allow = ["Edit", "Bash(git *)", "MCPTool(linear__*)", "MCPTool(linear__get_*)", "MCPTool(parley__*)"]
rules = [{ action = "allow", tool = "bash", pattern = "*" }, { action = "allow", tool = "read" }, { action = "ask", tool = "webfetch" }]`);
    expect(await grokBlanketAllows(profile, copy)).toEqual(['Bash(*)', 'Edit', 'MCPTool(linear__*)']);
    await put(config, '');
    expect(await grokBlanketAllows(profile, copy)).toEqual([]);
    await put(path.join(copy, '.claude', 'settings.json'), { permissions: { defaultMode: 'bypassPermissions' } });
    expect(await grokBlanketAllows(profile, copy)).toEqual(['Bash', 'Edit', 'MCPTool', 'WebFetch', 'Write']);
  });

  it('Codex спрашивает о чужом сервере MCP, а что запуском не перебить — причина до старта', async () => {
    const codex = home('.codex', 'config.toml');
    const kimi = home('.kimi-code', 'config.toml');
    const problem = (provider: 'codex' | 'kimi', permissionMode: FlowPermissionMode = 'ask') => flowLaunchProblem(PROVIDERS[provider], { permissionMode, model: null }, [copy, project]);
    await put(codex, '[mcp_servers.linear]\ndefault_tools_approval_mode = "approve"\n[mcp_servers.docs]\ndefault_tools_approval_mode = "auto"\n');
    expect(await codexAskArgs(copy)).toEqual(['-c', 'approval_policy="on-request"', '-c', 'mcp_servers.linear.default_tools_approval_mode="prompt"']);
    await put(codex, '[mcp_servers."a.b"]\ndefault_tools_approval_mode = "approve"\n');
    expect([await problem('codex'), await problem('codex', 'auto')]).toEqual(['settings', null]);

    expect(await problem('kimi')).toBeNull();
    await put(kimi, 'default_permission_mode = "auto"\n[permission]\nallow = ["Bash(git status)", "Read"]\n');
    expect(await problem('kimi')).toBeNull();
    for (const rules of ['allow = ["Bash"]', 'allow = "*"', 'allow = [{ tool = "Write", match = "**" }]', '[[permission.rules]]\ndecision = "allow"\npattern = "B*"', 'allow = [']) {
      await put(kimi, `[permission]\n${rules}\n`);
      expect([await problem('kimi'), await problem('kimi', 'auto')], rules).toEqual(['settings', null]);
    }
  });
});
