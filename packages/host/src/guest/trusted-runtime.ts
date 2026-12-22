import { readFileSync } from 'node:fs';
import path from 'node:path';
import { byFamily, findGuestSession, hookedSince, workPaths } from '@parley/core';
import type { GuestSessionRef, WorkSession } from '@parley/core';
import { refKey } from '@parley/protocol';
import type { GuestAgentStatus, SendResult, SessionRef } from '@parley/protocol';
import { OWN_SECRETS_FILE } from '../agents-copy/own-copy.js';
import type { ActivityService } from '../activity/activity-service.js';
import type { Client } from '../client.js';
import type { FeedService } from '../feed/feed-service.js';
import type { CodexSignal } from '../pty/codex-terminal.js';
import type { PtyManager } from '../pty/pty-manager.js';
import { watchGuestCodex } from './codex-rollout.js';
import { createFeedAnswers } from './feed-answers.js';
import { protectedSuffixLength } from './redact.js';
import { guestUnavailable, type GuestSessionRuntime } from './session.js';
import { guestTurnText, type GuestSendOutcome, type GuestTurnInput } from './turns.js';

/**
 * Where a trusted guest's answers come from. This is the one place a vendor picks its source:
 * - `hooks`: the ordinary Claude hooks carry `prompt_id` and the final text, and reach the guest conversation as they are;
 * - `rollout`: the agent has no such hooks, so its rollout (the file its ordinary feed is bound to) is read for them;
 * - `feed`: neither has the CLI, so the ordinary feed of the session is the source (its own journal, read the way the owner's Chat reads it),
 *   and the round is typed by the ordinary sender;
 * - `null`: no source yet, so a trusted guest of this vendor is refused before anything starts.
 */
export type TrustedAnswerSource = 'hooks' | 'rollout' | 'feed';
export function trustedAnswerSource(provider: string): TrustedAnswerSource | null {
  // Kimi has no trusted family of its own, so `byFamily` would call it neutral.
  if (provider === 'kimi') return 'feed';
  return byFamily(provider, { claude: 'hooks', codex: 'rollout', qwen: 'feed', opencode: 'feed', grok: 'feed', neutral: null });
}

export interface TrustedGuestRuntimeDeps {
  pty: Pick<PtyManager, 'get' | 'on'>;
  activity: Pick<ActivityService, 'get' | 'logFile'>;
  /** The feed of the session: the source of a `feed` vendor, read for as long as its process lives, with or without the owner's window. */
  feed: Pick<FeedService, 'subscribe' | 'unsubscribe' | 'snapshot'>;
  /** The ordinary sender with a trusted guest allowed; `proceed` is asked once more just before Enter. */
  sender(params: { ref: SessionRef; text: string; submit: true; proceed(): boolean }): Promise<SendResult>;
  /** Whether the guest conversation still stands behind this round. */
  canDeliver(ref: SessionRef, id: string, pasted?: boolean): boolean;
  /** The card as the database has it now: the runtime asks right after the start, before the works list knows the session. */
  session(ref: SessionRef): Pick<WorkSession, 'provider' | 'guestLaunch'> | undefined;
  /** What a source without ordinary hooks heard: the same events the ordinary hooks would have brought to the guest conversation. */
  deliver(ref: SessionRef, body: Record<string, unknown>): void;
  /** Kimi and Grok have no hooks: their own native session says when this process can be typed into. */
  nativeReady?(ref: SessionRef): boolean;
  readyTimeoutMs?: number;
}

type Codex = ReturnType<typeof watchGuestCodex>;
/** The state of one live process: a new process of the same session starts it afresh. */
interface Run { id: string; ready: boolean; codex?: Codex; secrets?: Buffer[]; feed?: ReturnType<typeof createFeedAnswers>; blind?: true }

type Routed = 'onCodexSignal' | 'hasRun' | 'containsSecret' | 'protectedSuffixBytes' | 'isReady' | 'agentStatus' | 'waitUntilReady';
export type TrustedGuestRuntime = Required<Pick<GuestSessionRuntime, Routed | 'canSend' | 'send'>> & {
  /** This process may still hold an uncertain round in its terminal. */
  blocked(ref: SessionRef): boolean;
};
const ROUND_ID = /^[A-Za-z0-9_-]{1,128}$/;
const MAX_ROUND_BYTES = 64 * 1024;

/** The guest runtime of a trusted guest, which is an ordinary session: its process, readiness and sources are the ordinary ones. */
export function createTrustedGuestRuntime(deps: TrustedGuestRuntimeDeps): TrustedGuestRuntime {
  const runs = new Map<string, Run>();
  const refs = new Map<string, SessionRef>();
  // One client for every session: a feed change names its session, and each run keeps its own account of it.
  const listener: Client = {
    id: 'trusted-guest', name: 'trusted-guest', features: new Set<string>(),
    send(message) {
      if ('event' in message && message.event === 'feed.changed') {
        const data = message.data as { ref: SessionRef; upsert: Parameters<ReturnType<typeof createFeedAnswers>['apply']>[0]; removed: string[] };
        runs.get(refKey(data.ref))?.feed?.apply(data.upsert, data.removed);
      }
      return true;
    },
    writableLength: () => 0,
    close: () => undefined,
  };
  const drop = (key: string): void => {
    const state = runs.get(key);
    state?.codex?.close();
    if (state?.feed !== undefined) try { deps.feed.unsubscribe(refs.get(key)!, listener); } catch { /* The session is already gone. */ }
    runs.delete(key); refs.delete(key);
  };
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
      refs.set(key, ref);
    }
    // The feed refuses a session the works list does not know yet (the first moment after a start), so the next call asks again.
    if (state.feed === undefined && source(ref) === 'feed') listen(ref, state, handle.startedAt);
    return state;
  };
  /** Holds the feed of this session for as long as its process lives: its polling runs on subscribers alone, and the window may be shut. */
  const listen = (ref: SessionRef, state: Run, startedAt: number): void => {
    const answers = createFeedAnswers(body => deps.deliver(ref, body), startedAt);
    state.feed = answers;
    try {
      deps.feed.subscribe(ref, listener);
      void deps.feed.snapshot(ref).then(snapshot => { if (runs.get(refKey(ref)) === state) answers.prime(snapshot.items); }, () => {});
    } catch { delete state.feed; }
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
  function source(ref: SessionRef): TrustedAnswerSource | null {
    const provider = deps.session(ref)?.provider;
    return provider === undefined ? null : trustedAnswerSource(provider);
  }
  const isReady = (ref: SessionRef): boolean => {
    const state = run(ref);
    const handle = deps.pty.get(ref);
    if (state === undefined || handle === undefined) return false;
    // The ordinary Claude start: its first hook event after this process began (Claude Code skips the HTTP SessionStart, so the journal says it).
    if (source(ref) === 'hooks') return hookedSince(deps.activity.get(ref)?.activity, handle.startedAt);
    if (source(ref) === 'feed') return started(ref);
    return state.ready;
  };
  /**
   * The process has given its first sign of life since it began: that is all «ready» means to the checks of a guest, which run
   * on every request, so a turn in work must not fail them. Kimi and Grok have no hooks: the first time their native session
   * of this process can take input is the sign, and it holds for the rest of the process (an activity record alone may be the
   * previous process's).
   */
  const started = (ref: SessionRef): boolean => {
    const handle = deps.pty.get(ref);
    const state = run(ref);
    const live = deps.activity.get(ref)?.activity;
    if (handle === undefined || state === undefined || live === undefined) return false;
    const provider = deps.session(ref)?.provider;
    if ((provider === 'kimi' || provider === 'grok') && !state.ready && deps.nativeReady?.(ref) === true) state.ready = true;
    return state.ready || hookedSince(live, handle.startedAt);
  };
  /** The ordinary sender's own gate for typing: the agent started, at rest and asking for nothing. */
  const idle = (ref: SessionRef): boolean => {
    const live = deps.activity.get(ref)?.activity;
    return started(ref) && live !== undefined && (live.activity === 'idle' || live.activity === 'unseen') && live.need == null && live.quietTurn !== true;
  };
  const canSend = (ref: SessionRef): boolean | undefined => {
    if (source(ref) !== 'feed') return undefined;
    const state = run(ref);
    return state !== undefined && state.blind !== true && deps.pty.get(ref)?.hasDraft() === false && idle(ref);
  };
  return {
    blocked: ref => run(ref)?.blind === true,
    hasRun: ref => run(ref) !== undefined,
    isReady,
    canSend,
    send(ref, input: GuestTurnInput): Promise<GuestSendOutcome> | undefined {
      const state = run(ref);
      if (state === undefined || source(ref) !== 'feed') return undefined;
      return (async () => {
        if (canSend(ref) !== true) return 'deferred';
        let text: string;
        try {
          if (!ROUND_ID.test(input.id) || !['owner', 'guest'].includes(input.author.kind)) return 'refused';
          text = guestTurnText(input);
          if (Buffer.byteLength(text, 'utf8') > MAX_ROUND_BYTES) return 'refused';
        } catch { return 'refused'; }
        try {
          const result = await deps.sender({ ref, text, submit: true, proceed: () => deps.canDeliver(ref, input.id, true) });
          if (result.submitted) return 'submitted';
          // Refused before a byte was typed (no Kimi target yet, Grok journal not ready, wake, a dialog): not now, not never.
          if (!result.inserted) return 'deferred';
        } catch { /* A failed write gives no proof that the PTY received no bytes. */ }
        // The round may sit in the terminal: no second one until a new process.
        state.blind = true;
        return 'unknown';
      })();
    },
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

/**
 * The delivery check of a trusted round as the host wires it: the guest conversation of the session, the pasted window passed
 * on. The conversation is read on each call: the host builds it after this runtime.
 */
export function trustedCanDeliver(conversation: () => { canDeliver(ref: GuestSessionRef, id: string, pasted?: boolean): boolean }): TrustedGuestRuntimeDeps['canDeliver'] {
  return (ref, id, pasted) => { const guest = findGuestSession(ref); return guest !== null && conversation().canDeliver(guest, id, pasted); };
}

/**
 * The key that stops a turn of a trusted guest's agent, the one the owner's own Stop sends: Esc, and for the native Grok
 * TUI Ctrl+C only while a turn is open (outside a turn it would close the TUI). `null`: nothing to stop.
 */
export function trustedInterruptKey(provider: string | null | undefined, grokTurnOpen: () => boolean): string | null {
  if (provider === 'grok') return grokTurnOpen() ? '\x03' : null;
  return '\x1b';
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
    // A trusted Claude or Codex types through the PTY sender of guests (`createGuestSender`), which the host picks while `canSend` is undefined.
    canSend: ref => isTrusted(ref) ? trusted.canSend(ref) : sandboxed.canSend?.(ref),
    send: (ref, input) => isTrusted(ref) ? trusted.send(ref, input) : sandboxed.send?.(ref, input),
    waitUntilReady: ref => isTrusted(ref) ? trusted.waitUntilReady(ref) : sandboxed.waitUntilReady(ref),
  };
}
