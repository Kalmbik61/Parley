import * as fs from 'node:fs/promises';
import { access, mkdir, mkdtemp, readFile, readdir, realpath, rm, stat, symlink, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { tmpdir } from 'node:os';
import { expect, it, vi } from 'vitest';
import { grokProfilePath, prepareGrokTerminal } from './native-terminal.js';

vi.mock('node:fs/promises', async importOriginal => ({
  ...await importOriginal<typeof import('node:fs/promises')>(),
}));

const input = {
  command: '/usr/bin/grok',
  cwd: '/project',
  profile: '/profile/.grok',
  bind: 'resume' as const,
  sessionId: 'saved-native-id',
  env: { HOME: '/profile', PATH: '/usr/bin', XAI_API_KEY: 'synthetic-key' },
  mcp: { name: 'parley', command: '/usr/bin/node', args: ['/parley/server.js'], env: [
    { name: 'PARLEY_WORK_DIR', value: '/work' },
    { name: 'PARLEY_SESSION_ID', value: 's-01' },
    { name: 'PARLEY_AGENT_TOKEN', value: 'synthetic-capability' },
  ] },
};

it('prepares one private native Terminal with the same profile and scoped MCP', async () => {
  const terminal = await prepareGrokTerminal(input);
  const home = terminal.launch.env.HOME!;
  try {
    expect(home).not.toBe(input.env.HOME);
    expect((await stat(home)).mode & 0o777).toBe(0o700);
    expect(terminal.launch.env.GROK_HOME).toBe(input.profile);
    expect(terminal.launch.env.XAI_API_KEY).toBeUndefined();
    expect(terminal.socket).toBe(path.join(home, 'leader.sock'));
    expect(terminal.launch.args).toEqual(['--no-auto-update', '--leader-socket', terminal.socket, '--resume', 'saved-native-id']);
    const config = path.join(home, '.claude.json');
    expect((await stat(config)).mode & 0o777).toBe(0o600);
    expect(JSON.parse(await readFile(config, 'utf8'))).toEqual({ mcpServers: { parley: {
      command: '/usr/bin/node', args: ['/parley/server.js'],
      env: { PARLEY_WORK_DIR: '/work', PARLEY_SESSION_ID: 's-01', PARLEY_AGENT_TOKEN: 'synthetic-capability' },
    } } });
  } finally {
    await terminal.dispose();
  }
  await expect(access(home)).rejects.toMatchObject({ code: 'ENOENT' });
});

it('lean: disables Cursor-compatible MCP configs without touching the Claude-compatible ones', async () => {
  const terminal = await prepareGrokTerminal({ ...input, lean: true });
  try {
    expect(terminal.launch.env.GROK_CURSOR_MCPS_ENABLED).toBe('0');
    // `GROK_CLAUDE_MCPS_ENABLED=0` would cut the private `.claude.json` — the only route of `parley`.
    expect(terminal.launch.env.GROK_CLAUDE_MCPS_ENABLED).toBeUndefined();
  } finally {
    await terminal.dispose();
  }
  const plain = await prepareGrokTerminal(input);
  try {
    expect(plain.launch.env.GROK_CURSOR_MCPS_ENABLED).toBeUndefined();
  } finally {
    await plain.dispose();
  }
});

it('passes a new conversation id on the leader socket instead of --resume', async () => {
  const sessionId = '11111111-1111-4111-8111-111111111111';
  const terminal = await prepareGrokTerminal({ ...input, bind: 'new', sessionId });
  try {
    expect(terminal.socket).toBe(path.join(terminal.launch.env.HOME!, 'leader.sock'));
    expect(terminal.launch.args).toEqual(['--no-auto-update', '--leader-socket', terminal.socket, '--session-id', sessionId]);
    expect(terminal.launch.grokTerminal).toBe(true);
  } finally {
    await terminal.dispose();
  }
});

it('passes the session layer with --rules and omits the flag for an empty layer', async () => {
  const rules = 'Synthetic Parley rules.\nSecond line.';
  const terminal = await prepareGrokTerminal({ ...input, rules });
  try {
    expect(terminal.launch.args).toEqual(['--no-auto-update', '--leader-socket', terminal.socket, '--resume', 'saved-native-id', '--rules', rules]);
  } finally {
    await terminal.dispose();
  }
  const empty = await prepareGrokTerminal({ ...input, rules: '' });
  try {
    expect(empty.launch.args).not.toContain('--rules');
    expect(empty.launch.args.at(-1)).toBe('saved-native-id');
  } finally {
    await empty.dispose();
  }
});

it('leaves the supplied user HOME and Grok profile unchanged, with a fresh HOME per launch', async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'parley-grok-user-home-'));
  const home = path.join(root, 'home');
  const profile = path.join(home, '.grok');
  const terminals: Awaited<ReturnType<typeof prepareGrokTerminal>>[] = [];
  const snapshot = async (dir: string): Promise<unknown[]> => Promise.all(
    (await readdir(dir)).sort().map(async name => {
      const file = path.join(dir, name);
      const info = await stat(file);
      return [name, info.mode, info.size, info.mtimeMs,
        info.isDirectory() ? await snapshot(file) : await readFile(file, 'utf8')];
    }),
  );
  try {
    await mkdir(profile, { recursive: true });
    await writeFile(path.join(home, '.claude.json'), '{"user":"untouched"}');
    await writeFile(path.join(profile, 'settings.json'), '{"profile":"untouched"}');
    const before = await snapshot(home);
    const env = { ...input.env, HOME: home, GROK_HOME: profile };
    const originalEnv = { ...env };
    for (let i = 0; i < 2; i++) terminals.push(await prepareGrokTerminal({ ...input, env, profile }));
    const temporaryHomes = terminals.map(item => item.launch.env.HOME!);
    expect(new Set(temporaryHomes).size).toBe(2);
    for (const temporaryHome of temporaryHomes) {
      expect(temporaryHome).toMatch(/^\/tmp\/parley-grok-[^/]+$/);
      expect(await realpath(temporaryHome)).not.toBe(await realpath(home));
      expect((await stat(temporaryHome)).mode & 0o777).toBe(0o700);
      expect((await stat(path.join(temporaryHome, '.claude.json'))).mode & 0o777).toBe(0o600);
    }
    expect(env).toEqual(originalEnv);
    expect(await snapshot(home)).toEqual(before);
    for (const terminal of terminals) await terminal.dispose();
    for (const temporaryHome of temporaryHomes) await expect(access(temporaryHome)).rejects.toMatchObject({ code: 'ENOENT' });
    expect(await snapshot(home)).toEqual(before);
  } finally {
    for (const terminal of terminals) await terminal.dispose();
    await rm(root, { recursive: true, force: true });
  }
});

it('removes the private HOME when config creation fails', async () => {
  const remove = vi.spyOn(fs, 'rm');
  const write = vi.spyOn(fs, 'writeFile').mockRejectedValueOnce(new Error('synthetic write failure'));
  try {
    await expect(prepareGrokTerminal(input)).rejects.toMatchObject({ code: 'internal' });
    expect(remove).toHaveBeenCalledTimes(1);
    const temporaryHome = remove.mock.calls[0]![0] as string;
    expect(temporaryHome).toMatch(/^\/tmp\/parley-grok-[^/]+$/);
    await expect(access(temporaryHome)).rejects.toMatchObject({ code: 'ENOENT' });
  } finally {
    write.mockRestore();
    remove.mockRestore();
  }
});

it('refuses ambiguous native IDs and unscoped MCP launch definitions', async () => {
  await expect(prepareGrokTerminal({ ...input, sessionId: '--model' })).rejects.toMatchObject({ code: 'bad_request' });
  await expect(prepareGrokTerminal({ ...input, mcp: { ...input.mcp, command: 'node' } })).rejects.toMatchObject({ code: 'bad_request' });
});


it('binds a missing profile to the canonical ancestor, before and after the CLI creates it', async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'parley-grok-profile-'));
  try {
    const actual = path.join(root, 'actual');
    const alias = path.join(root, 'alias');
    await mkdir(actual);
    await symlink(actual, alias);
    const env = { GROK_HOME: path.join(alias, 'missing', '.grok') };
    const before = await grokProfilePath(env);
    await mkdir(env.GROK_HOME, { recursive: true });
    expect(await grokProfilePath(env)).toBe(before);
    expect(before).toBe(await realpath(env.GROK_HOME));
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

it.each(['enabled', 'disabled'])('checks native MCP provenance without logging inspect data (%s)', async (status) => {
  const root = await mkdtemp(path.join(tmpdir(), 'parley-grok-inspect-'));
  try {
    const command = path.join(root, 'grok');
    await writeFile(command, `#!${process.execPath}
const path = require('node:path');
console.log(JSON.stringify({mcpServers:[{name:'parley',transport:'stdio',target:'/usr/bin/node',
  source:{type:'claudeJson',path:path.join(process.env.HOME,'.claude.json')},
  compatibilityStatus: ${JSON.stringify(status)}, vendor:'claude'}]}));
`, { mode: 0o700 });
    const terminal = await prepareGrokTerminal({ ...input, command, cwd: root });
    try {
      if (status === 'enabled') await expect(terminal.verify()).resolves.toBeUndefined();
      else await expect(terminal.verify()).rejects.toMatchObject({ code: 'conflict' });
    } finally {
      await terminal.dispose();
    }
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

it('a flow stage names its mode and model and asks about what the human allowed without conditions', async () => {
  const profile = await mkdtemp(path.join(tmpdir(), 'parley-grok-profile-'));
  await writeFile(path.join(profile, 'config.toml'), '[ui]\npermission_mode = "always-approve"\n[permission]\nallow = ["Bash", "Edit(src/**)"]\n');
  const terminal = await prepareGrokTerminal({ ...input, profile, ask: true, model: 'grok-4.6' });
  try {
    expect(terminal.launch.args.slice(5)).toEqual(['--permission-mode', 'default', '--allow', 'MCPTool(parley__*)', '--model', 'grok-4.6']);
    expect(JSON.parse(await readFile(path.join(terminal.launch.env.HOME!, '.claude', 'settings.json'), 'utf8'))).toEqual({ permissions: { ask: ['Bash'] } });
  } finally {
    await terminal.dispose();
    await rm(profile, { recursive: true });
  }
});
