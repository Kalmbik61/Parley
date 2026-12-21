import { readFileSync } from 'node:fs';
import path from 'node:path';
import { byFamily, hookedSince, workPaths } from '@parley/core';
import type { WorkSession } from '@parley/core';
import { refKey } from '@parley/protocol';
import type { GuestAgentStatus, SessionRef } from '@parley/protocol';
import { OWN_SECRETS_FILE } from '../agents-copy/own-copy.js';
import type { ActivityService } from '../activity/activity-service.js';
import type { CodexSignal } from '../pty/codex-terminal.js';
import type { PtyManager } from '../pty/pty-manager.js';
import { watchGuestCodex } from './codex-rollout.js';
import { protectedSuffixLength } from './redact.js';
import { guestUnavailable, type GuestSessionRuntime } from './session.js';

/**
 * Where a trusted guest's answers come from. This is the one place a vendor picks its source:
 * - `hooks`: the ordinary Claude hooks carry `prompt_id` and the final text, and reach the guest conversation as they are;
 * - `rollout`: the agent has no such hooks, so its rollout (the file its ordinary feed is bound to) is read for them;
 * - `null`: no source yet, so a trusted guest of this vendor is refused before anything starts.
 */
export type TrustedAnswerSource = 'hooks' | 'rollout';
export function trustedAnswerSource(provider: string): TrustedAnswerSource | null {
  return byFamily(provider, { claude: 'hooks', codex: 'rollout', qwen: null, opencode: null, neutral: null, grok: null });
}

export interface TrustedGuestRuntimeDeps {
  pty: Pick<PtyManager, 'get' | 'on'>;
  activity: Pick<ActivityService, 'get' | 'logFile'>;
  session(ref: SessionRef): WorkSession | undefined;
  /** What a source without ordinary hooks heard: the same events the ordinary hooks would have brought to the guest conversation. */
  deliver(ref: SessionRef, body: Record<string, unknown>): void;
  readyTimeoutMs?: number;
}

type Codex = ReturnType<typeof watchGuestCodex>;
/** The state of one live process: a new process of the same session starts it afresh. */
interface Run { id: string; ready: boolean; codex?: Codex; secrets?: Buffer[] }

type Routed = 'onCodexSignal' | 'hasRun' | 'containsSecret' | 'protectedSuffixBytes' | 'isReady' | 'agentStatus' | 'waitUntilReady';
export type TrustedGuestRuntime = Required<Pick<GuestSessionRuntime, Routed>>;

/** The guest runtime of a trusted guest, which is an ordinary session: its process, readiness and sources are the ordinary ones. */
export function createTrustedGuestRuntime(deps: TrustedGuestRuntimeDeps): TrustedGuestRuntime {
  const runs = new Map<string, Run>();
  const drop = (key: string): void => { runs.get(key)?.codex?.close(); runs.delete(key); };
  deps.pty.on('exit', ref => drop(refKey(ref)));
  /** The record of the live process; `undefined` when there is none (the previous process's record is dropped). */
  const run = (ref: SessionRef): Run | undefined => {
    const key = refKey(ref);
    const handle = deps.pty.get(ref);
    if (handle === undefined) { drop(key); return undefined; }
    const id = `${handle.pid}:${handle.startedAt}`;
    let state = runs.get(key);
    if (state?.id !== id) {
      drop(key);
      state = { id, ready: false };
      runs.set(key, state);
    }
    return state;
  };
  const secrets = (ref: SessionRef): Buffer[] => {
    const state = run(ref);
    const copyId = deps.session(ref)?.guestLaunch?.copyId;
    if (state === undefined || copyId === undefined) return [];
    // The launch wrote the file from its environment before the process started (`own-secrets`, one value per line).
    state.secrets ??= (() => {
      try {
        return readFileSync(path.join(workPaths(ref.projectPath, ref.workId).dir, 'agent-copies', copyId, '1', OWN_SECRETS_FILE), 'utf8')
          .split('\n').filter(line => line !== '').map(line => Buffer.from(line));
      } catch { return []; }
    })();
    return state.secrets;
  };
  const source = (ref: SessionRef): TrustedAnswerSource | null => {
    const provider = deps.session(ref)?.provider;
    return provider === undefined ? null : trustedAnswerSource(provider);
  };
  const isReady = (ref: SessionRef): boolean => {
    const state = run(ref);
    const handle = deps.pty.get(ref);
    if (state === undefined || handle === undefined) return false;
    // The ordinary Claude start: its first hook event after this process began (Claude Code skips the HTTP SessionStart, so the journal says it).
    if (source(ref) === 'hooks') return hookedSince(deps.activity.get(ref)?.activity, handle.startedAt);
    return state.ready;
  };
  return {
    hasRun: ref => run(ref) !== undefined,
    isReady,
    onCodexSignal(ref, signal: CodexSignal) {
      const state = run(ref);
      if (state === undefined || source(ref) !== 'rollout') return;
      if (signal.kind === 'ready' || signal.kind === 'working') state.ready = true;
      state.codex ??= watchGuestCodex({ rollout: () => deps.activity.logFile(ref), event: async body => { deps.deliver(ref, body); return {}; } });
      state.codex.signal(signal);
    },
    agentStatus(ref): GuestAgentStatus | undefined { return run(ref)?.codex?.status(); },
    // The final text goes to the guest, so only the values this launch is known to hold are kept out of it.
    containsSecret: (ref, bytes) => {
      const data = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
      return secrets(ref).some(secret => data.includes(secret));
    },
    protectedSuffixBytes: (ref, bytes) => protectedSuffixLength(secrets(ref), bytes),
    async waitUntilReady(ref) {
      if (source(ref) === null) throw guestUnavailable('Guest Chat for this provider is not ready yet');
      const deadline = Date.now() + (deps.readyTimeoutMs ?? 20_000);
      while (!isReady(ref)) {
        if (deps.pty.get(ref) === undefined || Date.now() >= deadline) throw guestUnavailable('The agent did not become ready');
        await new Promise(resolve => setTimeout(resolve, 100));
      }
    },
  };
}

/** Sends a call to the trusted runtime for a trusted guest and to the sandboxed one for everyone else; the sandboxed path is untouched. */
export function routeGuestRuntime(sandboxed: GuestSessionRuntime, trusted: TrustedGuestRuntime, isTrusted: (ref: SessionRef) => boolean): GuestSessionRuntime {
  return {
    check: input => sandboxed.check(input),
    prepareLaunch: input => sandboxed.prepareLaunch(input),
    onHook: (ref, body) => { if (!isTrusted(ref)) sandboxed.onHook?.(ref, body); },
    onCodexSignal: (ref, signal) => isTrusted(ref) ? trusted.onCodexSignal(ref, signal) : sandboxed.onCodexSignal?.(ref, signal),
    // A runtime without `hasRun` stays "unknown" (undefined) for the host, which reads absence differently at its call sites.
    hasRun: ref => isTrusted(ref) ? trusted.hasRun(ref) : sandboxed.hasRun?.(ref) as boolean,
    isReady: ref => isTrusted(ref) ? trusted.isReady(ref) : sandboxed.isReady(ref),
    agentStatus: ref => isTrusted(ref) ? trusted.agentStatus(ref) : sandboxed.agentStatus?.(ref),
    containsSecret: (ref, bytes) => isTrusted(ref) ? trusted.containsSecret(ref, bytes) : sandboxed.containsSecret(ref, bytes),
    protectedSuffixBytes: (ref, bytes) => isTrusted(ref) ? trusted.protectedSuffixBytes(ref, bytes) : sandboxed.protectedSuffixBytes?.(ref, bytes) ?? 0,
    // A trusted guest types through the ordinary PTY sender (`createGuestSender`), which the host picks when these are undefined.
    canSend: ref => isTrusted(ref) ? undefined : sandboxed.canSend?.(ref),
    send: (ref, input) => isTrusted(ref) ? undefined : sandboxed.send?.(ref, input),
    waitUntilReady: ref => isTrusted(ref) ? trusted.waitUntilReady(ref) : sandboxed.waitUntilReady(ref),
  };
}
