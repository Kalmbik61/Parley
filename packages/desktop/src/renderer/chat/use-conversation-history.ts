import { useCallback, useEffect, useMemo, useState } from 'react';
import type { FeedItem } from '@parley/core';
import { refKey, type FeedHistorySegment, type SessionRef } from '@parley/protocol';
import type { ParleyBridge } from '../../shared/bridge.js';
import { useHostSupports } from '../lib/capabilities.js';

interface HistoryPage {
  items: readonly FeedItem[];
  before: string | null;
  loading: boolean;
  unavailable?: true;
  error?: true;
}

interface HistoryState {
  segments: readonly FeedHistorySegment[];
  pages: ReadonlyMap<string, HistoryPage>;
  expanded: ReadonlyMap<string, boolean>;
}

const EMPTY_HISTORY: HistoryState = { segments: [], pages: new Map(), expanded: new Map() };
const FIRST_PAGE: HistoryPage = { items: [], before: null, loading: true };

function isOpen(state: HistoryState, id: string): boolean {
  return state.expanded.get(id) ?? (state.segments.at(-1)?.id === id);
}

/** History pages never enter the active feed store, even if item IDs happen to match. */
export function useConversationHistory(bridge: ParleyBridge, ref: SessionRef, visible: boolean, boundary: string) {
  const canList = useHostSupports('feed.history');
  const canPage = useHostSupports('feed.historyPage');
  const enabled = visible && canList && canPage;
  const key = refKey(ref);
  // Keep request identity distinct across navigation, reconnect and different bridge instances.
  const scope = useMemo(() => ({ ref, requests: new Set<string>() }), [bridge, key, enabled]);
  const [saved, setSaved] = useState<{ scope: typeof scope; state: HistoryState }>();
  const state = saved?.scope === scope ? saved.state : EMPTY_HISTORY;

  const update = useCallback((apply: (previous: HistoryState) => HistoryState) => {
    setSaved(previous => previous?.scope === scope ? { scope, state: apply(previous.state) } : previous);
  }, [scope]);

  useEffect(() => {
    if (!enabled) return;
    let cancelled = false;
    setSaved(previous => previous?.scope === scope ? previous : { scope, state: EMPTY_HISTORY });
    void bridge.call('feed.history', { ref: scope.ref }).then(({ segments }) => {
      if (!cancelled) update(previous => ({ ...previous, segments }));
    }).catch(() => { /* The live feed remains usable if history is unavailable. */ });
    return () => { cancelled = true; };
  }, [bridge, scope, update, enabled, boundary]);

  const load = useCallback((id: string) => {
    if (!enabled || scope.requests.has(id) || !state.segments.some(segment => segment.id === id)) return;
    const previous = state.pages.get(id);
    if (previous?.loading || (previous !== undefined && !previous.error && !previous.unavailable && previous.before === null)) return;
    const before = previous?.before ?? null;
    scope.requests.add(id);
    const setPage = (page: HistoryPage): void => update(current => ({
      ...current, pages: new Map(current.pages).set(id, page),
    }));
    setPage(previous === undefined ? FIRST_PAGE : { items: previous.items, before, loading: true });
    const params = { ref: scope.ref, segmentId: id, ...(before === null ? {} : { before }) };
    void bridge.call('feed.historyPage', params).then(page => {
      const current = previous?.items ?? [];
      if (page.unavailable) {
        setPage({ items: current, before, loading: false, unavailable: true });
        return;
      }
      const ids = new Set(current.map(item => item.id));
      const older = page.items.filter(item => {
        if (ids.has(item.id)) return false;
        ids.add(item.id);
        return true;
      });
      setPage({ items: [...older, ...current], before: page.before === before ? null : page.before, loading: false });
    }).catch(() => {
      setPage({ items: previous?.items ?? [], before, loading: false, error: true });
    }).finally(() => { scope.requests.delete(id); });
  }, [bridge, enabled, scope, state, update]);

  useEffect(() => {
    for (const { id } of state.segments) {
      if (isOpen(state, id) && !state.pages.has(id)) load(id);
    }
  }, [load, state]);

  const toggle = useCallback((id: string) => update(previous => ({
    ...previous, expanded: new Map(previous.expanded).set(id, !isOpen(previous, id)),
  })), [update]);

  return {
    key,
    segments: state.segments,
    sections: useMemo(() => state.segments.map(segment => ({
      segment, open: isOpen(state, segment.id), page: state.pages.get(segment.id),
    })), [state]),
    load,
    toggle,
  };
}

export type ConversationHistory = ReturnType<typeof useConversationHistory>;
