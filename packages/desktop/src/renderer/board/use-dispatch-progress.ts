import { useEffect, useMemo, useRef, useState, type RefObject } from 'react';
import type { ProgressLine, ProgressResult, SessionRef } from '@parley/protocol';
import { useHostStore } from '../store/host.js';
import type { BoardBridge } from './board-store.js';
import { createDispatchProgressReader } from './dispatch-progress-reader.js';

const readers = new WeakMap<BoardBridge, ReturnType<typeof createDispatchProgressReader>>();
function readerFor(bridge: BoardBridge) {
  let reader = readers.get(bridge);
  if (reader === undefined) {
    reader = createDispatchProgressReader(ref => bridge.call('feed.progress', { ref }));
    readers.set(bridge, reader);
  }
  return reader;
}

export function useDispatchProgress(
  bridge: BoardBridge,
  node: RefObject<HTMLElement>,
  ref: SessionRef | null,
  activity: string | null,
  priority: 'card' | 'panel' = 'card',
): ProgressLine['category'] | null {
  return useDispatchProgressResult(bridge, node, ref, activity, priority)?.current?.category ?? null;
}

export function useDispatchProgressResult(
  bridge: BoardBridge,
  node: RefObject<HTMLElement>,
  ref: SessionRef | null,
  activity: string | null,
  priority: 'card' | 'panel',
): ProgressResult | null {
  const generation = useHostStore(state => ref !== null && state.status.state === 'connected' &&
    state.status.methods?.includes('feed.progress') === true ? state.connections : null);
  const { projectPath, workId, sessionId } = ref ?? {};
  const scope = useMemo(() => generation === null || projectPath === undefined || workId === undefined || sessionId === undefined
    ? null : { ref: { projectPath, workId, sessionId }, generation }, [generation, projectPath, workId, sessionId]);
  const [latest, setLatest] = useState<{ scope: typeof scope; result: ProgressResult | null } | null>(null);
  const update = useRef<((stamp: string | null) => void) | null>(null);

  useEffect(() => {
    const el = node.current;
    if (scope === null || el === null || (priority === 'card' && typeof IntersectionObserver === 'undefined')) return;
    const watcher = readerFor(bridge).watch(scope.ref, scope.generation, result => setLatest({ scope, result }), priority);
    let visible = priority === 'panel';
    let stamp: string | null = null;
    const observer = priority === 'panel' ? null : new IntersectionObserver(entries => {
      const entry = entries.at(-1);
      if (entry === undefined) return;
      visible = entry.isIntersecting;
      watcher.update(visible ? stamp : null);
    });
    observer?.observe(el);
    update.current = (next) => {
      stamp = next;
      watcher.update(visible ? stamp : null);
    };
    return () => {
      update.current = null;
      observer?.disconnect();
      watcher.dispose();
    };
  }, [bridge, node, priority, scope]);

  useEffect(() => { update.current?.(activity); }, [activity, bridge, priority, scope]);
  return activity !== null && latest !== null && latest.scope === scope ? latest.result : null;
}
