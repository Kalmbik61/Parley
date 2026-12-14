import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { GROK_ACP_ARGS } from '../grok-cli.js';
import { agentsDir } from '../parley-agents/catalog.js';
import { agentFileText } from '../parley-agents/file.js';
import { createPendingSession, type LaunchOptions, planLaunch, planResume } from './launch.js';
import { OPENCODE_CONFIG_ENV, OPENCODE_READ_ONLY_DENY, OPENCODE_SERVER_URL_SLOT } from './opencode-config.js';
import { QWEN_SYSTEM_SETTINGS_ENV } from './qwen-settings-file.js';
import { createWork, readMap } from './store.js';

const savedId = '11111111-1111-4111-8111-111111111111';
let root: string;
let project: string;
let home: string;
let qwenSettings: string;

beforeEach(async () => {
  root = await mkdtemp(path.join(tmpdir(), 'parley-scheduled-providers-'));
  project = path.join(root, 'project');
  home = path.join(root, 'home');
  qwenSettings = path.join(home, 'qwen-system.json');
  vi.stubEnv('HOME', home);
  vi.stubEnv('CLAUDE_CONFIG_DIR', undefined);
  vi.stubEnv('CODEX_HOME', path.join(home, '.codex'));
  vi.stubEnv('PARLEY_HOME', home);
  vi.stubEnv('PARLEY_SKILL_NAVIGATOR', '0');
  vi.stubEnv('QWEN_HOME', path.join(home, 'qwen'));
  vi.stubEnv(QWEN_SYSTEM_SETTINGS_ENV, qwenSettings);
  await mkdir(agentsDir(home), { recursive: true });
  await writeFile(path.join(agentsDir(home), 'timer.md'), agentFileText({
    name: 'Timer', description: 'Checks a fixture', tools: [], mode: 'session', instructions: 'Read the fixture.',
  }));
});

afterEach(async () => {
  vi.unstubAllEnvs();
  await rm(root, { recursive: true, force: true });
});

async function createSession(provider: string, options: { scheduled?: boolean; board?: boolean } = {}) {
  const { work } = await createWork(project, { title: 'Timer fixture' });
  const id = await createPendingSession(project, work.id, {
    provider, label: 'Timer', task: 'Check the fixture.',
    role: { source: 'parley', name: 'timer' },
    ...(options.scheduled || options.board ? { origin: 'board' as const } : {}),
    ...(options.scheduled ? { scheduledAgent: true as const } : {}),
  });
  const session = (await readMap(project, work.id)).sessions.find(item => item.id === id)!;
  return { workId: work.id, session };
}

const launchModes = [[planLaunch, false], [planResume, true]] as const;

it('applies the Qwen timer mode on start and resume while retaining the system deny rules', async () => {
  const permissions = { deny: ['Bash(example-forbidden-command)'] };
  await writeFile(qwenSettings, JSON.stringify({ permissions }));
  for (const scope of [{ scheduled: true }, { board: true }, {}]) {
    const { workId, session } = await createSession('qwen', scope);
    for (const [plan, resume] of launchModes) {
      const launch = await plan(project, workId, { ...session, providerSessionId: savedId });
      expect(launch.args.slice(0, 4)).toEqual([
        resume ? '--resume' : '--session-id', savedId, '--approval-mode', scope.scheduled ? 'yolo' : 'auto',
      ]);
      const settings = JSON.parse(await readFile(launch.env[QWEN_SYSTEM_SETTINGS_ENV]!, 'utf8'));
      expect(settings.permissions.deny).toEqual(permissions.deny);
      expect(settings.mcpServers.parley.env.PARLEY_SESSION_ID).toBe(session.id);
    }
  }
  expect(JSON.parse(await readFile(qwenSettings, 'utf8'))).toEqual({ permissions });
});

it.each([['omitted', []], ['literal', ['--approval-mode', 'auto']]] as const)(
  'uses Qwen yolo for timer templates (%s approval mode)',
  async (_kind, approval) => {
    const layer = ['--append-system-prompt', '{systemPrompt}', '-m', 'fixture-model'];
    await writeFile(path.join(home, 'providers.json'), JSON.stringify({
      qwen: {
        args: ['--session-id', '{sessionUuid}', ...layer, ...approval],
        resumeArgs: ['--resume', '{providerSessionId}', ...layer, ...approval],
      },
    }));
    for (const scheduled of [true, false]) {
      const { workId, session } = await createSession('qwen', { scheduled });
      for (const [plan, resume] of launchModes) {
        const launch = await plan(project, workId, { ...session, providerSessionId: savedId });
        expect(launch.args.slice(0, 3)).toEqual([resume ? '--resume' : '--session-id', savedId, '--append-system-prompt']);
        expect(launch.args[3]).toContain('Read the fixture.');
        expect(launch.args.slice(4)).toEqual(['-m', 'fixture-model', ...(scheduled ? ['--approval-mode', 'yolo'] : approval)]);
      }
    }
  },
);

it.each([['omitted', []], ['literal', ['--auto']]] as const)(
  'uses OpenCode role permissions for timer templates (%s auto flag)',
  async (_kind, auto) => {
    await writeFile(path.join(home, 'providers.json'), JSON.stringify({
      opencode: {
        args: ['--server', '{serverUrl}', '-s', '{sessionId}', ...auto],
        resumeArgs: ['--server', '{serverUrl}', '-s', '{providerSessionId}', ...auto],
      },
    }));
    for (const scheduled of [true, false]) {
      const { workId, session } = await createSession('opencode', { scheduled });
      for (const [plan, resume] of launchModes) {
        const current = { ...session, providerSessionId: resume ? 'ses_fixture' : null };
        const launch = await plan(project, workId, current);
        const base = ['--server', OPENCODE_SERVER_URL_SLOT, '-s', current.providerSessionId ?? launch.providerSessionId];
        expect(launch.args).toEqual([...base, ...(scheduled ? ['--auto'] : auto)]);
        if (!scheduled) continue;
        const readOnly = await plan(project, workId, current, { requiredPermissions: { readOnly: true } });
        expect(readOnly.args).toEqual(['--server', OPENCODE_SERVER_URL_SLOT, '-s', current.providerSessionId ?? readOnly.providerSessionId]);
        const { permissions } = JSON.parse(readOnly.opencodeServer!.env[OPENCODE_CONFIG_ENV]!);
        expect(permissions).toContainEqual({ action: 'shell', resource: '*', effect: 'deny' });
      }
    }
  },
);

it('accepts Codex short approval and long config flags and supplies missing timer slots', async () => {
  const layer = ['--config', '{developerInstructions}', '--config', 'check_for_update_on_startup=false', '{prompt}'];
  const args = ['-a', 'on-request', ...layer];
  const resumeArgs = ['resume', '{providerSessionId}', '--config', 'approval_policy="on-request"', '--config', '{sandbox}', ...layer];
  const providers = path.join(home, 'providers.json');
  await writeFile(providers, JSON.stringify({ codex: { args, resumeArgs } }));
  const { workId, session } = await createSession('codex', { scheduled: true });
  const cwd = await realpath(project);
  for (const [plan, resume] of launchModes) {
    const current = { ...session, providerSessionId: savedId };
    const manualSession = { ...current };
    delete manualSession.scheduledAgent;
    const manual = await plan(project, workId, manualSession, { trust: { project: cwd, cwd } });
    expect(manual.args.slice(0, resume ? 4 : 2)).toEqual(resume
      ? ['resume', savedId, '--config', 'approval_policy="on-request"'] : ['-a', 'on-request']);
    const launch = await plan(project, workId, current, { trust: { project: cwd, cwd } });
    expect(launch.args.includes('resume')).toBe(resume);
    expect(launch.args.filter(arg => arg.startsWith('approval_policy='))).toEqual(['approval_policy="never"']);
    expect(launch.args.filter(arg => arg.startsWith('sandbox_mode='))).toEqual(['sandbox_mode="danger-full-access"']);
    expect(launch.args).not.toContain('on-request');
    expect(launch.args).toContain('check_for_update_on_startup=false');
    expect(launch.args.some(arg => arg.includes('trust_level="trusted"'))).toBe(true);
    expect(launch.args.find(arg => arg.startsWith('developer_instructions='))).toContain('Read the fixture.');
  }
  await writeFile(providers, JSON.stringify({ codex: { args: ['--config', '{sandbox}', ...args], resumeArgs } }));
  const readOnly = await planResume(project, workId, { ...session, providerSessionId: savedId }, {
    trust: { project: cwd, cwd }, requiredPermissions: { readOnly: true },
  });
  expect(readOnly.args.filter(arg => arg.startsWith('sandbox_mode='))).toEqual(['sandbox_mode="read-only"']);
});

it.each([
  ['claude', ['--permission-mode', 'acceptEdits', '--append-system-prompt', '{systemPrompt}', '{prompt}']],
  ['claude', ['--dangerously-skip-permissions', '--append-system-prompt', '{systemPrompt}', '{prompt}']],
  ['codex', ['--full-auto', '-c', '{developerInstructions}', '{prompt}']],
  ['qwen', ['--yolo', '--append-system-prompt', '{systemPrompt}']],
] as const)('rejects a %s runner that the ordinary role validator rejects (%j)', async (provider, args) => {
  const { workId, session } = await createSession(provider, { scheduled: true });
  const cwd = await realpath(project);
  await writeFile(path.join(home, '.claude.json'), JSON.stringify({ projects: { [cwd]: { hasTrustDialogAccepted: true } } }));
  await writeFile(path.join(home, 'providers.json'), JSON.stringify({ [provider]: { args } }));
  const options = { trust: { project: cwd, cwd } };
  const manual = { ...session };
  delete manual.scheduledAgent;
  await expect(planLaunch(project, workId, manual, options)).rejects.toThrow('role-permissions-unavailable');
  await expect(planLaunch(project, workId, session, options)).rejects.toThrow('role-permissions-unavailable');
});

it('rejects a timer with an empty Parley role before rewriting its runner', async () => {
  const { workId, session } = await createSession('codex', { scheduled: true });
  const cwd = await realpath(project);
  await writeFile(path.join(home, 'providers.json'), JSON.stringify({ codex: { args: ['--full-auto', '{prompt}'] } }));
  const options: LaunchOptions = {
    trust: { project: cwd, cwd },
    roleCatalog: {
      roles: [{ source: 'parley', id: 'parley:timer', name: 'Timer', provider: 'claude', description: '', readOnly: false, prompt: '', tools: [] }],
      diagnostics: [],
      partial: false,
    },
  };
  for (const [plan] of launchModes) {
    await expect(plan(project, workId, { ...session, providerSessionId: savedId }, options)).rejects.toThrow('The scheduled Parley role can no longer be verified');
  }
});

it('rejects a conflicting Codex sandbox on resume for a read-only timer role', async () => {
  const { workId, session } = await createSession('codex', { scheduled: true });
  const cwd = await realpath(project);
  await writeFile(path.join(home, 'providers.json'), JSON.stringify({
    codex: { resumeArgs: [
      'resume', '{providerSessionId}', '--config', 'sandbox_mode="workspace-write"', '--config', '{sandbox}',
      '--config', '{developerInstructions}', '{prompt}',
    ] },
  }));
  const current = { ...session, providerSessionId: savedId };
  const options = { trust: { project: cwd, cwd }, requiredPermissions: { readOnly: true } };
  await expect(planResume(project, workId, current, options)).rejects.toThrow('role-permissions-unavailable');
});

it('applies the Kimi mode to the native plan and PTY arguments on start and exact resume', async () => {
  for (const scheduled of [true, false]) {
    const { workId, session } = await createSession('kimi', { scheduled });
    for (const [plan, resume] of launchModes) {
      const launch = await plan(project, workId, { ...session, providerSessionId: resume ? savedId : null });
      expect(launch.args).toEqual([...(resume ? ['--session', savedId] : []), ...(scheduled ? ['--auto'] : [])]);
      expect(launch.kimiNative?.permissionMode).toBe(scheduled ? 'auto' : undefined);
      expect(launch.kimiNative?.mcpEnv).toHaveProperty('PARLEY_SESSION_ID', session.id);
    }
  }
});

it('replaces conflicting Kimi permission flags from a custom runner only for the timer', async () => {
  await writeFile(path.join(home, 'providers.json'), JSON.stringify({
    kimi: { command: '/fixture/kimi', args: ['--auto'], resumeArgs: ['--session', '{providerSessionId}', '-y'] },
  }));
  for (const scheduled of [true, false]) {
    const { workId, session } = await createSession('kimi', { scheduled });
    const fresh = await planLaunch(project, workId, session);
    expect(fresh.command).toBe('/fixture/kimi');
    expect(fresh.args).toEqual(['--auto']);
    const resumed = await planResume(project, workId, { ...session, providerSessionId: savedId });
    expect(resumed.args).toEqual(['--session', savedId, scheduled ? '--auto' : '-y']);
  }
});

it('uses OpenCode auto for writable launches and preserves the read-only rules on resume', async () => {
  for (const scheduled of [true, false]) {
    const { workId, session } = await createSession('opencode', { scheduled });
    for (const [plan, resume] of launchModes) {
      const current = { ...session, providerSessionId: resume ? 'ses_fixture' : null };
      const launch = await plan(project, workId, current);
      expect(launch.args).toEqual(['--server', OPENCODE_SERVER_URL_SLOT, '-s', current.providerSessionId ?? launch.providerSessionId, '--auto']);
      const readOnly = await plan(project, workId, current, { requiredPermissions: { readOnly: true } });
      expect(readOnly.args).toEqual(['--server', OPENCODE_SERVER_URL_SLOT, '-s', current.providerSessionId ?? readOnly.providerSessionId]);
      const { permissions } = JSON.parse(readOnly.opencodeServer!.env[OPENCODE_CONFIG_ENV]!);
      expect(permissions).toEqual([
        ...OPENCODE_READ_ONLY_DENY.map(action => ({ action, resource: '*', effect: 'deny' })),
        { action: 'parley_*', resource: '*', effect: 'allow' },
      ]);
    }
  }
});

it('keeps Grok on its host transport and passes the saved ID on resume', async () => {
  for (const scheduled of [true, false]) {
    const { workId, session } = await createSession('grok', { scheduled });
    for (const [plan, resume] of launchModes) {
      const current = { ...session, providerSessionId: resume ? savedId : null };
      const launch = await plan(project, workId, current, { grokAcp: true });
      expect(launch.args).toEqual(GROK_ACP_ARGS);
      expect(launch.grokAcp?.savedId).toBe(current.providerSessionId);
      expect(launch.grokAcp?.mcpServers.map(server => server.name)).toContain('parley');
    }
  }
});

it.each(['qwen', 'kimi', 'grok'])('does not start a scheduled read-only %s role without native enforcement', async provider => {
  const { workId, session } = await createSession(provider, { scheduled: true });
  const options: LaunchOptions = { grokAcp: true, requiredPermissions: { readOnly: true } };
  for (const [plan] of launchModes) {
    await expect(plan(project, workId, { ...session, providerSessionId: savedId }, options)).rejects.toThrow(/read-only|role-permissions-unavailable/);
  }
});
