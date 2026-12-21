import { lstat, readdir, realpath } from 'node:fs/promises';
import path from 'node:path';
import { createGuestStore, findGuestSession, guestLaunchShapeOk, readMap, workPaths } from '@parley/core';
import type { GuestResult, GuestSessionRef } from '@parley/core';
import { captureCopy, OWN_SECRETS_FILE, OwnCopyError, publishBranch, removeCopy } from '../agents-copy/own-copy.js';
import { guestUnavailable, verifyPreparedGuestRecovery } from './session.js';

export interface GuestResultIo {
  capture: typeof captureCopy;
  publish: typeof publishBranch;
  remove: typeof removeCopy;
}
// One Host can expose several lifecycle entry points; they must share the same in-flight finish.
const finishing = new Map<string, Promise<GuestResult>>();
const uuid = '[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}';
const copyIdentity = new RegExp(`^guest-${uuid}$`);
const instanceIdentity = new RegExp(`^${uuid}$`);

async function directory(dir: string, optional = false): Promise<boolean> {
  let current = path.parse(dir).root;
  for (const part of dir.slice(current.length).split(path.sep)) {
    current = path.join(current, part);
    let stat;
    try { stat = await lstat(current); } catch (error) {
      if (optional && (error as NodeJS.ErrnoException).code === 'ENOENT') return false;
      throw error;
    }
    if (!stat.isDirectory()) throw guestUnavailable('The guest result path contains a link or a replaced directory');
  }
  if (await realpath(dir) !== dir) throw guestUnavailable('The guest result path was replaced');
  return true;
}

/** Finishing intentionally accepts closed/revoked sessions, but never an invented or reused instance. */
async function verify(ref: GuestSessionRef, result: GuestResult) {
  if (!path.isAbsolute(ref.projectPath) || path.resolve(ref.projectPath) !== ref.projectPath
    || !/^[A-Za-z0-9_-]{1,128}$/.test(ref.workId) || !/^[A-Za-z0-9_-]{1,128}$/.test(ref.sessionId)
    || !instanceIdentity.test(ref.instanceId) || findGuestSession(ref)?.instanceId !== ref.instanceId) throw guestUnavailable('The guest result instance is unavailable');
  const map = await readMap(ref.projectPath, ref.workId);
  const session = map.sessions.find(s => s.id === ref.sessionId);
  const launch = session?.guestLaunch;
  if (!session?.guest || launch?.version !== 1 || !copyIdentity.test(launch.copyId)
    || !guestLaunchShapeOk(session) || session.worktree != null) throw guestUnavailable('The isolated guest result is not prepared');
  const root = workPaths(ref.projectPath, ref.workId).dir;
  const record = path.join(root, 'agent-copies', launch.copyId);
  const attempt = path.join(record, '1');
  // Here has no clone; its capture checkpoint still names this nominal path.
  const clonePath = path.join(attempt, 'clone');
  const gitDir = path.join(record, 'engine.git');
  const branch = `guest/${launch.copyId.slice('guest-'.length)}`;
  const here = launch.mode === 'here';
  if ((here ? result.branch !== undefined || result.commit !== undefined || result.state === 'published' || result.state === 'empty'
    : session.workspace?.kind !== 'clone' || session.workspace.path !== clonePath || session.workspace.branch !== `parley/guest/${launch.copyId}` || result.state === 'in-place'
      || result.branch !== undefined && result.branch !== branch)
    || result.copyPath !== undefined && result.copyPath !== clonePath) throw guestUnavailable('The guest result does not match its prepared copy');
  await directory(here ? record : gitDir);
  const terminal = result.state === 'published' || result.state === 'empty' || result.state === 'in-place';
  if (result.preparedRecovery) await verifyPreparedGuestRecovery(ref, ref.instanceId, terminal);
  if (await directory(attempt, terminal)) {
    if (!here) await directory(clonePath, terminal);
    await directory(path.join(attempt, 'state'), true);
  }
  const latest = (await readMap(ref.projectPath, ref.workId)).sessions.find(s => s.id === ref.sessionId);
  if (!latest?.guest || findGuestSession(ref)?.instanceId !== ref.instanceId || ['guestLaunch', 'workspace', 'worktree'].some(
    key => JSON.stringify(latest[key as keyof typeof latest]) !== JSON.stringify(session[key as keyof typeof session]),
  )) throw guestUnavailable('The guest session changed during result verification');
  return { root, attempt, clonePath, gitDir, base: launch.base, recordId: launch.copyId, branch, here };
}

async function requireSecrets(attempt: string): Promise<string> {
  const file = path.join(attempt, OWN_SECRETS_FILE);
  try {
    const stat = await lstat(file);
    if (stat.isFile() && stat.nlink === 1) return file;
  } catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; }
  throw new OwnCopyError('bad-input', 'The guest run secrets file is unavailable');
}

/** Host-only. Lifecycle holds its durable launch/turn gate and proves PTY + reaper quiescence before calling capture. */
export function createGuestResultService(deps: {
  withStoppedWriters(ref: GuestSessionRef, capture: () => Promise<GuestResult>): Promise<GuestResult>;
}, overrides: Partial<GuestResultIo> = {}) {
  const io: GuestResultIo = { capture: captureCopy, publish: publishBranch, remove: removeCopy, ...overrides };
  async function finish(ref: GuestSessionRef): Promise<GuestResult> {
    const store = createGuestStore(ref);
    await verify(ref, store.state().result);
    return deps.withStoppedWriters(ref, async () => {
      let result = store.state().result;
      let paths = await verify(ref, result);
      // Here has nothing to capture or publish: the edits are already in the project folder.
      if (paths.here && result.state !== 'in-place') result = store.saveResult({ state: 'in-place', copyPath: store.beginResultCapture(paths.clonePath).copyPath! });
      if (result.state !== 'published' && result.state !== 'empty' && result.state !== 'in-place') {
        result = store.beginResultCapture(paths.clonePath);
        let stage = 'secrets-unavailable';
        try {
          let secretsFile: string | undefined;
          try { secretsFile = await requireSecrets(paths.attempt); }
          catch (error) {
            // Only an unregistered preparation with no runtime files may prove an empty result without secrets.
            if (!result.preparedRecovery || (await readdir(paths.attempt)).some(name => name !== 'clone')) throw error;
          }
          paths = await verify(ref, result);
          stage = 'capture-failed';
          if (result.commit === undefined) {
            const captured = await io.capture({ gitDir: paths.gitDir, clonePath: paths.clonePath, base: paths.base!,
              message: `Guest result: ${paths.recordId}`, date: new Date(result.captureAt!) });
            result = store.saveResultCapture(captured.commit);
          }
          delete result.error;
          if (result.commit === null) result = store.saveResult({ ...result, state: 'empty' });
          else {
            if (secretsFile === undefined) return store.saveResult({ ...result, state: 'recoverable', error: 'secrets-unavailable' });
            paths = await verify(ref, result);
            stage = 'publish-failed';
            const published = await io.publish({ projectPath: ref.projectPath, gitDir: paths.gitDir, commit: result.commit!,
              branch: paths.branch, recordId: paths.recordId, attempt: 1, secretsFile, requireSecretsFile: true });
            if (published.status === 'branch-exists') return store.saveResult({ ...result, state: 'recoverable', error: 'branch-exists' });
            result = store.saveResult({ ...result, state: 'published', branch: paths.branch });
          }
        } catch (error) {
          return store.saveResult({ ...store.state().result, state: 'recoverable',
            error: error instanceof OwnCopyError && error.code === 'secret' ? 'secret' : stage });
        }
      }
      if (result.cleanup === 'done') return result;
      try {
        paths = await verify(ref, result);
        // Only the generated attempt is disposable. The engine and G11 originals remain recoverable.
        await io.remove({ root: paths.root, path: paths.attempt });
        return store.saveResultCleanup('done');
      } catch {
        return store.saveResultCleanup('pending');
      }
    });
  }
  return {
    finishGuestResult(input: GuestSessionRef): Promise<GuestResult> {
      const ref = { ...input };
      const key = JSON.stringify([ref.projectPath, ref.workId, ref.sessionId, ref.instanceId]);
      const pending = finishing.get(key);
      if (pending) return pending;
      const store = createGuestStore(ref);
      let token: string;
      try {
        const previous = store.operation();
        token = previous?.kind === 'finish' ? store.claimRecovery(previous.token) : store.claimOperation('finish');
      }
      catch { return Promise.reject(guestUnavailable('Another guest lifecycle operation is in progress')); }
      const task = finish(ref).finally(() => { finishing.delete(key); store.releaseOperation(token); });
      finishing.set(key, task);
      return task;
    },
  };
}
