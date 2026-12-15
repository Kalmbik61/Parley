import path from 'node:path';
import { createGuestStore, findGuestSession, viewMap, workPaths } from '@parley/core';
import type { GuestResult, GuestSessionRef } from '@parley/core';
import type { SessionRef } from '@parley/protocol';
import { HostError } from '../errors.js';
import { createGuestResultService } from './result.js';

/** Resolve only the Host-assigned copy, including after the CLI and attempt have gone. */
export function guestCopyPath(ref: GuestSessionRef): string {
  if (findGuestSession(ref)?.instanceId !== ref.instanceId) throw new HostError('not_found', 'Guest session not found');
  return viewMap(ref.projectPath, ref.workId, map => {
    const session = map.sessions.find(s => s.id === ref.sessionId);
    const launch = session?.guestLaunch;
    const expected = path.join(workPaths(ref.projectPath, ref.workId).dir, 'agent-copies', launch?.copyId ?? '', '1', 'clone');
    if (!session?.guest || launch?.version !== 1 || !/^guest-[0-9a-f-]{36}$/.test(launch.copyId)
      || !/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(launch.base) || session.worktree != null
      || session.workspace?.kind !== 'clone' || session.workspace.sha !== launch.base || session.workspace.path !== expected
      || session.workspace.branch !== `parley/guest/${launch.copyId}`) throw new HostError('conflict', 'The guest copy does not match this session');
    return expected;
  });
}

export function createGuestLifecycle(options: {
  refs(): GuestSessionRef[];
  copyPath(ref: GuestSessionRef): string;
  cleanup(ref: GuestSessionRef): void;
  stopWriters(ref: GuestSessionRef): Promise<void>;
  interrupt(ref: GuestSessionRef, turnId: string): 'requested' | 'not-active' | 'unknown';
  canContinue(ref: GuestSessionRef): boolean;
}) {
  const requests = new Map<string, 'requested' | 'not-active' | 'unknown'>();
  const pending = new Map<string, string>();
  const resolve = (target: SessionRef): GuestSessionRef => {
    const ref = findGuestSession(target);
    if (!ref || 'instanceId' in target && target.instanceId !== ref.instanceId) throw new HostError('not_found', 'Guest session not found');
    return ref;
  };
  const onTurnChanged = (target: SessionRef) => {
    const ref = resolve(target);
    const id = pending.get(ref.instanceId);
    if (!id) return;
    const turn = createGuestStore(ref).turns().find(t => ['sending', 'submitted', 'unknown'].includes(t.outcome));
    if (turn?.id !== id || turn.author.kind !== 'guest') { pending.delete(ref.instanceId); return; }
    if (turn.promptId === null || turn.outcome !== 'submitted') return;
    pending.delete(ref.instanceId);
    try { requests.set(turn.id, options.interrupt(ref, turn.id)); }
    catch { requests.set(turn.id, 'unknown'); }
  };
  const revoke = (target: GuestSessionRef): void => {
    const ref = resolve(target);
    const store = createGuestStore(ref);
    const previous = store.state().state;
    store.revoke();
    const turn = store.turns().find(t => ['sending', 'submitted', 'unknown'].includes(t.outcome));
    if (previous !== 'revoked' && previous !== 'closed' && turn?.author.kind === 'guest') pending.set(ref.instanceId, turn.id);
    try { options.cleanup(ref); }
    finally {
      // No await between the authoritative turn check and the guarded PTY interrupt.
      onTurnChanged(ref);
    }
  };
  const service = {
    revoke,
    onTurnChanged,
    status(target: SessionRef) {
      const ref = resolve(target);
      const store = createGuestStore(ref);
      const { state, result, sharedSeq, closedSeq } = store.state();
      const turns = store.turns();
      const uncertain = turns.some(t => t.outcome === 'unknown' || ['sending', 'submitted'].includes(t.outcome) && requests.get(t.id) === 'unknown'
        || state === 'revoked' && t.author.kind === 'guest' && ['sending', 'submitted'].includes(t.outcome) && t.promptId === null);
      const interrupting = turns.some(t => t.author.kind === 'guest' && ['sending', 'submitted'].includes(t.outcome) && requests.get(t.id) === 'requested');
      const available = !uncertain && !interrupting && state !== 'closed' && result.state === 'none' && options.canContinue(ref);
      const turn = turns.filter(t => t.author.kind === 'guest').at(-1);
      const outcome = turn && (['done', 'interrupted', 'refused', 'unknown'].includes(turn.outcome) ? turn.outcome : requests.get(turn.id) ?? turn.outcome);
      let reason = 'This CLI cannot be restored; its history and result remain available';
      if (state === 'closed') reason = 'The guest session has ended; its history and result remain available';
      else if (uncertain) reason = 'The last delivery or terminal draft is uncertain; its history and result remain available';
      else if (interrupting) reason = 'The guest interruption is awaiting a confirmed outcome; its history and result remain available';
      return { state, sharedSeq, closedSeq,
        result: { state: result.state, ...(result.branch === undefined ? {} : { branch: result.branch }),
          ...(result.error === undefined ? {} : { error: result.error }), ...(result.cleanup === undefined ? {} : { cleanup: result.cleanup }) },
        continuation: available ? { available: true as const } : { available: false as const, reason },
        ...(turn === undefined ? {} : { interruption: { turnId: turn.id, outcome: outcome! } }),
      };
    },
    async recover() {
      let incomplete = false;
      for (const candidate of options.refs()) {
        try {
          const ref = resolve(candidate);
          const store = createGuestStore(ref);
          // Restart never proves whether a previously accepted command reached the CLI.
          store.revoke();
          for (const turn of store.turns()) if (turn.outcome === 'sending' || turn.outcome === 'submitted') store.setTurnOutcome(turn.id, 'unknown', true);
          store.recover();
          options.cleanup(ref);
        } catch { incomplete = true; }
      }
      if (incomplete) throw new HostError('conflict', 'Guest recovery incomplete; access remains closed');
    },
    async finish(target: SessionRef) {
      await results.finishGuestResult(resolve(target));
      return service.status(target);
    },
    async withStoppedWriters(target: GuestSessionRef, capture: () => Promise<GuestResult>): Promise<GuestResult> {
      const ref = resolve(target);
      const store = createGuestStore(ref);
      // This checkpoint closes every write path durably, including after a Host restart.
      const before = store.state().result;
      if (before.state === 'none') store.beginResultCapture(options.copyPath(ref));
      let failure: 'cleanup-incomplete' | 'writers-not-stopped' | undefined;
      try { options.cleanup(ref); } catch { failure = 'cleanup-incomplete'; }
      try {
        await options.stopWriters(ref);
        resolve(ref);
      } catch { failure = 'writers-not-stopped'; }
      if (failure) {
        const result = store.state().result;
        if (result.state === 'published' || result.state === 'empty') throw new HostError('conflict', 'The guest result is retained; writer cleanup could not be verified', { reason: failure });
        return store.saveResult({ ...result, state: 'recoverable', error: failure });
      }
      return capture();
    },
  };
  const results = createGuestResultService({ withStoppedWriters: service.withStoppedWriters });
  return service;
}
export type GuestLifecycle = ReturnType<typeof createGuestLifecycle>;
