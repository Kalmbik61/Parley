import { execFile } from 'node:child_process';
import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import { basename, dirname, isAbsolute, join, resolve } from 'node:path';
import { homedir } from 'node:os';
import { grokBlanketAllows, grokSubscriptionEnv } from '@parley/core';
import { HostError } from '../errors.js';
import type { PtyLaunch } from '../pty/pty-process.js';
import type { GrokMcpServer } from './transport.js';

interface NativeOptions {
  command: string;
  cwd: string;
  profile: string;
  /** `new` passes `--session-id`; `resume` passes `--resume`. */
  bind: 'new' | 'resume';
  sessionId: string;
  env: NodeJS.ProcessEnv;
  mcp: GrokMcpServer;
  /** The Parley session layer, passed as `--rules`. Empty or absent: no flag. */
  rules?: string;
  /** A trusted guest: the TUI approves every tool call itself. */
  alwaysApprove?: true;
  /** A flow stage that asks. The flag beats `[ui] permission_mode` of the human's config; only Parley's own tools never ask. */
  ask?: true;
  model?: string;
  /** Lean launch: keeps the project's Cursor-compatible MCP configs (`.cursor/mcp.json`) out of the TUI. */
  lean?: boolean;
}

export interface NativeGrokTerminal {
  launch: PtyLaunch;
  /** Absolute `leader.sock` path inside the private home. */
  socket: string;
  verify(): Promise<void>;
  dispose(): Promise<void>;
}

/** The xAI CLI recognizes Claude-compatible MCP config under HOME, but signs in under GROK_HOME. */
export async function prepareGrokTerminal(options: NativeOptions): Promise<NativeGrokTerminal> {
  if (process.platform === 'win32') throw new HostError('bad_request', 'Native Grok Terminal handoff is not available on Windows.');
  const { command, cwd, profile, bind, sessionId, mcp } = options;
  if (![command, cwd, profile, mcp.command].every(isAbsolute) || !/^[a-zA-Z0-9][a-zA-Z0-9_-]{0,127}$/.test(sessionId)) {
    throw new HostError('bad_request', 'Grok Terminal requires absolute paths and a valid saved conversation ID.');
  }
  const values = Object.fromEntries(mcp.env.map(({ name, value }) => [name, value]));
  if (mcp.name !== 'parley' || !values.PARLEY_WORK_DIR || !values.PARLEY_SESSION_ID || !values.PARLEY_AGENT_TOKEN) {
    throw new HostError('bad_request', 'Grok Terminal requires an authenticated session-scoped Parley MCP server.');
  }
  // Unix socket paths are short on macOS. mkdtemp creates a private 0700 directory.
  const temporaryHome = await mkdtemp('/tmp/parley-grok-');
  const dispose = () => rm(temporaryHome, { recursive: true, force: true });
  try {
    await writeFile(join(temporaryHome, '.claude.json'), JSON.stringify({
      mcpServers: { parley: { command: mcp.command, args: mcp.args, env: values } },
    }), { mode: 0o600, flag: 'wx' });
    // Grok reads Claude rules of its HOME, and there `ask` beats `allow` of any other file. No flag adds an `ask` rule.
    if (options.ask === true) {
      await mkdir(join(temporaryHome, '.claude'), { mode: 0o700 });
      await writeFile(join(temporaryHome, '.claude', 'settings.json'), JSON.stringify({ permissions: { ask: await grokBlanketAllows(profile, cwd) } }), { mode: 0o600, flag: 'wx' });
    }
  } catch {
    await dispose().catch(() => {});
    throw new HostError('internal', 'Could not prepare the private Grok Terminal profile.');
  }
  const env = { ...grokSubscriptionEnv(options.env), HOME: temporaryHome, GROK_HOME: profile };
  if (options.lean === true) Object.assign(env, { GROK_CURSOR_MCPS_ENABLED: '0' });
  const socket = join(temporaryHome, 'leader.sock');
  const args = ['--no-auto-update', '--leader-socket', socket, bind === 'new' ? '--session-id' : '--resume', sessionId];
  if (options.rules) args.push('--rules', options.rules);
  if (options.alwaysApprove === true) args.push('--always-approve');
  if (options.ask === true) args.push('--permission-mode', 'default', '--allow', 'MCPTool(parley__*)');
  if (options.model !== undefined) args.push('--model', options.model);
  return {
    launch: { cwd, command, args, env, provider: 'grok', grokTerminal: true },
    socket,
    verify: () => verifyMcp(command, cwd, env, mcp, join(temporaryHome, '.claude.json')),
    dispose,
  };
}

async function verifyMcp(command: string, cwd: string, env: NodeJS.ProcessEnv, mcp: GrokMcpServer, config: string): Promise<void> {
  const refused = () => new HostError('conflict', 'Grok did not confirm its private Parley MCP configuration.');
  try {
    const output = await new Promise<string>((resolve, reject) => {
      const proc = execFile(command, ['--no-auto-update', 'inspect', '--json'], {
        cwd, env, timeout: 5000, killSignal: 'SIGKILL', maxBuffer: 1024 * 1024, windowsHide: true,
      }, (error, stdout) => error === null ? resolve(stdout) : reject(refused()));
      proc.stdin?.on('error', () => {});
      proc.stdin?.end();
    });
    const list = record(JSON.parse(output))?.mcpServers;
    if (!Array.isArray(list)) throw refused();
    const matches = list.map(record).filter(item => item?.name === mcp.name);
    const server = matches[0];
    const source = record(server?.source);
    // This verified CLI reports config provenance, not argv or env. Both of the latter
    // come from the host-owned 0600 file whose canonical path is verified here.
    if (matches.length !== 1 || server?.target !== mcp.command || server.transport !== 'stdio'
      || server.compatibilityStatus !== 'enabled' || server.vendor !== 'claude'
      || source?.type !== 'claudeJson' || typeof source.path !== 'string' || !isAbsolute(source.path)
      || await realpath(source.path) !== await realpath(config)) throw refused();
  } catch {
    throw refused();
  }
}

function record(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : undefined;
}

/** Canonical before and after Grok creates the profile, including the macOS /var alias. */
export async function grokProfilePath(env: NodeJS.ProcessEnv = process.env): Promise<string> {
  let parent = resolve(homedir(), env.GROK_HOME || '.grok');
  const suffix: string[] = [];
  for (;;) {
    try { return join(await realpath(parent), ...suffix.reverse()); }
    catch (error) {
      const next = dirname(parent);
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT' || next === parent) throw error;
      suffix.push(basename(parent));
      parent = next;
    }
  }
}
