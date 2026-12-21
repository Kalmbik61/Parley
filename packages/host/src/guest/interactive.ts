import { lstat, realpath } from 'node:fs/promises';
import { userInfo } from 'node:os';
import path from 'node:path';
import {
  buildRoleCatalog, claudeTokenAdapter, findRunnerBinary, guestProviderGate, guestResumedRelaunch, guestRoleProblem, guestLaunchRole, isClaudeCode, ownCopyKind,
  ownCopyBlock, feedSupported, OwnLoginError, PROVIDERS, readClaudeToken, resolveRoleChoice, roleId, sessionRole, workPaths, workSettingsJson,
} from '@parley/core';
import { refKey, type GuestAgentStatus, type SessionRef } from '@parley/protocol';
import {
  guestSandboxProblem, ownSandboxProblem, OWN_SANDBOX_DEFAULT_GATE, prepareOwnSandboxRun,
  type OwnSandboxGate, type OwnSandboxRunInput,
} from '../own-sandbox/run.js';
import { guestUnavailable, type GuestSessionRuntime } from './session.js';
import { GUEST_CLAUDE_MIN_VERSION, guestClaudeVersionSupported } from './claude-versions.js';
import { protectedSuffixLength } from './redact.js';
import { createGuestStructuredProcess, GuestProviderError } from './structured.js';
import { watchGuestCodex } from './codex-rollout.js';
import { createGuestOpenCodeProcess, createOpenCodeEndpoint } from './opencode.js';
import type { HeldLogins } from '../own-sandbox/held-login.js';
import { guestClaudeFileToken, readClaudeKeychain, type ClaudeKeychain } from './claude-login.js';
import { guestSandboxAdapter } from './adapters.js';
import { checkOwnLogin } from '../own-sandbox/login.js';

export interface GuestInteractiveOptions {
  gate?: OwnSandboxGate;
  home?: string;
  readToken?: typeof readClaudeToken;
  /** Claude Code's macOS keychain; by default only for the real home: a test home never reads the machine's sign-in or its CLAUDE_CONFIG_DIR. */
  keychain?: ClaudeKeychain;
  prepare?: typeof prepareOwnSandboxRun;
  sandboxProblem?: typeof guestSandboxProblem;
  findBinary?: typeof findRunnerBinary;
  readyTimeoutMs?: number;
  logins?: HeldLogins;
}

/** Launch state exists before spawn: early authenticated hooks cannot race its registration. */
export function createGuestInteractiveRuntime(options: GuestInteractiveOptions = {}) {
  type Structured = ReturnType<typeof createGuestStructuredProcess>;
  type Codex = ReturnType<typeof watchGuestCodex>;
  type Run = { ready: boolean; ended: boolean; started: Promise<void>; signal(): void; secrets: Buffer[]; structured?: Structured; codex?: Codex };
  const runs = new Map<string, Run>();
  const lastAgentStatus = new Map<string, GuestAgentStatus>();
  const readToken = options.readToken ?? readClaudeToken;
  const keychain = options.keychain ?? (options.home === undefined ? readClaudeKeychain : undefined);
  const claudeEnv = options.home === undefined ? process.env : {};
  const tokenFor = async (entry: Parameters<typeof guestClaudeFileToken>[0]) => entry.account === undefined
    ? await readToken() ?? await guestClaudeFileToken(entry, options.home, keychain, claudeEnv) : await guestClaudeFileToken(entry, options.home, keychain, claudeEnv);
  const adapterFor = (entry: Parameters<typeof guestClaudeFileToken>[0], model: string | null) => entry.account === undefined
    ? guestSandboxAdapter(entry, model) : { ...claudeTokenAdapter, provider: entry.id };
  const sandboxProblem = options.sandboxProblem ?? guestSandboxProblem;
  const findBinary = options.findBinary ?? findRunnerBinary;
  const runtime: GuestSessionRuntime & {
    onHook(ref: SessionRef, body: Record<string, unknown>): void;
    isReady(ref: SessionRef): boolean;
    hasRun(ref: SessionRef): boolean;
    waitUntilReady(ref: SessionRef): Promise<void>;
  } = {
    async check(input) {
      const gate = guestProviderGate(input.entry);
      const problem = (gate.ok ? null : gate.reason) ?? guestRoleProblem(input.role)
        ?? (input.entry.id === 'opencode' || input.entry.id === 'grok'
          ? (feedSupported(input.cliVersion, PROVIDERS[input.entry.id].runner.minVersion!) ? null : `${input.entry.label}: unsupported isolated CLI version`)
          : ownCopyKind(input.entry) === 'shared' ? (ownCopyBlock(input.entry, input.cliVersion) === null ? null : `${input.entry.label}: unsupported isolated CLI version`)
          : guestClaudeVersionSupported(input.cliVersion) ? null
          : `Guest Chat needs Claude Code ${GUEST_CLAUDE_MIN_VERSION} or newer`);
      if (problem !== null) return { available: false, reason: problem };
      try { await guestLaunchRole(input.role); }
      catch (error) { return { available: false, reason: (error as Error).message }; }
      // Подписка входит токеном `claude setup-token`; записи с адресом (GLM, свои) — ключом из записи, как обычный их запуск.
      try {
        if ((ownCopyKind(input.entry) === 'subscription' || input.entry.account !== undefined) && await tokenFor(input.entry) === null) {
          return { available: false, reason: `${input.entry.label}: Parley found no Claude sign-in for it, neither in its credentials file nor in the macOS keychain; sign in to Claude Code locally${input.entry.account === undefined ? ' or add a separate agent sign-in token' : ''}` };
        }
      } catch (error) { return { available: false, reason: `${input.entry.label}: ${(error as Error).message}` }; }
      const ordinary = await ownSandboxProblem(options.gate ?? OWN_SANDBOX_DEFAULT_GATE);
      if (ordinary !== null) return { available: false, reason: ordinary.reason };
      const cli = await findBinary(input.entry.runner.command);
      let adapter;
      try { adapter = adapterFor(input.entry, input.role.model); }
      catch (error) { return { available: false, reason: (error as Error).message }; }
      if (adapter === undefined) return { available: false, reason: 'This provider has no verified isolated guest adapter' };
      try { await checkOwnLogin(adapter, { home: options.home ?? userInfo().homedir, env: process.env }); }
      catch (error) { return { available: false, reason: `${input.entry.label}: ${(error as Error).message}` }; }
      const guest = await sandboxProblem({ adapter, cli });
      return guest === null ? { available: true } : { available: false, reason: guest };
    },
    async prepareLaunch({ ref, session, mode, entry, command, args, env, hookUrl, roleCatalog, providerSessionId }) {
      // Here runs in the project folder; its attempt folder holds the run files a copy keeps beside its clone.
      const launch = session.guestLaunch;
      const here = launch?.mode === 'here';
      if (mode !== 'launch' || (here ? session.workspace != null : session.workspace?.kind !== 'clone')
        || (!guestResumedRelaunch(ref) && session.lifecycle !== 'pending')) {
        throw guestUnavailable('The guest agent cannot restart or change mode');
      }
      const gate = guestProviderGate(entry);
      if (!gate.ok) throw guestUnavailable(gate.reason);
      const subscription = ownCopyKind(entry) === 'subscription' || entry.account !== undefined;
      const codex = entry.id === 'codex';
      const structured = !codex && (ownCopyKind(entry) === 'shared' || entry.id === 'opencode' || entry.id === 'grok');
      let token;
      try { token = subscription ? await tokenFor(entry) : undefined; }
      catch (error) { throw guestUnavailable(`${entry.label}: ${(error as Error).message}`); }
      if (subscription && token === null) throw guestUnavailable(`${entry.label}: the selected Claude sign-in token is missing`);
      const receiver = new URL(hookUrl);
      const resolved = resolveRoleChoice(roleCatalog ?? buildRoleCatalog(), { roleId: roleId(sessionRole(session)), provider: session.provider, claudeCode: isClaudeCode(entry),
        ...(session.model === undefined ? {} : { model: session.model }), ...(session.effort === undefined ? {} : { effort: session.effort }) });
      const { role } = await guestLaunchRole(resolved);
      const readOnly = role.readOnly;
      const settings = workSettingsJson({ guest: { readOnly }, hookUrl, hookTokenEnv: gate.hookTokenEnv });
      const hookToken = env[gate.hookTokenEnv];
      if ((isClaudeCode(entry) && (!args.includes('--settings') || args[args.indexOf('--settings') + 1] !== settings)) || typeof hookToken !== 'string' || hookToken === ''
        || receiver.hostname !== '127.0.0.1' || receiver.protocol !== 'http:' || Number(receiver.port) <= 0) {
        throw guestUnavailable('The guest agent needs its authenticated Chat settings');
      }
      const problem = await ownSandboxProblem(options.gate ?? OWN_SANDBOX_DEFAULT_GATE);
      if (problem !== null) throw guestUnavailable(problem.reason);
      const adapter = adapterFor(entry, role.model);
      if (adapter === undefined) throw guestUnavailable('This provider has no verified isolated guest adapter');
      const guestProblem = await sandboxProblem({ adapter, cli: command });
      if (guestProblem !== null) throw guestUnavailable(guestProblem);
      const startupConfig = '/private/etc/ssl/openssl.cnf';
      try {
        if (!(await lstat(startupConfig)).isFile() || await realpath(startupConfig) !== startupConfig) throw new Error('unsafe-startup-config');
      } catch { throw guestUnavailable('The guest startup needs the regular system OpenSSL configuration file without links'); }
      const key = refKey(ref);
      if (runs.has(key)) throw guestUnavailable('The isolated guest agent is already starting');
      let signal = () => {};
      const state: Run = {
        ready: false, ended: false, started: new Promise<void>(resolve => { signal = resolve; }), signal: () => signal(), secrets: [Buffer.from(hookToken)] };
      lastAgentStatus.delete(key);
      runs.set(key, state);
      const events = new AbortController();
      let launched = false;
      const dispose = () => {
        events.abort();
        state.ended = true;
        state.signal();
        state.codex?.close();
        if (runs.get(key) === state) runs.delete(key);
        if (!launched || state.structured?.status().issue !== 'disconnected') lastAgentStatus.delete(key);
        for (const secret of state.secrets) secret.fill(0);
        state.secrets.length = 0;
      };
      try {
        // Окружение запуска — узкий список: переменные сессии и хуков плюс переменные адреса записи с ключом (только у
        // семейства с адресом). Наследованное окружение хоста, как и прежде, в запуск не идёт.
        const planEnv: Record<string, string> = { PARLEY_SESSION_ID: ref.sessionId, [gate.hookTokenEnv]: hookToken };
        if (structured || codex) delete planEnv[gate.hookTokenEnv];
        for (const name of [...Object.keys(entry.runner.env ?? {}), ...adapter.secretEnv]) {
          const value = env[name];
          if (typeof value === 'string' && value !== '' && planEnv[name] === undefined) planEnv[name] = value;
        }
        const openCode = entry.id === 'opencode' ? await createOpenCodeEndpoint() : undefined;
        if (openCode !== undefined) {
          planEnv.OPENCODE_PASSWORD = openCode.password;
          for (const value of [openCode.password, Buffer.from(`opencode:${openCode.password}`).toString('base64')]) state.secrets.push(Buffer.from(value));
        }
        const input: OwnSandboxRunInput = {
          adapter, clonePath: here ? ref.projectPath : session.workspace!.path, projectPath: ref.projectPath,
          ...(here ? { attemptPath: path.join(workPaths(ref.projectPath, ref.workId).dir, 'agent-copies', launch.copyId, '1') } : {}),
          hostPort: Number(receiver.port),
          inherited: process.env, planEnv,
          cli: command, args: openCode === undefined ? args : ['serve', '--stdio', '--hostname', '127.0.0.1', '--port', String(openCode.port)],
          ...(subscription ? { token: token! } : {}), guest: { readOnly, ...(here ? { here: true } : {}), ...(openCode === undefined ? {} : { openCodePort: openCode.port }) },
          ...(structured ? { headless: true, logins: options.logins } : {}),
          ...(entry.id === 'qwen' ? { mcp: JSON.stringify({ disableAllHooks: true, mcp: { allowed: [] }, tools: { exclude: ['agent', 'send_message', 'cron_create', 'web_search', 'web_fetch'] }, security: { auth: { selectedType: 'qwen-subscription' } } }) } : {}),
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
        if (structured || codex) {
          if (typeof providerSessionId !== 'string' || providerSessionId === '') { await run.finish({ exitCode: 1 }); throw guestUnavailable('The guest launch has no authenticated conversation binding'); }
          const event = async (body: Record<string, unknown>): Promise<Record<string, unknown>> => {
            const response = await fetch(hookUrl, { method: 'POST', headers: { Authorization: `Bearer ${hookToken}`, 'X-Parley-Session': ref.sessionId, 'Content-Type': 'application/json' },
              body: JSON.stringify({ ...body, session_id: providerSessionId }),
              signal: AbortSignal.any([events.signal, AbortSignal.timeout(body.hook_event_name === 'PermissionRequest' ? 30 * 60_000 : 30_000)]) });
            if (!response.ok) throw guestUnavailable('The authenticated guest event was refused');
            return await response.json() as Record<string, unknown>;
          };
          try {
            if (codex) {
              state.codex = watchGuestCodex({ state: run.state, cwd: run.cwd, event });
              launched = true;
            } else {
              const boundary = { ...run, role,
                task: guestResumedRelaunch(ref) ? '' : session.task,
                redact(text: string) { for (const secret of state.secrets) { const value = secret.toString('utf8'); if (value !== '') text = text.replaceAll(value, '[protected]'); } return text; },
                event,
              };
              state.structured = openCode === undefined
                ? createGuestStructuredProcess({ ...boundary, family: entry.id as 'kimi' | 'qwen' | 'grok' })
                : createGuestOpenCodeProcess({ ...boundary, ...openCode });
              state.structured.process.onExit(() => {
                const status = state.structured?.status();
                if (!launched || state.ended || runs.get(key) !== state || status?.issue !== 'disconnected') return;
                if (lastAgentStatus.size >= 256) lastAgentStatus.delete(lastAgentStatus.keys().next().value!);
                lastAgentStatus.set(key, status);
              });
              await state.structured.ready;
              launched = true;
            }
          }
          catch (error) { await run.finish({ exitCode: 1 }); throw error; }
        }
        let finished: Promise<string | null> | undefined;
        return { ...run, ...(state.structured === undefined ? {} : { process: state.structured.process }), finish(exit) {
          dispose();
          return finished ??= (async () => { await state.structured?.close(); return run.finish(exit); })();
        } };
      } catch (error) {
        dispose();
        if (error instanceof OwnLoginError || error instanceof GuestProviderError) throw guestUnavailable(`${entry.label}: ${error.message}`);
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
    onCodexSignal(ref, signal) {
      const state = runs.get(refKey(ref));
      if (state !== undefined && !state.ended) state.codex?.signal(signal);
    },
    isReady: ref => runs.get(refKey(ref))?.ready === true,
    agentStatus: ref => runs.get(refKey(ref))?.structured?.status() ?? runs.get(refKey(ref))?.codex?.status() ?? lastAgentStatus.get(refKey(ref)),
    canSend: ref => runs.get(refKey(ref))?.structured?.canSend(),
    send: (ref, input) => runs.get(refKey(ref))?.structured?.send(input),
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
        // Живой PTY Codex на экране входа или доверия завершает подготовку без Ready; приглашение ждёт реального Ready.
        if (state.ended || (!state.ready && state.codex === undefined)) throw guestUnavailable('The isolated guest agent did not become ready');
      } finally { clearTimeout(timer); }
    },
  };
  return runtime;
}
