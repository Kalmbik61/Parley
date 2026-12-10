import { FEED_PROGRESS_RETRY_AFTER_MAX_MS, progressResult, refKey, type ProgressLine, type SessionRef } from '@parley/protocol';
import { decodeIpcError } from '../../shared/ipc-error.js';

type Category = ProgressLine['category'] | null;
type Priority = 'card' | 'panel';
interface Watcher {
  ref: SessionRef;
  key: string;
  generation: number;
  priority: Priority;
  activity: string | null;
  category: Category;
  onChange(category: Category): void;
}
interface Snapshot {
  generation: number;
  readActivity: string | null;
  category: Category;
  attemptedAt: number;
}

const LIMIT = 6;
const SESSION_INTERVAL_MS = 10_000;
// Board calls alone fit the connection quota; the host arbitrates calls shared with the Island.
const CONNECTION_INTERVAL_MS = 250;

export function createDispatchProgressReader(call: (ref: SessionRef) => Promise<unknown>) {
  const watchers = new Set<Watcher>();
  const snapshots = new Map<string, Snapshot>();
  let flight = false;
  let connectionReadyAt = 0;
  let timer: ReturnType<typeof setTimeout> | undefined;

  function selected(): Map<string, Watcher> {
    const queue = new Map<string, Watcher>();
    for (const priority of ['panel', 'card'] as const) {
      for (const watcher of watchers) {
        if (watcher.priority !== priority || watcher.activity === null || queue.has(watcher.key)) continue;
        queue.set(watcher.key, watcher);
        if (queue.size === LIMIT) return queue;
      }
    }
    return queue;
  }

  function publish(queue: Map<string, Watcher>): void {
    for (const watcher of watchers) {
      const snapshot = snapshots.get(watcher.key);
      const category = watcher.activity !== null && queue.get(watcher.key)?.generation === watcher.generation &&
        snapshot?.generation === watcher.generation ? snapshot.category : null;
      if (watcher.category !== category) {
        watcher.category = category;
        watcher.onChange(category);
      }
    }
  }

  function arrange(): void {
    clearTimeout(timer);
    const queue = selected();
    publish(queue);
    if (flight) return;
    let earliest = Infinity;
    for (const watcher of queue.values()) {
      const saved = snapshots.get(watcher.key);
      if (saved?.generation === watcher.generation && saved.readActivity === watcher.activity) continue;
      earliest = Math.min(earliest, (saved?.attemptedAt ?? -Infinity) + SESSION_INTERVAL_MS);
    }
    if (earliest !== Infinity) {
      timer = setTimeout(pump, Math.max(0, Math.max(earliest, connectionReadyAt) - Date.now()));
    }
  }

  function pump(): void {
    const now = Date.now();
    const watcher = [...selected().values()].find(candidate => {
      const saved = snapshots.get(candidate.key);
      return (saved?.generation !== candidate.generation || saved.readActivity !== candidate.activity) &&
        (saved === undefined || now >= saved.attemptedAt + SESSION_INTERVAL_MS);
    });
    if (flight || watcher === undefined || now < connectionReadyAt) { arrange(); return; }

    const { key, ref, generation, activity } = watcher;
    const saved = snapshots.get(key);
    const snapshot: Snapshot = saved?.generation === generation
      ? saved
      : { generation, readActivity: null, category: null, attemptedAt: now };
    snapshot.attemptedAt = now;
    snapshots.set(key, snapshot);
    flight = true;
    connectionReadyAt = now + CONNECTION_INTERVAL_MS;
    void (async () => {
      let category: Category = null;
      let retry = false;
      try {
        const response = progressResult.safeParse(await call(ref));
        if (response.success) category = response.data.current?.category ?? null;
      } catch (error) {
        const info = decodeIpcError(error);
        const after = info.data?.retryAfterMs;
        if (info.code === 'conflict' && info.data?.reason === 'island-progress-rate-limit' &&
            typeof after === 'number' && Number.isFinite(after) && after >= 0 && after <= FEED_PROGRESS_RETRY_AFTER_MAX_MS) {
          // Quota is shared across sessions. No stale category, and both deadlines still apply.
          connectionReadyAt = Math.max(connectionReadyAt, Date.now() + after);
          retry = true;
        }
      } finally {
        const current = selected().get(key);
        if (retry) snapshot.category = null;
        else if (current?.generation === generation && current.activity === activity) {
          snapshot.category = category;
          snapshot.readActivity = activity;
        }
        flight = false;
        arrange();
      }
    })();
  }

  return {
    // A hidden/inactive card supplies null. A future open panel can use the same reader with priority 'panel'.
    watch(ref: SessionRef, generation: number, onChange: Watcher['onChange'], priority: Priority = 'card') {
      const watcher: Watcher = { ref, key: refKey(ref), generation, priority, onChange, activity: null, category: null };
      watchers.add(watcher);
      return {
        update(activity: string | null): void {
          if (watcher.activity === activity || !watchers.has(watcher)) return;
          watcher.activity = activity;
          arrange();
        },
        dispose(): void {
          if (watchers.delete(watcher)) arrange();
        },
      };
    },
  };
}
