/**
 * The OpenCode event bridge (spec 2026-11-12, §4.4; plan O6). One subscription to `GET /api/event` (Basic auth) per
 * live OpenCode session. Each event of the session's own id goes through the O4 mapper (`mapOpencodeEvent`); every
 * record is written the way the hook route writes for the other families: a line in `events/<session>.jsonl` (what
 * the activity fold reads) and a hook request through the host's hook handler chain.
 *
 * - **Reconnect.** The stream reconnects with a doubling backoff while the session is attached (the server lives).
 * - **No duplicates.** The stream has no `id:` lines and no replay contract, so every event id is remembered (bounded)
 *   and an event seen before a reconnect is not written again.
 * - **Catch-up after a reconnect** (O6b). Events of the gap are lost, so after each reconnect the bridge asks the server
 *   once: a turn the journal still shows open while `GET /api/session/active` no longer lists the session gets one `Stop`
 *   (`source: "reconnect-catch-up"`), and a pending `GET /api/session/{id}/permission` request gets its `Notification`.
 *   Scheduled sessions check for pending permissions and forms on every connection, before readiness.
 * - **Readiness.** `/api/info` answered (the supervisor's start), the `parley` MCP server is `connected`
 *   (`GET /api/mcp`, read again on each `mcp.status.changed`) and the TUI is alive. Only then the bridge writes the
 *   session's `SessionStart`: before it the session shows no hook of this process, so nothing is typed into it.
 *   Records mapped before readiness wait and follow it (a mapped `SessionStart` is replaced by the readiness one).
 *
 * Secrets: the password stays in memory; the address is never logged.
 */

import { appendFile, mkdir } from 'node:fs/promises';
import path from 'node:path';
import { emptyOpencodeBridgeState, mapOpencodeEvent, workPaths, type OpencodeBridgeState, type OpencodeJournalRecord, type OpencodeUsageFact } from '@parley/core';
import { refKey, type SessionRef } from '@parley/protocol';
import type { HookRequest } from '../hooks/hook-server.js';
import type { Log } from '../log.js';

export const OPENCODE_BACKOFF_INITIAL_MS = 200;
export const OPENCODE_BACKOFF_MAX_MS = 5000;
export const OPENCODE_MCP_POLL_MS = 500;
/** Event ids remembered per session for the dedupe after a reconnect. */
const SEEN_LIMIT = 4096;
/** A single SSE event larger than this is dropped (and the buffer reset), never parsed. */
const EVENT_LIMIT = 8 * 1024 * 1024;

export interface OpencodeAttach {
  url: string;
  password: string;
  /** The OpenCode session id (`ses_…`): events of other ids on the same server are ignored. */
  sessionId: string;
  /** Whether the TUI of this server is alive (readiness). */
  tuiAlive: () => boolean;
  /** `SessionStart.source` of the readiness record. */
  source: 'startup' | 'resume';
}

export interface OpencodeBridgeOptions {
  log: Log;
  /** The host's hook handler chain (the same one the hook server calls). */
  hook: (request: HookRequest) => void;
  isScheduledSession?(ref: SessionRef): boolean;
  refuseScheduledPrompt?(ref: SessionRef, kind: 'approval' | 'question'): boolean;
  /** Appends one journal record; default: a line in `events/<session>.jsonl` of the work. */
  journal?: (ref: SessionRef, record: OpencodeJournalRecord) => Promise<void>;
  onUsage?: (ref: SessionRef, usage: OpencodeUsageFact) => void;
  onReady?: (ref: SessionRef) => void;
  /** Any event of the session's own id: the Chat feed polls early (spec §4.11, `FeedService.opencodePoll`). */
  onSessionEvent?: (ref: SessionRef) => void;
  fetchImpl?: typeof fetch;
  backoffInitialMs?: number;
  backoffMaxMs?: number;
  mcpPollMs?: number;
}

export interface OpencodeBridge {
  attach(ref: SessionRef, attach: OpencodeAttach): void;
  /** Stops the stream and the polls; the session's state is forgotten. Idempotent. */
  detach(ref: SessionRef): void;
  ready(ref: SessionRef): boolean;
  /** Connections made so far (tests and diagnostics). */
  connections(ref: SessionRef): number;
  stopAll(): void;
}

interface Bridge {
  ref: SessionRef;
  attach: OpencodeAttach;
  auth: string;
  state: OpencodeBridgeState;
  seen: Set<string>;
  ready: boolean;
  /** Records mapped before readiness. */
  pending: OpencodeJournalRecord[];
  mcpFailed: boolean;
  abort: AbortController;
  detached: boolean;
  connections: number;
  /** The last journal record written: whether the journal shows a turn open or a permission wait. */
  last: OpencodeJournalRecord | null;
  /** Events of this session applied so far: a catch-up whose snapshot is older than the newest event is dropped. */
  generation: number;
  /** Invalidates a permission snapshot when a newer permission event arrives while it is loading. */
  permissionGeneration: number;
  /** Invalidates a form snapshot when a newer form event arrives while it is loading. */
  formGeneration: number;
  /** Journal writes of this session, in order. */
  writes: Promise<void>;
  pollTimer: NodeJS.Timeout | undefined;
  polling: boolean;
}

const defaultJournal = async (ref: SessionRef, record: OpencodeJournalRecord): Promise<void> => {
  const dir = workPaths(ref.projectPath, ref.workId).events;
  await mkdir(dir, { recursive: true });
  await appendFile(path.join(dir, `${ref.sessionId}.jsonl`), `${JSON.stringify(record)}\n`, 'utf8');
};

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

const sleep = (ms: number, signal: AbortSignal): Promise<void> =>
  new Promise((resolve) => {
    if (signal.aborted) return resolve();
    const timer = setTimeout(resolve, ms);
    signal.addEventListener('abort', () => {
      clearTimeout(timer);
      resolve();
    }, { once: true });
  });

/** The `parley` entry of `GET /api/mcp` (`{data:[{name,status:{status}}]}`, observed on 2.2.7). */
export function parleyMcpStatus(body: unknown): string | null {
  const data = isRecord(body) ? body['data'] : null;
  if (!Array.isArray(data)) return null;
  const entry = data.find((item) => isRecord(item) && item['name'] === 'parley');
  const status = isRecord(entry) && isRecord(entry['status']) ? entry['status']['status'] : null;
  return typeof status === 'string' ? status : null;
}

export function createOpencodeBridge(options: OpencodeBridgeOptions): OpencodeBridge {
  const fetchImpl = options.fetchImpl ?? fetch;
  const journal = options.journal ?? defaultJournal;
  const initialMs = options.backoffInitialMs ?? OPENCODE_BACKOFF_INITIAL_MS;
  const maxMs = options.backoffMaxMs ?? OPENCODE_BACKOFF_MAX_MS;
  const pollMs = options.mcpPollMs ?? OPENCODE_MCP_POLL_MS;
  const bridges = new Map<string, Bridge>();

  /** Journal line, then the hook chain, in event order. */
  function emit(bridge: Bridge, record: OpencodeJournalRecord): void {
    bridge.last = record;
    bridge.writes = bridge.writes.then(async () => {
      if (bridge.detached) return;
      try {
        await journal(bridge.ref, record);
      } catch (error) {
        options.log.warn('opencode journal record was not written', { ref: bridge.ref, event: record.hook_event_name, error: String(error) });
      }
      if (bridge.detached) return;
      const request: HookRequest = {
        ref: bridge.ref,
        body: { ...record },
        // A bridged record has no HTTP request to answer.
        respond: () => {},
        answered: () => false,
        onAbandon: () => {},
      };
      try {
        options.hook(request);
      } catch (error) {
        options.log.warn('opencode hook dispatch failed', { ref: bridge.ref, event: record.hook_event_name, error: String(error) });
      }
    });
  }

  function becomeReady(bridge: Bridge): void {
    if (bridge.ready || bridge.detached) return;
    bridge.ready = true;
    if (bridge.pollTimer !== undefined) clearTimeout(bridge.pollTimer);
    emit(bridge, {
      session_id: bridge.attach.sessionId,
      hook_event_name: 'SessionStart',
      timestamp: new Date().toISOString(),
      source: bridge.attach.source,
    });
    for (const record of bridge.pending) emit(bridge, record);
    bridge.pending = [];
    options.log.info('opencode session ready', { ref: bridge.ref });
    options.onReady?.(bridge.ref);
  }

  /** Readiness check: the MCP status of `parley` and the TUI. Schedules itself again until ready. */
  async function checkReady(bridge: Bridge): Promise<void> {
    if (bridge.ready || bridge.detached || bridge.polling) return;
    bridge.polling = true;
    try {
      const response = await fetchImpl(`${bridge.attach.url}/api/mcp`, {
        headers: { authorization: bridge.auth },
        signal: AbortSignal.any([bridge.abort.signal, AbortSignal.timeout(5000)]),
      });
      const status = response.ok ? parleyMcpStatus(await response.json()) : null;
      if (status === 'failed' && !bridge.mcpFailed) {
        bridge.mcpFailed = true;
        options.log.warn('opencode: the parley MCP server failed to connect', { ref: bridge.ref });
      }
      if (status === 'connected' && bridge.attach.tuiAlive()) {
        becomeReady(bridge);
        return;
      }
    } catch {
      /* the server is starting or gone; the next poll or the stream decides */
    } finally {
      bridge.polling = false;
    }
    if (!bridge.ready && !bridge.detached) {
      if (bridge.pollTimer !== undefined) clearTimeout(bridge.pollTimer);
      bridge.pollTimer = setTimeout(() => void checkReady(bridge), bridge.mcpFailed ? Math.max(pollMs, 5000) : pollMs);
      bridge.pollTimer.unref?.();
    }
  }

  /** Records that leave the journal inside a turn (the fold shows the session busy or waiting). */
  const OPEN_TURN = new Set(['UserPromptSubmit', 'PreToolUse', 'PostToolUse', 'PostToolUseFailure', 'Notification']);

  async function getJson(bridge: Bridge, route: string): Promise<unknown> {
    const response = await fetchImpl(`${bridge.attach.url}${route}`, {
      headers: { authorization: bridge.auth },
      signal: AbortSignal.any([bridge.abort.signal, AbortSignal.timeout(5000)]),
    });
    if (!response.ok) {
      await response.body?.cancel().catch(() => {});
      throw new Error(`HTTP ${response.status}`);
    }
    return response.json();
  }

  async function pendingRequests(bridge: Bridge, route: 'permission' | 'form'): Promise<Record<string, unknown>[]> {
    const id = bridge.attach.sessionId;
    const body = await getJson(bridge, `/api/session/${encodeURIComponent(id)}/${route}`);
    return isRecord(body) && Array.isArray(body['data'])
      ? body['data'].filter((item): item is Record<string, unknown> => isRecord(item) && item['sessionID'] === id)
      : [];
  }

  /** Refuse a missed scheduled permission independently of the readiness and active-turn checks. */
  async function catchUp(bridge: Bridge, scheduled: boolean): Promise<void> {
    const connection = bridge.connections;
    const reconcile = connection > 1 && bridge.ready;
    if (bridge.detached || (!reconcile && !scheduled)) return;
    const generation = bridge.generation;
    const permissionGeneration = bridge.permissionGeneration;
    try {
      const permissions = pendingRequests(bridge, 'permission').then(pending => {
        const refused = scheduled && !bridge.detached && bridge.connections === connection
          && bridge.permissionGeneration === permissionGeneration && pending.length > 0
          && options.refuseScheduledPrompt?.(bridge.ref, 'approval') === true;
        return { pending, refused };
      });
      if (!reconcile) {
        await permissions;
        return;
      }
      const [active, { pending, refused }] = await Promise.all([
        getJson(bridge, '/api/session/active'),
        permissions,
      ]);
      if (bridge.detached || bridge.generation !== generation || refused || (scheduled && bridge.connections !== connection)) return;
      const id = bridge.attach.sessionId;
      const running = isRecord(active) && isRecord(active['data']) && active['data'][id] !== undefined;
      const last = bridge.last;
      const timestamp = new Date().toISOString();
      const base = { session_id: id, timestamp, source: 'reconnect-catch-up' };
      const waiting = last?.hook_event_name === 'Notification' && last.notification_type === 'permission_prompt';
      if (pending.length > 0) {
        if (!scheduled && options.refuseScheduledPrompt?.(bridge.ref, 'approval') === true) return;
        if (!waiting) {
          const action = typeof pending[0]!['action'] === 'string' ? pending[0]!['action'] : 'permission';
          emit(bridge, { ...base, hook_event_name: 'Notification', notification_type: 'permission_prompt', message: action, tool_name: action });
        }
      } else if (!running && last !== null && OPEN_TURN.has(last.hook_event_name)) {
        emit(bridge, { ...base, hook_event_name: 'Stop' });
      }
    } catch (error) {
      if (reconcile && !bridge.detached) {
        options.log.warn('opencode catch-up after reconnect failed', { ref: bridge.ref, error: String(error) });
      }
    }
  }

  async function checkPendingForms(bridge: Bridge): Promise<void> {
    const connection = bridge.connections;
    const generation = bridge.formGeneration;
    try {
      const forms = await pendingRequests(bridge, 'form');
      if (bridge.detached || bridge.connections !== connection || bridge.formGeneration !== generation) return;
      if (forms.length > 0) {
        options.refuseScheduledPrompt?.(bridge.ref, 'question');
      }
    } catch {
      // A server without the list endpoint can still report live forms.
    }
  }

  function onEvent(bridge: Bridge, raw: unknown): void {
    if (bridge.detached || !isRecord(raw)) return;
    const id = typeof raw['id'] === 'string' ? raw['id'] : null;
    if (id !== null) {
      if (bridge.seen.has(id)) return;
      bridge.seen.add(id);
      if (bridge.seen.size > SEEN_LIMIT) bridge.seen.delete(bridge.seen.values().next().value as string);
    }
    const type = raw['type'];
    const data = raw['data'];
    if (type === 'mcp.status.changed' && isRecord(data) && data['server'] === 'parley') {
      void checkReady(bridge);
    }
    if (isRecord(data)) {
      const form = type === 'form.created' ? data['form'] : data;
      if ((type === 'form.created' || type === 'form.replied' || type === 'form.cancelled') &&
        isRecord(form) && form['sessionID'] === bridge.attach.sessionId) {
        bridge.formGeneration += 1;
        if (type === 'form.created' && options.refuseScheduledPrompt?.(bridge.ref, 'question') === true) return;
      }
    }
    if (isRecord(data) && data['sessionID'] === bridge.attach.sessionId) {
      bridge.generation += 1;
      if (type === 'permission.asked' || type === 'permission.replied') bridge.permissionGeneration += 1;
      if (type === 'permission.asked' && options.refuseScheduledPrompt?.(bridge.ref, 'approval') === true) return;
      try {
        options.onSessionEvent?.(bridge.ref);
      } catch (error) {
        options.log.warn('opencode early poll failed', { ref: bridge.ref, error: String(error) });
      }
    }
    const mapped = mapOpencodeEvent(raw, bridge.attach.sessionId, bridge.state);
    bridge.state = mapped.state;
    if (mapped.usage !== null) options.onUsage?.(bridge.ref, mapped.usage);
    for (const record of mapped.records) {
      if (bridge.ready) emit(bridge, record);
      // Before readiness the readiness record is this process's `SessionStart`; other records wait for it.
      else if (record.hook_event_name !== 'SessionStart') bridge.pending.push(record);
    }
  }

  /** Reads one connection to its end. Returns whether it delivered anything (a successful connection). */
  async function readStream(bridge: Bridge): Promise<boolean> {
    const response = await fetchImpl(`${bridge.attach.url}/api/event`, {
      headers: { authorization: bridge.auth, accept: 'text/event-stream' },
      signal: bridge.abort.signal,
    });
    if (!response.ok || response.body === null) {
      await response.body?.cancel().catch(() => {});
      return false;
    }
    bridge.connections += 1;
    const scheduled = options.isScheduledSession?.(bridge.ref) === true;
    if (scheduled) void checkPendingForms(bridge);
    void catchUp(bridge, scheduled);
    // A reconnect may have missed a `mcp.status.changed`: read the status again.
    void checkReady(bridge);
    const decoder = new TextDecoder();
    const reader = response.body.getReader();
    let buffer = '';
    let delivered = false;
    try {
      for (;;) {
        const { value, done } = await reader.read();
        if (done) break;
        delivered = true;
        buffer += decoder.decode(value, { stream: true }).replace(/\r\n?/g, '\n');
        for (let end = buffer.indexOf('\n\n'); end !== -1; end = buffer.indexOf('\n\n')) {
          const block = buffer.slice(0, end);
          buffer = buffer.slice(end + 2);
          const data = block.split('\n').filter((line) => line.startsWith('data:')).map((line) => line.slice(5).replace(/^ /, '')).join('\n');
          if (data === '') continue;
          try {
            onEvent(bridge, JSON.parse(data));
          } catch {
            /* not JSON: skipped */
          }
        }
        if (buffer.length > EVENT_LIMIT) buffer = '';
      }
    } finally {
      reader.releaseLock();
    }
    return delivered;
  }

  async function run(bridge: Bridge): Promise<void> {
    let delay = initialMs;
    while (!bridge.detached) {
      let delivered = false;
      try {
        delivered = await readStream(bridge);
      } catch {
        /* refused, reset or aborted */
      }
      if (bridge.detached) return;
      if (delivered) delay = initialMs;
      await sleep(delay, bridge.abort.signal);
      if (!delivered) delay = Math.min(maxMs, delay * 2);
    }
  }

  return {
    attach(ref, attach) {
      const key = refKey(ref);
      this.detach(ref);
      const bridge: Bridge = {
        ref,
        attach,
        auth: `Basic ${Buffer.from(`opencode:${attach.password}`).toString('base64')}`,
        state: emptyOpencodeBridgeState(),
        seen: new Set(),
        ready: false,
        pending: [],
        mcpFailed: false,
        abort: new AbortController(),
        detached: false,
        connections: 0,
        last: null,
        generation: 0,
        permissionGeneration: 0,
        formGeneration: 0,
        writes: Promise.resolve(),
        pollTimer: undefined,
        polling: false,
      };
      bridges.set(key, bridge);
      void run(bridge);
      void checkReady(bridge);
    },
    detach(ref) {
      const key = refKey(ref);
      const bridge = bridges.get(key);
      if (bridge === undefined) return;
      bridges.delete(key);
      bridge.detached = true;
      if (bridge.pollTimer !== undefined) clearTimeout(bridge.pollTimer);
      bridge.abort.abort();
    },
    ready(ref) {
      return bridges.get(refKey(ref))?.ready === true;
    },
    connections(ref) {
      return bridges.get(refKey(ref))?.connections ?? 0;
    },
    stopAll() {
      for (const key of [...bridges.keys()]) {
        const bridge = bridges.get(key)!;
        this.detach(bridge.ref);
      }
    },
  };
}
