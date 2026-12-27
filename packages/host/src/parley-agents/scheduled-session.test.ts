import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, readdir, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { grantTrust, PROVIDERS } from '@parley/core';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { scheduledClaudeMcpServers, scheduledLaunchTrust, scheduledSessionProblem } from './scheduled-session.js';

let home: string;
let project: string;
let worktree: string;

beforeEach(async () => {
  home = await realpath(await mkdtemp(path.join(tmpdir(), 'parley-schedule-trust-')));
  project = path.join(home, 'project');
  worktree = path.join(home, 'worktree');
  await Promise.all([mkdir(project), mkdir(worktree)]);
  vi.stubEnv('HOME', home);
  vi.stubEnv('PARLEY_HOME', path.join(home, 'parley'));
  vi.stubEnv('CLAUDE_CONFIG_DIR', undefined);
  vi.stubEnv('QWEN_HOME', path.join(home, 'qwen'));
  vi.stubEnv('QWEN_CODE_TRUSTED_FOLDERS_PATH', path.join(home, 'qwen-trust.json'));
  vi.stubEnv('QWEN_CODE_SYSTEM_SETTINGS_PATH', path.join(home, 'qwen-system.json'));
  vi.stubEnv('QWEN_CODE_SYSTEM_DEFAULTS_PATH', path.join(home, 'qwen-system-defaults.json'));
  vi.stubEnv('KIMI_CODE_HOME', path.join(home, 'kimi'));
  vi.stubEnv('GROK_HOME', path.join(home, 'grok'));
  vi.stubEnv('KIMI_CODE_TRUST_WORKSPACE', undefined);
});

afterEach(async () => {
  vi.unstubAllEnvs();
  await rm(home, { force: true, recursive: true });
});

describe('scheduled provider trust', () => {
  it('uses explicit Qwen trust and inherits it only for a checked worktree with no refusal', async () => {
    const file = process.env.QWEN_CODE_TRUSTED_FOLDERS_PATH!;
    const provider = PROVIDERS.qwen;
    await writeFile(process.env.QWEN_CODE_SYSTEM_SETTINGS_PATH!, '{"security":{"folderTrust":{"enabled":true}}}');
    expect((await scheduledSessionProblem(provider, project))?.english).toContain('Trust the project folder');
    await writeFile(file, JSON.stringify({ [project]: 'TRUST_FOLDER' }));
    expect(await scheduledSessionProblem(provider, project)).toBeNull();
    expect(await scheduledLaunchTrust(provider, project, worktree)).toEqual({
      problem: null, qwenTrust: { [project]: 'TRUST_FOLDER', [worktree]: 'TRUST_FOLDER' },
    });
    await writeFile(file, JSON.stringify({ [project]: 'TRUST_FOLDER', [worktree]: 'DO_NOT_TRUST' }));
    expect((await scheduledLaunchTrust(provider, project, worktree)).problem?.english).toContain('Trust the project folder');
  });

  it('follows Qwen parent-folder rules and its disabled-by-default folder trust', async () => {
    const provider = PROVIDERS.qwen;
    expect(await scheduledSessionProblem(provider, project)).toBeNull();
    await writeFile(process.env.QWEN_CODE_SYSTEM_SETTINGS_PATH!, '{"security":{"folderTrust":{"enabled":true}}}');
    const file = process.env.QWEN_CODE_TRUSTED_FOLDERS_PATH!;
    await writeFile(file, JSON.stringify({ [project]: 'TRUST_PARENT' }));
    expect(await scheduledLaunchTrust(provider, project, worktree)).toEqual({ problem: null });
    await writeFile(file, JSON.stringify({ [project]: 'TRUST_PARENT', [home]: 'DO_NOT_TRUST' }));
    expect((await scheduledSessionProblem(provider, project))?.english).toContain('Trust the project folder');
  });

  it('uses the Kimi workspace receipt or the user policy without writing either', async () => {
    const provider = PROVIDERS.kimi;
    const profile = process.env.KIMI_CODE_HOME!;
    const dir = path.join(profile, 'workspace-trust');
    await mkdir(dir, { recursive: true });
    expect((await scheduledSessionProblem(provider, project))?.english).toContain('Trust the project folder');
    const hash = createHash('sha256').update(project).digest('hex').slice(0, 12);
    await writeFile(path.join(dir, `wd_project_${hash}`), JSON.stringify({ root: project, trustedAt: 1 }));
    expect(await scheduledSessionProblem(provider, project)).toBeNull();
    expect(await readdir(dir)).toEqual([`wd_project_${hash}`]);
    await expect(rm(path.join(profile, 'config.toml'))).rejects.toMatchObject({ code: 'ENOENT' });
    await writeFile(path.join(profile, 'config.toml'), '[workspace]\nrequire_trust = false\n');
    expect(await scheduledSessionProblem(provider, worktree)).toBeNull();
  });

  it('reads Kimi trust from the main checkout, as Kimi does, for a worktree and a subfolder', async () => {
    const provider = PROVIDERS.kimi;
    const dir = path.join(process.env.KIMI_CODE_HOME!, 'workspace-trust');
    const receipt = (folder: string) => path.join(dir,
      `wd_${path.basename(folder)}_${createHash('sha256').update(folder).digest('hex').slice(0, 12)}`);
    const git = (...args: string[]) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.invalid', '-C', project, ...args]);
    const copy = path.join(home, 'copy');
    const nested = path.join(project, 'nested');
    git('init', '-q');
    git('commit', '-q', '--allow-empty', '-m', 'base');
    git('worktree', 'add', '-q', '-b', 'copy', copy);
    await Promise.all([mkdir(nested), mkdir(dir, { recursive: true })]);
    await writeFile(receipt(copy), JSON.stringify({ root: copy, trustedAt: 1 }));
    expect((await scheduledLaunchTrust(provider, project, copy)).problem?.english).toContain('Trust the project folder');
    await writeFile(receipt(project), JSON.stringify({ root: project, trustedAt: 1 }));
    expect(await scheduledLaunchTrust(provider, project, copy)).toEqual({ problem: null });
    expect(await scheduledSessionProblem(provider, nested)).toBeNull();
    expect(await scheduledLaunchTrust(provider, nested, copy)).toEqual({ problem: null });
  });

  it('checks Claude trust in the selected custom profile', async () => {
    const configDir = path.join(home, 'provider');
    await mkdir(configDir);
    const provider = { ...PROVIDERS.claude, id: 'custom-example' as const, runner: { ...PROVIDERS.claude.runner, configDir } };
    await writeFile(path.join(home, '.claude.json'), JSON.stringify({ projects: { [project]: { hasTrustDialogAccepted: true } } }));
    expect((await scheduledSessionProblem(provider, project))?.english).toContain('Claude Code profile');
    await writeFile(path.join(configDir, '.config.json'), JSON.stringify({
      projects: { [project]: { hasTrustDialogAccepted: true } },
      mcpServers: { 'legacy-native': { command: 'stub' } },
    }));
    expect(await scheduledSessionProblem(provider, project)).toBeNull();
    expect(await scheduledClaudeMcpServers(provider, project)).toEqual(['legacy-native']);
  });

  it('admits exact Parley consent without modifying Claude and requires the actual spawn profile', async () => {
    const file = path.join(home, '.claude.json');
    await grantTrust(home, 'window');
    expect((await scheduledSessionProblem(PROVIDERS.claude, project))?.english).toContain('Trust the project folder');
    await grantTrust(project, 'window');
    expect(await scheduledSessionProblem(PROVIDERS.claude, project)).toBeNull();
    await expect(readFile(file, 'utf8')).rejects.toMatchObject({ code: 'ENOENT' });

    const native = JSON.stringify({ projects: { [home]: { hasTrustDialogAccepted: true } } });
    await writeFile(file, native);
    expect(await scheduledLaunchTrust(PROVIDERS.claude, project, project, undefined, { HOME: home })).toEqual({ problem: null });
    const result = await scheduledLaunchTrust(PROVIDERS.claude, project, project, undefined, { HOME: worktree });
    expect(result.problem?.english).toContain('could not confirm project folder trust');
    expect(await readFile(file, 'utf8')).toBe(native);
  });

  it('takes only the trust Grok itself reads: the main checkout in Git, the very folder outside it', async () => {
    const git = (cwd: string, ...args: string[]) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.invalid', '-C', cwd, ...args], { stdio: 'ignore' });
    const [nested, sub, plain, linked] = [path.join(project, 'nested'), path.join(project, 'sub'), path.join(home, 'plain'), path.join(home, 'linked')];
    await Promise.all([nested, sub, path.join(plain, 'sub')].map(dir => mkdir(dir, { recursive: true })));
    for (const repository of [project, nested]) {
      git(repository, 'init', '-q');
      git(repository, 'commit', '-q', '--allow-empty', '-m', 'base');
    }
    git(project, 'worktree', 'add', '-q', '--detach', linked);
    const profile = process.env.GROK_HOME!;
    await mkdir(profile);
    // Each row is what `grok inspect` of Grok 1.0.116 says about these folders with these records.
    const trusted = async (records: Record<string, boolean>) => {
      await writeFile(path.join(profile, 'trusted_folders.toml'),
        Object.entries(records).map(([folder, value]) => `[folders.${JSON.stringify(folder)}]\ntrusted = ${value}\ndecided_at = 1\n`).join('\n'));
      const folders = { project, sub, linked, nested, plain, plainSub: path.join(plain, 'sub') };
      const open = await Promise.all(Object.entries(folders).map(async ([name, folder]) => (await scheduledSessionProblem(PROVIDERS.grok, folder) === null ? [name] : [])));
      return open.flat();
    };
    expect(await trusted({ [project]: true, [plain]: true })).toEqual(['project', 'sub', 'linked', 'plain']);
    expect(await trusted({ [home]: true, [sub]: true, [linked]: true })).toEqual([]);
    expect(await trusted({ [project]: true, [sub]: false, [linked]: false })).toEqual(['project', 'sub', 'linked']);
    expect(await trusted({ [project]: false, [nested]: true })).toEqual(['nested']);
    expect(await scheduledLaunchTrust(PROVIDERS.grok, nested, worktree)).toEqual({ problem: null });
    expect((await scheduledLaunchTrust(PROVIDERS.grok, project, worktree)).problem?.english).toContain('Trust the project folder');
  });

  it('uses ordinary OpenCode startup without a provider-specific trust gate', async () => {
    expect(await scheduledSessionProblem(PROVIDERS.opencode, project)).toBeNull();
  });
});
