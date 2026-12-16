import { lstat, realpath } from 'node:fs/promises';
import {
  claudeTokenAdapter, findRunnerBinary, guestProviderProblem, guestRoleProblem, readClaudeToken, workSettingsJson,
} from '@parley/core';
import { refKey, type SessionRef } from '@parley/protocol';
import {
  guestSandboxProblem, ownSandboxProblem, OWN_SANDBOX_DEFAULT_GATE, prepareOwnSandboxRun,
  type OwnSandboxGate, type OwnSandboxRunInput,
} from '../own-sandbox/run.js';
import { guestUnavailable, type GuestSessionRuntime } from './session.js';
import { GUEST_CLAUDE_VERSIONS } from './claude-versions.js';
import { protectedSuffixLength } from './redact.js';

export interface GuestInteractiveOptions {
  gate?: OwnSandboxGate;
  home?: string;
  readToken?: typeof readClaudeToken;
  prepare?: typeof prepareOwnSandboxRun;
  sandboxProblem?: typeof guestSandboxProblem;
  readyTimeoutMs?: number;
}

/** Launch state exists before spawn: early authenticated hooks cannot race its registration. */
export function createGuestInteractiveRuntime(options: GuestInteractiveOptions = {}) {
  const runs = new Map<string, { ready: boolean; ended: boolean; started: Promise<void>; signal(): void; secrets: Buffer[] }>();
  const readToken = options.readToken ?? readClaudeToken;
  const sandboxProblem = options.sandboxProblem ?? guestSandboxProblem;
  const runtime: GuestSessionRuntime & {
    onHook(ref: SessionRef, body: Record<string, unknown>): void;
    isReady(ref: SessionRef): boolean;
    hasRun(ref: SessionRef): boolean;
    waitUntilReady(ref: SessionRef): Promise<void>;
  } = {
    async check(input) {
      const problem = guestProviderProblem(input.entry) ?? guestRoleProblem(input.role)
        ?? (GUEST_CLAUDE_VERSIONS.includes(input.cliVersion ?? '') ? null
          : `Guest Chat is verified only with Claude Code ${GUEST_CLAUDE_VERSIONS.join(' or ')}`);
      if (problem !== null) return { available: false, reason: problem };
      if (await readToken() === null) return { available: false, reason: 'Connect a separate Claude agent sign-in token before starting Guest Chat' };
      const ordinary = await ownSandboxProblem(options.gate ?? OWN_SANDBOX_DEFAULT_GATE);
      if (ordinary !== null) return { available: false, reason: ordinary.reason };
      const cli = await findRunnerBinary(input.entry.runner.command);
      const guest = await sandboxProblem({ adapter: claudeTokenAdapter, cli });
      return guest === null ? { available: true } : { available: false, reason: guest };
    },
    async prepareLaunch({ ref, session, mode, command, args, env, hookUrl }) {
      if (mode !== 'launch' || session.lifecycle !== 'pending' || session.workspace?.kind !== 'clone') {
        throw guestUnavailable('The guest agent cannot restart or change mode');
      }
      const token = await readToken();
      if (token === null) throw guestUnavailable('The separate Claude agent sign-in token is missing');
      const receiver = new URL(hookUrl);
      const readOnly = session.role?.source === 'builtin' && session.role.name === 'planner';
      const settings = workSettingsJson({ guest: { readOnly }, hookUrl });
      if (!args.includes('--settings') || args[args.indexOf('--settings') + 1] !== settings || env.PARLEY_HOOK_TOKEN === undefined
        || receiver.hostname !== '127.0.0.1' || receiver.protocol !== 'http:' || Number(receiver.port) <= 0) {
        throw guestUnavailable('The guest agent needs its authenticated Chat settings');
      }
      const problem = await ownSandboxProblem(options.gate ?? OWN_SANDBOX_DEFAULT_GATE);
      if (problem !== null) throw guestUnavailable(problem.reason);
      const guestProblem = await sandboxProblem({ adapter: claudeTokenAdapter, cli: command });
      if (guestProblem !== null) throw guestUnavailable(guestProblem);
      const startupConfig = '/private/etc/ssl/openssl.cnf';
      try {
        if (!(await lstat(startupConfig)).isFile() || await realpath(startupConfig) !== startupConfig) throw new Error('unsafe-startup-config');
      } catch { throw guestUnavailable('The guest startup needs the regular system OpenSSL configuration file without links'); }
      const key = refKey(ref);
      if (runs.has(key)) throw guestUnavailable('The isolated guest agent is already starting');
      let signal = () => {};
      const state = { ready: false, ended: false, started: new Promise<void>(resolve => { signal = resolve; }), signal: () => signal(),
        secrets: [Buffer.from(env.PARLEY_HOOK_TOKEN)] };
      runs.set(key, state);
      const dispose = () => {
        state.ended = true;
        state.signal();
        if (runs.get(key) === state) runs.delete(key);
        for (const secret of state.secrets) secret.fill(0);
        state.secrets.length = 0;
      };
      try {
        const input: OwnSandboxRunInput = {
          adapter: claudeTokenAdapter, clonePath: session.workspace.path, projectPath: ref.projectPath,
          hostPort: Number(receiver.port),
          inherited: process.env, planEnv: { PARLEY_SESSION_ID: ref.sessionId, PARLEY_HOOK_TOKEN: env.PARLEY_HOOK_TOKEN },
          cli: command, args, token, guest: { readOnly },
          extraRead: [startupConfig],
          onSecrets(lines) {
            for (const line of lines) {
              const value = Buffer.from(line);
              if (!state.secrets.some(secret => secret.equals(value))) state.secrets.push(value);
            }
          },
          ...(options.home === undefined ? {} : { home: options.home }),
        };
        const run = await (options.prepare ?? prepareOwnSandboxRun)(input);
        let finished: Promise<string | null> | undefined;
        return { ...run, finish(exit) {
          dispose();
          return finished ??= run.finish(exit);
        } };
      } catch (error) {
        dispose();
        throw error;
      }
    },
    onHook(ref, body) {
      const state = runs.get(refKey(ref));
      if (state !== undefined && !state.ended && (body.hook_event_name === 'SessionStart' || body.hook_event_name === 'UserPromptSubmit')) {
        state.ready = true;
        state.signal();
      }
    },
    isReady: ref => runs.get(refKey(ref))?.ready === true,
    hasRun: ref => runs.has(refKey(ref)),
    containsSecret(ref, bytes) {
      const data = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
      return runs.get(refKey(ref))?.secrets.some(secret => data.includes(secret)) === true;
    },
    protectedSuffixBytes(ref, bytes) {
      const state = runs.get(refKey(ref));
      return state !== undefined && !state.ended ? protectedSuffixLength(state.secrets, bytes) : 0;
    },
    async waitUntilReady(ref) {
      const state = runs.get(refKey(ref));
      if (state === undefined) throw guestUnavailable('The isolated guest agent did not start');
      let timer: ReturnType<typeof setTimeout> | undefined;
      try {
        await Promise.race([state.started, new Promise<void>(resolve => { timer = setTimeout(resolve, options.readyTimeoutMs ?? 20_000); })]);
        if (!state.ready || state.ended) throw guestUnavailable('The isolated guest agent did not become ready');
      } finally { clearTimeout(timer); }
    },
  };
  return runtime;
}
