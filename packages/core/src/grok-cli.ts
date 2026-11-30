import { execFile, spawn } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import { homedir, tmpdir } from 'node:os';
import path from 'node:path';
import { CLI_TOOLS, GROK_MIN_VERSION, parseGrokVersion } from './cli-tools.js';
import { isNewer } from './cli-updates.js';
import { resolveRunnerBinary } from './work/find-binary.js';

export const GROK_ACP_ARGS = ['--no-auto-update', 'agent', '--no-leader', 'stdio'] as const;
const TIMEOUT_MS = 3_000;
const MAX_REPLY_BYTES = 64 * 1024;

/** Keep the CLI's local profile, but never pass API keys, host tokens, or model/service overrides. */
export function grokSubscriptionEnv(source: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const allowed = /^(?:HOME|USER|LOGNAME|USERPROFILE|APPDATA|LOCALAPPDATA|PATH|PATHEXT|SYSTEMROOT|WINDIR|COMSPEC|SHELL|TMPDIR|TMP|TEMP|TERM|COLORTERM|LANG|LC_[A-Z_]+|GROK_HOME)$/i;
  return Object.fromEntries(Object.entries(source).filter(([key]) => allowed.test(key)));
}

export function probeGrokVersion(binary: string, env: NodeJS.ProcessEnv, timeoutMs = TIMEOUT_MS): Promise<string | null> {
  return new Promise((resolve) => {
    const child = execFile(binary, CLI_TOOLS.grok.smokeArgs, {
      env: grokSubscriptionEnv(env), timeout: timeoutMs, killSignal: 'SIGKILL', maxBuffer: MAX_REPLY_BYTES, windowsHide: true,
    }, (error, stdout) => resolve(error === null ? parseGrokVersion(stdout) : null));
    child.stdin?.on('error', () => {});
    child.stdin?.end();
  });
}

/** One bounded handshake. No authentication request, session, prompt or raw CLI output. */
async function initializeGrok(binary: string, env: NodeJS.ProcessEnv, cwd: string, timeoutMs: number): Promise<{ cachedLogin: boolean } | null> {
  const ownGroup = process.platform !== 'win32';
  const child = spawn(binary, GROK_ACP_ARGS, { cwd, env, detached: ownGroup, stdio: ['pipe', 'pipe', 'ignore'], windowsHide: true });
  return new Promise((resolve) => {
    let result: { cachedLogin: boolean } | null = null;
    let bytes = 0;
    let pending = '';
    const stop = (): void => {
      try {
        if (ownGroup && child.pid !== undefined) process.kill(-child.pid, 'SIGKILL');
        else child.kill('SIGKILL');
      } catch {
        // The process group may already have exited.
      }
      child.stdin.destroy();
      child.stdout.destroy();
    };
    const timer = setTimeout(stop, timeoutMs);
    child.on('error', stop);
    child.on('close', () => {
      clearTimeout(timer);
      resolve(result);
    });
    child.stdin.on('error', stop);
    child.stdout.setEncoding('utf8').on('data', (chunk: string) => {
      bytes += Buffer.byteLength(chunk);
      if (bytes > MAX_REPLY_BYTES) return stop();
      pending += chunk;
      let newline: number;
      while ((newline = pending.indexOf('\n')) !== -1) {
        const line = pending.slice(0, newline);
        pending = pending.slice(newline + 1);
        try {
          const response = JSON.parse(line);
          if (response?.id !== 1 || response.jsonrpc !== '2.0') continue;
          if (response.method === undefined && response.error === undefined && response.result?.protocolVersion === 1) {
            const methods: unknown = response.result.authMethods;
            result = {
              cachedLogin: Array.isArray(methods) && methods.some((method: unknown) =>
                typeof method === 'object' && method !== null && 'id' in method && method.id === 'cached_token'),
            };
          }
          return stop();
        } catch {
          // Non-JSON stdout is not an ACP v1 response.
        }
      }
    });
    child.stdin.write(JSON.stringify({
      jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: 1, clientCapabilities: {} },
    }) + '\n');
  });
}

export type GrokCliProbe =
  | { status: 'missing'; binary: null; version: null }
  | { status: 'unsupported'; binary: string; version: string | null }
  | { status: 'supported'; binary: string; version: string };

const pendingProbes = new WeakMap<NodeJS.ProcessEnv, Promise<GrokCliProbe>>();

export function probeGrokCli(env: NodeJS.ProcessEnv = process.env, timeoutMs = TIMEOUT_MS): Promise<GrokCliProbe> {
  if (timeoutMs !== TIMEOUT_MS) return runGrokCliProbe(env, timeoutMs);
  const pending = pendingProbes.get(env);
  if (pending !== undefined) return pending;
  const probe = runGrokCliProbe(env, timeoutMs).finally(() => pendingProbes.delete(env));
  pendingProbes.set(env, probe);
  return probe;
}

async function runGrokCliProbe(env: NodeJS.ProcessEnv, timeoutMs: number): Promise<GrokCliProbe> {
  const found = await resolveRunnerBinary('grok', env).catch(() => null);
  if (found === null) return { status: 'missing', binary: null, version: null };
  const binary = found.path;
  const version = await probeGrokVersion(binary, env, timeoutMs);
  if (version === null || isNewer(version, GROK_MIN_VERSION)) return { status: 'unsupported', binary, version };

  const initialize = await withGrokProbeDirectory((cwd) => initializeGrok(binary, {
    ...grokSubscriptionEnv(env), HOME: cwd, USERPROFILE: cwd, GROK_HOME: path.join(cwd, '.grok'),
  }, cwd, timeoutMs));
  return { status: initialize === null ? 'unsupported' : 'supported', binary, version };
}

/** With the CLI's local profile, distinguish a cache hint from actual subscription verification. */
export async function probeGrokLoginHint(binary: string, env: NodeJS.ProcessEnv = process.env): Promise<boolean | null> {
  const clean = grokSubscriptionEnv(env);
  const profile = path.resolve(homedir(), clean.GROK_HOME || '.grok');
  const initialize = await withGrokProbeDirectory((cwd) => initializeGrok(binary, { ...clean, GROK_HOME: profile }, cwd, TIMEOUT_MS));
  return initialize?.cachedLogin ?? null;
}

async function withGrokProbeDirectory<T>(probe: (cwd: string) => Promise<T | null>): Promise<T | null> {
  const cwd = await mkdtemp(path.join(tmpdir(), 'parley-grok-acp-')).catch(() => null);
  if (cwd === null) return null;
  try {
    return await probe(cwd);
  } catch {
    return null;
  } finally {
    await rm(cwd, { recursive: true, force: true }).catch(() => {});
  }
}
