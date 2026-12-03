import { execFile } from 'node:child_process';
import { readdir, readFile, readlink, realpath, stat } from 'node:fs/promises';
import path from 'node:path';
import { promisify } from 'node:util';
import { codexLogId, onMapWritten, processStartedAt, readMap, recordCodexProcessThread } from '@parley/core';
import { refKey, type SessionRef } from '@parley/protocol';
import type { PtyHandle, PtyManager } from '../pty/pty-manager.js';
import type { ActivityService } from './activity-service.js';

const run = promisify(execFile);
const UUID = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;
const ROLLOUT_RETRY_MS = [150, 350, 750, 1500];

/** lsof -F0 emits NUL-terminated fields and a newline between process/fd records. */
export function writableLsofFiles(stdout: string, pid: number): string[] {
  const files: string[] = [];
  let process = false;
  let descriptor = false;
  let writable = false;
  let regular = false;
  for (const raw of stdout.split('\0')) {
    const field = raw.replace(/^\n/, '');
    const value = field.slice(1);
    switch (field[0]) {
      case 'p': process = value === String(pid); descriptor = false; break;
      case 'f': descriptor = /^\d+$/.test(value); writable = false; regular = false; break;
      case 'a': writable = value === 'w' || value === 'u'; break;
      case 't': regular = value === 'REG'; break;
      case 'n': if (process && descriptor && writable && regular && path.isAbsolute(value)) files.push(value); break;
    }
  }
  return files;
}

async function writableFiles(pid: number): Promise<string[]> {
  if (!Number.isSafeInteger(pid) || pid <= 0) return [];
  if (process.platform === 'darwin') {
    const { stdout } = await run('/usr/sbin/lsof', ['-n', '-P', '-p', String(pid), '-F0pfatn'], { timeout: 2000, killSignal: 'SIGKILL' });
    return writableLsofFiles(stdout, pid);
  }
  if (process.platform !== 'linux') return [];
  const dir = `/proc/${pid}`;
  const files = await Promise.all((await readdir(`${dir}/fd`)).map(async fd => {
    const descriptor = `${dir}/fd/${fd}`;
    try {
      const file = await readlink(descriptor);
      if (!path.isAbsolute(file) || (!file.endsWith('.jsonl') && !file.endsWith('.lock'))) return null;
      const flags = /^flags:\s+([0-7]+)$/m.exec(await readFile(`${dir}/fdinfo/${fd}`, 'utf8'))?.[1];
      const mode = flags === undefined ? 0 : Number.parseInt(flags, 8) & 3;
      return (mode === 1 || mode === 2) && (await stat(descriptor)).isFile() && await readlink(descriptor) === file ? file : null;
    } catch {
      return null; // A descriptor can close while procfs is being read.
    }
  }));
  return files.filter(file => file !== null);
}

type CodexIndex = Pick<ActivityService, 'openCodexRoot' | 'codexThreadKind' | 'reindexOpenCodexRollout'>;
type Candidate = { id: string; materialized: boolean; provisional: boolean; rollout: string | undefined };

function foregroundCandidate(prefix: string, files: readonly string[], home: string | undefined, index: CodexIndex): Candidate | null {
  const locks = new Set<string>();
  const rollouts = new Map<string, string[]>();
  for (const file of new Set(files)) {
    const name = path.basename(file);
    if (home !== undefined && name.endsWith('.lock') && path.dirname(file) === path.join(home, 'thread-writer-locks')) {
      const id = path.basename(name, '.lock');
      if (UUID.test(id) && id.startsWith(prefix)) locks.add(id);
    }
    if (!name.startsWith('rollout-') || !name.endsWith('.jsonl')) continue;
    const id = codexLogId(name);
    if (!UUID.test(id) || !id.startsWith(prefix)) continue;
    const inProfile = home !== undefined && file.startsWith(path.join(home, 'sessions') + path.sep);
    if (!inProfile && index.openCodexRoot([file]) !== id) continue;
    const group = rollouts.get(id);
    if (group === undefined) rollouts.set(id, [file]);
    else group.push(file);
  }
  const candidates = new Set([...locks, ...rollouts.keys()]);
  if (candidates.size !== 1) return null;
  const id = candidates.values().next().value!;
  const kind = index.codexThreadKind(id);
  if (kind === 'non-root') return null;
  const matching = rollouts.get(id);
  const materialized = matching === undefined ? kind === 'root' : index.openCodexRoot(matching) === id;
  // Lock-only evidence from the observed abbreviated title can clear Chat; only root metadata authorizes a binding.
  const provisional = prefix.length < id.length && locks.has(id);
  const rollout = matching?.length === 1 ? matching[0] : undefined;
  return materialized || provisional || rollout !== undefined ? { id, materialized, provisional, rollout } : null;
}

export interface CodexForeground {
  /** Display-only thread identity. It may gain root proof when its rollout is indexed. */
  provisional(ref: SessionRef): string | null;
  onProvisionalChange(listener: (ref: SessionRef) => void): () => void;
  stop(): void;
}

/** Codex can retain old writer-locks and rollouts. A changed foreground title selects what to verify. */
export function linkCodexConversation(deps: {
  pty: Pick<PtyManager, 'get' | 'on'>;
  activity: CodexIndex & Pick<ActivityService, 'onLogChange'>;
  readFiles?: (pid: number) => Promise<string[]>;
  processStart?: (pid: number) => Promise<string | null>;
}): CodexForeground {
  const readFiles = deps.readFiles ?? writableFiles;
  const processStart = deps.processStart ?? processStartedAt;
  type Foreground = {
    handle: PtyHandle; prefix: string; queued: boolean; settled: boolean; waitingForMap: boolean;
    working: boolean; awaitingRollout: boolean; retry: number; timer: NodeJS.Timeout | undefined;
  };
  const foregrounds = new Map<string, Foreground>();
  const checking = new Set<string>();
  const provisional = new Map<string, string>();
  const listeners = new Set<(ref: SessionRef) => void>();
  let stopped = false;

  function display(ref: SessionRef, id: string | null): void {
    const key = refKey(ref);
    if ((provisional.get(key) ?? null) === id) return;
    if (id === null) provisional.delete(key);
    else provisional.set(key, id);
    for (const listener of [...listeners]) listener(ref);
  }

  async function check(key: string, foreground: Foreground): Promise<void> {
    const { handle, prefix } = foreground;
    const { ref, pid } = handle;
    const current = (): boolean => {
      const live = deps.pty.get(ref);
      return !stopped && foregrounds.get(key) === foreground && live?.provider === 'codex' && live.pid === pid &&
        live.startedAt === handle.startedAt && live.generation === handle.generation;
    };
    if (!current()) return;
    const startedAtProcess = await processStart(pid);
    if (startedAtProcess === null || !current()) return;
    const [writable, home] = await Promise.all([
      readFiles(pid),
      handle.codexHome === undefined ? undefined : realpath(handle.codexHome).catch(() => undefined),
    ]);
    if (!current()) return;
    const files = [...writable];
    const candidateNow = () => foregroundCandidate(prefix, files, home, deps.activity);
    let candidate = candidateNow();
    foreground.awaitingRollout = candidate !== null && !candidate.materialized;
    if (candidate !== null && !candidate.materialized && candidate.rollout !== undefined) {
      // The recursive watcher is advisory. Read only the unique matching writable file that this PID opened.
      const indexPath = await deps.activity.reindexOpenCodexRollout(candidate.rollout);
      if (!current()) return;
      if (indexPath !== null) files.push(indexPath);
      candidate = candidateNow();
      foreground.awaitingRollout = candidate !== null && !candidate.materialized;
    }
    if (candidate === null) {
      foreground.waitingForMap = false;
      display(ref, null);
      return;
    }
    if (await processStart(pid) !== startedAtProcess || !current()) return;
    const { id: threadId, materialized } = candidate;
    if (!materialized && !candidate.provisional) return;
    // A host start may still be stamping its map tuple. Arm the work-scoped wakeup before any awaited read/write.
    foreground.waitingForMap = true;
    if (!materialized) {
      const map = await readMap(ref.projectPath, ref.workId);
      if (!current()) return;
      const session = map.sessions.find(item => item.id === ref.sessionId);
      if (session?.provider !== 'codex' || session.lifecycle !== 'active' || session.launchedBy !== 'host' ||
          session.pid !== pid || session.startedAtProcess !== startedAtProcess) return;
      foreground.waitingForMap = false;
      const occupied = map.sessions.some(item => item !== session && item.provider === 'codex' &&
        item.lifecycle === 'active' && item.providerSessionId === threadId);
      if (!occupied && candidateNow()?.id === threadId) display(ref, threadId);
      return;
    }
    const result = await recordCodexProcessThread(ref.projectPath, ref.workId, ref.sessionId, { pid, startedAtProcess, threadId },
      () => {
        const latest = candidateNow();
        return current() && latest?.id === threadId && latest.materialized;
      });
    if (!current()) return;
    foreground.waitingForMap = result === 'launch-pending';
    if (foreground.waitingForMap) return;
    if (result === 'rejected') {
      display(ref, null);
      return;
    }
    // If an empty feed was published, keep its identity through the asynchronous works snapshot handoff.
    if (provisional.has(key)) display(ref, threadId);
    foreground.settled = true;
  }

  function cancelRetry(foreground: Foreground): void {
    if (foreground.timer !== undefined) clearTimeout(foreground.timer);
    foreground.timer = undefined;
  }

  function wake(key: string, foreground: Foreground): void {
    cancelRetry(foreground);
    foreground.queued = true;
    drain(key);
  }

  function retryTurn(key: string, foreground: Foreground): void {
    if (foreground.settled || (foreground.retry < ROLLOUT_RETRY_MS.length &&
        (foreground.timer !== undefined || checking.has(key)))) return;
    foreground.retry = 0;
    wake(key, foreground);
  }

  function drain(key: string): void {
    const foreground = foregrounds.get(key);
    if (stopped || foreground === undefined || foreground.settled || checking.has(key)) return;
    if (!foreground.queued) {
      const delay = ROLLOUT_RETRY_MS[foreground.retry];
      if (!foreground.awaitingRollout || foreground.waitingForMap || foreground.timer !== undefined || delay === undefined) return;
      foreground.timer = setTimeout(() => {
        foreground.retry += 1;
        wake(key, foreground);
      }, delay);
      foreground.timer.unref();
      return;
    }
    foreground.queued = false;
    checking.add(key);
    void check(key, foreground).catch(() => {
      // A process may exit, or the OS may deny descriptor inspection. Keep the existing resume binding.
    }).finally(() => {
      checking.delete(key);
      drain(key);
    });
  }

  const offSignal = deps.pty.on('signal', (ref, signal) => {
    const prefix = signal.foregroundThreadPrefix;
    if (stopped) return;
    const key = refKey(ref);
    const previous = foregrounds.get(key);
    // Codex can briefly emit plain Ready before a full managed title. It does not name a new root.
    if (prefix === undefined) {
      if (signal.kind === 'ready' && previous !== undefined) previous.working = false;
      return;
    }
    const working = signal.kind === 'working';
    if (previous?.prefix === prefix) {
      const beganWork = working && !previous.working;
      previous.working = working;
      // An idle thread may wait arbitrarily before its first prompt. The first spinner, not every frame, rearms the probe.
      if (beganWork) retryTurn(key, previous);
      return;
    }
    const handle = deps.pty.get(ref);
    if (handle?.provider !== 'codex') return;
    if (previous !== undefined) cancelRetry(previous);
    foregrounds.set(key, { handle, prefix, queued: true, settled: false, waitingForMap: false, working,
      awaitingRollout: false, retry: working ? 0 : ROLLOUT_RETRY_MS.length, timer: undefined });
    drain(key);
  });
  const offHostDraft = deps.pty.on('host-draft', (ref, hasDraft) => {
    if (hasDraft) return;
    const key = refKey(ref);
    const foreground = foregrounds.get(key);
    // Chat's managed sender clears the draft after sending Enter, even if Codex emits no new title.
    if (foreground !== undefined) retryTurn(key, foreground);
  });
  const clear = (ref: SessionRef): void => {
    const key = refKey(ref);
    const foreground = foregrounds.get(key);
    if (foreground !== undefined) cancelRetry(foreground);
    foregrounds.delete(key);
    display(ref, null);
  };
  const offStart = deps.pty.on('start', clear);
  const offExit = deps.pty.on('exit', clear);
  const offLogs = deps.activity.onLogChange(change => {
    const thread = change?.changedCodexThread;
    if (stopped || (change !== undefined && thread === undefined)) return;
    for (const [key, foreground] of foregrounds) {
      // An index event may complete pending evidence, but never discovers which PTY to inspect.
      if (foreground.settled || (thread !== undefined && !thread.startsWith(foreground.prefix))) continue;
      wake(key, foreground);
    }
  });
  const offMap = onMapWritten(event => {
    if (event.structural === false || event.removed) return;
    for (const [key, foreground] of foregrounds) {
      const { ref } = foreground.handle;
      if (!foreground.waitingForMap || event.projectPath !== ref.projectPath || event.workId !== ref.workId) continue;
      wake(key, foreground);
    }
  });
  return {
    provisional: ref => provisional.get(refKey(ref)) ?? null,
    onProvisionalChange(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    stop() {
      stopped = true;
      for (const foreground of foregrounds.values()) cancelRetry(foreground);
      foregrounds.clear();
      provisional.clear();
      listeners.clear();
      offSignal();
      offHostDraft();
      offStart();
      offExit();
      offLogs();
      offMap();
    },
  };
}
