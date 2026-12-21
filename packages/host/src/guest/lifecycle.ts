import path from 'node:path';
import { createGuestStore, findGuestSession, guestLaunchShapeOk, isTrustedGuest, viewMap, workPaths } from '@parley/core';
import type { GuestResult, GuestSessionRef } from '@parley/core';
import type { SessionRef } from '@parley/protocol';
import { HostError } from '../errors.js';
import { createGuestResultService } from './result.js';

const roundResult = (result: GuestResult) => ({ state: result.state, ...(result.branch === undefined ? {} : { branch: result.branch }),
  ...(result.error === undefined ? {} : { error: result.error }), ...(result.cleanup === undefined ? {} : { cleanup: result.cleanup }) });

/** Resolve only the Host-assigned copy, including after the CLI and attempt have gone. */
export function guestCopyPath(ref: GuestSessionRef): string {
  if (findGuestSession(ref)?.instanceId !== ref.instanceId) throw new HostError('not_found', 'Guest session not found');
  return viewMap(ref.projectPath, ref.workId, map => {
    const session = map.sessions.find(s => s.id === ref.sessionId);
    const launch = session?.guestLaunch;
    const expected = path.join(workPaths(ref.projectPath, ref.workId).dir, 'agent-copies', launch?.copyId ?? '', '1', 'clone');
    // Here has no clone: the same nominal path still names its attempt folder through `dirname`.
    if (!session?.guest || launch?.version !== 1 || !/^guest-[0-9a-f-]{36}$/.test(launch.copyId)
      || !guestLaunchShapeOk(session) || session.worktree != null
      || launch.mode !== 'here' && (session.workspace?.kind !== 'clone' || session.workspace.path !== expected || session.workspace.branch !== `parley/guest/${launch.copyId}`)) throw new HostError('conflict', 'The guest copy does not match this session');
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
  /** Lets a waiting queue move once the owner settles an uncertain delivery. */
  resumeQueue?(ref: GuestSessionRef): void;
  /** The sender of this process may still hold an uncertain paste; only a new process clears it. */
  senderBlocked?(ref: GuestSessionRef): boolean;
}) {
  const requests = new Map<string, 'requested' | 'not-active' | 'unknown'>();
  const pending = new Map<string, string>();
  const resolve = (target: SessionRef): GuestSessionRef => {
    const ref = findGuestSession(target);
    if (!ref || 'instanceId' in target && target.instanceId !== ref.instanceId) throw new HostError('not_found', 'Guest session not found');
    return ref;
  };
  const recoverOperation = async (ref: GuestSessionRef) => {
    const store = createGuestStore(ref);
    const operation = store.operation();
    if (!operation) return;
    let token: string;
    try { token = store.claimRecovery(operation.token); }
    catch { throw new HostError('conflict', 'Another process owns the guest lifecycle operation'); }
    try {
      if (operation.kind === 'resume') {
        if (store.ownsResume(token)) {
          // Stop only the checkpoint's new copy before restoring the previous round and its result.
          store.beginResultCapture(options.copyPath(ref));
          options.cleanup(ref);
          await options.stopWriters(ref);
        }
        store.rollbackResume(token);
      }
      store.releaseOperation(token);
    } catch (error) {
      store.abandonOperation(token);
      throw error;
    }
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
    if (previous !== 'closed' && turn?.author.kind === 'guest' && !requests.has(turn.id)) pending.set(ref.instanceId, turn.id);
    try { options.cleanup(ref); }
    finally {
      // No await between the authoritative turn check and the guarded PTY interrupt.
      onTurnChanged(ref);
    }
  };
  /** One guest leaves: only that guest's turn is interrupted; other guests and the owner continue. */
  const revokeGuest = (target: GuestSessionRef, admissionId: string): void => {
    const ref = resolve(target);
    const store = createGuestStore(ref);
    const { guestKey, ended } = store.revokeAdmission(admissionId);
    const turn = store.turns().find(t => ['sending', 'submitted', 'unknown'].includes(t.outcome));
    // A link that had already ended speaks for nobody now: its key may be a newer link's.
    if (ended && guestKey !== null && turn?.author.kind === 'guest' && turn.sender === guestKey && !requests.has(turn.id)) pending.set(ref.instanceId, turn.id);
    onTurnChanged(ref);
  };
  const service = {
    revoke,
    revokeGuest,
    onTurnChanged,
    status(target: SessionRef) {
      const ref = resolve(target);
      const store = createGuestStore(ref);
      const { state, result, sharedSeq, closedSeq, previousResults } = store.state();
      const turns = store.turns();
      const uncertain = options.senderBlocked?.(ref) === true || turns.some(t => t.outcome === 'unknown' || ['sending', 'submitted'].includes(t.outcome) && requests.get(t.id) === 'unknown'
        || state === 'revoked' && t.author.kind === 'guest' && ['sending', 'submitted'].includes(t.outcome) && t.promptId === null);
      const interrupting = turns.some(t => t.author.kind === 'guest' && ['sending', 'submitted'].includes(t.outcome) && requests.get(t.id) === 'requested');
      const available = !uncertain && !interrupting && !['closed', 'revoked'].includes(state) && !store.operation() && result.state === 'none' && options.canContinue(ref);
      const turn = turns.filter(t => t.author.kind === 'guest').at(-1);
      const unknownTurn = turns.filter(t => t.outcome === 'unknown').at(-1);
      const outcome = turn && (['done', 'interrupted', 'refused', 'unknown'].includes(turn.outcome) ? turn.outcome : requests.get(turn.id) ?? turn.outcome);
      let reason = 'This CLI cannot be restored; its history and result remain available';
      if (state === 'closed') reason = 'The guest session has ended; its history and result remain available';
      else if (uncertain) reason = 'The last delivery or terminal draft is uncertain; its history and result remain available';
      else if (interrupting) reason = 'The guest interruption is awaiting a confirmed outcome; its history and result remain available';
      const trusted = viewMap(ref.projectPath, ref.workId, map => { const row = map.sessions.find(s => s.id === ref.sessionId); return row !== undefined && isTrustedGuest(row); });
      return { state, sharedSeq, closedSeq, ...(trusted ? { trusted: true as const } : {}),
        result: roundResult(result),
        ...(previousResults.length === 0 ? {} : { previousResult: roundResult(previousResults.at(-1)!) }),
        continuation: available ? { available: true as const } : { available: false as const, reason },
        ...(turn === undefined ? {} : { interruption: { turnId: turn.id, outcome: outcome! } }),
        ...(unknownTurn === undefined ? {} : { uncertainTurnId: unknownTurn.id }),
      };
    },
    async recover() {
      let incomplete = false;
      for (const candidate of options.refs()) {
        try {
          const ref = resolve(candidate);
          const store = createGuestStore(ref);
          await recoverOperation(ref);
          const token = store.claimOperation('finish');
          try {
            // Restart ends the links, not the round; it never proves whether an accepted command reached the CLI.
            store.revokeAdmissions();
            for (const turn of store.turns()) if (turn.outcome === 'sending' || turn.outcome === 'submitted') store.setTurnOutcome(turn.id, 'unknown', true);
            store.recover();
            options.cleanup(ref);
          } finally { store.releaseOperation(token); }
        } catch { incomplete = true; }
      }
      if (incomplete) throw new HostError('conflict', 'Guest recovery incomplete; access remains closed');
    },
    reopen(target: SessionRef) {
      const ref = resolve(target);
      try { createGuestStore(ref).reopen(); }
      catch { throw new HostError('conflict', 'The guest session cannot be reopened'); }
      return service.status(target);
    },
    dismissTurn(target: SessionRef, turnId: string) {
      const ref = resolve(target);
      // The same process may still hold the paste in its terminal: settling the record would not free its sender.
      if (options.senderBlocked?.(ref) === true) throw new HostError('conflict', 'The agent terminal may still hold this delivery', { reason: 'sender_blocked' });
      try { createGuestStore(ref).dismissTurn(turnId); }
      catch { throw new HostError('conflict', 'This delivery is not uncertain'); }
      options.resumeQueue?.(ref);
      return service.status(target);
    },
    async finish(target: SessionRef) {
      const ref = resolve(target);
      if (createGuestStore(ref).operation()?.kind === 'resume') await recoverOperation(ref);
      await results.finishGuestResult(ref);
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
        if (result.state === 'published' || result.state === 'empty' || result.state === 'in-place') throw new HostError('conflict', 'The guest result is retained; writer cleanup could not be verified', { reason: failure });
        return store.saveResult({ ...result, state: 'recoverable', error: failure });
      }
      return capture();
    },
  };
  const results = createGuestResultService({ withStoppedWriters: service.withStoppedWriters });
  return service;
}
export type GuestLifecycle = ReturnType<typeof createGuestLifecycle>;
