import { access, mkdir, mkdtemp, readFile, realpath, rm, stat, symlink, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { tmpdir } from 'node:os';
import { expect, it } from 'vitest';
import { grokProfilePath, prepareGrokTerminal } from './native-terminal.js';

const input = {
  command: '/usr/bin/grok',
  cwd: '/project',
  profile: '/profile/.grok',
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
    expect(terminal.launch.args).toEqual(['--no-auto-update', '--leader-socket', path.join(home, 'leader.sock'), '--resume', 'saved-native-id']);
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
