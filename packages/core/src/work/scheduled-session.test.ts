import { mkdir, mkdtemp, realpath, rm, symlink } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { PROVIDERS } from '../providers.js';
import { scheduledClaudePermissions, scheduledCodexConfigArgs, scheduledCodexPolicy, scheduledSessionAllowed, scheduledSessionVersionAllowed } from './scheduled-session.js';

afterEach(() => vi.unstubAllEnvs());

describe('scheduledSessionAllowed', () => {
  it('admits stock Claude Code, GLM and Codex runners', () => {
    for (const entry of [PROVIDERS.claude, PROVIDERS.glm, PROVIDERS.codex]) {
      vi.stubEnv(`PARLEY_${entry.runner.command.toUpperCase()}_BIN`, undefined);
      vi.stubEnv(`HARNAS_${entry.runner.command.toUpperCase()}_BIN`, undefined);
      expect(scheduledSessionAllowed(entry)).toBe(true);
    }
  });

  it('rejects unsupported providers, relabeled runners and launch overrides', () => {
    vi.stubEnv('PARLEY_CODEX_BIN', undefined);
    vi.stubEnv('HARNAS_CODEX_BIN', undefined);
    const codex = PROVIDERS.codex;
    for (const entry of [PROVIDERS.kimi, PROVIDERS.qwen, PROVIDERS.grok, PROVIDERS.opencode,
      { ...codex, id: 'another-codex' },
      { ...codex, runner: { ...codex.runner, command: '/custom/codex' } },
      { ...codex, runner: { ...codex.runner, resumeArgs: ['--yolo'] } },
      { ...codex, runner: { ...codex.runner, args: [] } },
    ]) {
      expect(scheduledSessionAllowed(entry)).toBe(false);
    }
    vi.stubEnv('HARNAS_CODEX_BIN', '');
    expect(scheduledSessionAllowed(codex)).toBe(false);
  });
});

it('preserves a stricter read-only role in both native profiles', () => {
  const claude = scheduledClaudePermissions(true);
  expect(claude.allow).toEqual(['Read', 'Glob', 'Grep', 'mcp__parley__report', 'mcp__parley__check_inbox', 'mcp__parley__wait_for']);
  expect(claude.deny).toEqual(expect.arrayContaining(['Write', 'Edit', 'NotebookEdit']));
  const codex = scheduledCodexPolicy(true);
  expect(codex).toContain('permissions.parley-scheduled={filesystem={":root"="read"},network={enabled=false}}');
  expect(codex).toContain('approval_policy="never"');
});

it('requires versions that support the native write boundary', () => {
  expect(scheduledSessionVersionAllowed(PROVIDERS.claude, '2.1.313 (Claude Code)')).toBe(false);
  expect(scheduledSessionVersionAllowed(PROVIDERS.claude, '2.1.314 (Claude Code)')).toBe(true);
  expect(scheduledSessionVersionAllowed(PROVIDERS.codex, 'codex-cli 0.177.0')).toBe(false);
  expect(scheduledSessionVersionAllowed(PROVIDERS.codex, 'codex-cli 0.177.1')).toBe(true);
  expect(scheduledSessionVersionAllowed(PROVIDERS.codex, null)).toBe(false);
});

it.each(['canonical', 'aliased'] as const)('checks a missing Codex home against the canonical project (%s path)', async (kind) => {
  const root = await mkdtemp(path.join(tmpdir(), 'parley-scheduled-home-'));
  try {
    const canonical = await realpath(root);
    const project = path.join(canonical, 'project');
    const alias = path.join(canonical, 'alias');
    await mkdir(project);
    await symlink(canonical, alias, 'dir');
    const base = kind === 'canonical' ? canonical : alias;
    vi.stubEnv('CODEX_HOME', path.join(base, 'project', 'missing-parent', 'profile'));
    await expect(scheduledCodexConfigArgs(project)).rejects.toThrow('configuration is incompatible');

    vi.stubEnv('CODEX_HOME', path.join(base, 'missing-parent', 'profile'));
    await expect(scheduledCodexConfigArgs(project)).resolves.toEqual([]);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
