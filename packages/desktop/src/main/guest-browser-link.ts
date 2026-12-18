import { readFile } from 'node:fs/promises';
import net from 'node:net';
import {
  createGuestBrowserWire, guestBrowserLocalPaths,
  type GuestBrowserGrant, type GuestBrowserPolicy, type GuestOwnerResults,
} from '@parley/protocol';
import { guestPerf, guestPerfNow } from '@parley/protocol/guest-perf';
import type { GuestBrowserCommand, GuestBrowserEvent, GuestBrowserFrame } from '@parley/protocol/remote';

type Presenter = { command(msg: GuestBrowserCommand): void | Promise<void>; dispose(): void | Promise<void> };
/** Сессия гостевого допуска: по ней Desktop находит панель. */
export type GuestBrowserRef = Extract<GuestOwnerResults['guest.browser.verify'], { ok: true }>['ref'];
export type PresenterOptions = {
  ref: GuestBrowserRef;
  browser: GuestBrowserPolicy;
  signal: AbortSignal;
  verify: (pageId?: string) => Promise<boolean>;
  emit: (msg: GuestBrowserEvent) => void;
  frame: (frame: GuestBrowserFrame, payload: Uint8Array) => void;
};
interface Options {
  dir: string;
  verify: (grant: GuestBrowserGrant, pageId?: string) => Promise<GuestOwnerResults['guest.browser.verify']>;
  createPresenter: (options: PresenterOptions) => Promise<Presenter>;
}
type Entry = {
  grant: GuestBrowserGrant;
  controller: AbortController;
  alive: boolean;
  /** Сессия первой проверки; другая в следующей — отказ. */
  ref?: GuestBrowserRef;
  presenter?: Presenter;
  busy: boolean;
  tasks: Array<{ size: number; run: () => Promise<void> }>;
  bytes: number;
  latest?: { frame: GuestBrowserFrame; payload: Uint8Array };
  timer: NodeJS.Timeout;
};

const droppable = (message: GuestBrowserCommand) => message.type === 'browser.move'
  || message.type === 'browser.input' && (message.action.kind === 'wheel' || message.action.kind === 'pointer' && message.action.phase === 'move');

/** Main-only link. No renderer IPC, phone control handlers or Desktop broadcasts enter this path. */
export function createGuestBrowserLink(options: Options) {
  const paths = guestBrowserLocalPaths(options.dir);
  const entries = new Map<string, Entry>();
  let enabled = false;
  let epoch = 0;
  let socket: net.Socket | undefined;
  let wire: ReturnType<typeof createGuestBrowserWire> | undefined;
  let retry: NodeJS.Timeout | undefined;
  /** Только замер: когда презентер отдал кадр. */
  const queuedAt = new WeakMap<GuestBrowserFrame, number>();
  const dispose = (presenter: Presenter) => { void Promise.resolve().then(() => presenter.dispose()).catch(() => {}); };
  const closeEntry = (entry: Entry, notify = true) => {
    if (!entry.alive) return;
    entry.alive = false;
    entry.controller.abort();
    entries.delete(entry.grant.grantId);
    clearTimeout(entry.timer);
    entry.tasks.length = 0;
    entry.bytes = 0;
    delete entry.latest;
    if (entry.presenter) dispose(entry.presenter);
    if (notify) wire?.send({ type: 'close', id: entry.grant.grantId });
  };
  const clear = (admissionId?: string) => {
    for (const entry of [...entries.values()]) if (!admissionId || entry.grant.admissionId === admissionId) closeEntry(entry);
  };
  const live = (entry: Entry) => entry.alive && enabled && entry.grant.expiresAt > Date.now();
  // Ответ без `ref` (старый Host) — отказ: без сессии показывать нечего.
  const sameSession = (entry: Entry, ref: GuestBrowserRef | undefined): boolean => {
    if (ref === undefined) return false;
    entry.ref ??= ref;
    return entry.ref.projectPath === ref.projectPath && entry.ref.workId === ref.workId && entry.ref.sessionId === ref.sessionId;
  };
  const verify = async (entry: Entry, pageId?: string): Promise<boolean> => {
    if (!live(entry)) { closeEntry(entry); return false; }
    try {
      const result = await options.verify(entry.grant, pageId);
      if (result.ok && sameSession(entry, result.ref) && live(entry)) return true;
    } catch { /* Host unavailable means the grant cannot be used. */ }
    closeEntry(entry);
    return false;
  };
  const pump = async (entry: Entry) => {
    if (entry.busy || !entry.presenter || !live(entry)) return;
    entry.busy = true;
    try {
      while (live(entry)) {
        const task = entry.tasks.shift();
        if (task) { entry.bytes -= task.size; await task.run(); continue; }
        const latest = entry.latest;
        delete entry.latest;
        if (!latest) break;
        const startAt = guestPerf && guestPerfNow();
        if (await verify(entry, latest.frame.pageId)) {
          const verifiedAt = guestPerf && guestPerfNow();
          wire?.send({ type: 'frame', id: entry.grant.grantId, frame: latest.frame }, latest.payload);
          guestPerf?.({ at: 'link.frame', pageId: latest.frame.pageId, seq: latest.frame.seq, queued: queuedAt.get(latest.frame), start: startAt, verified: verifiedAt, sent: guestPerfNow() });
        }
      }
    } catch { closeEntry(entry); }
    finally { entry.busy = false; }
  };
  const enqueue = (entry: Entry, size: number, run: () => Promise<void>) => {
    if (!live(entry)) return;
    if (entry.tasks.length >= 128 || entry.bytes + size > 256 * 1024) return closeEntry(entry);
    entry.tasks.push({ size, run });
    entry.bytes += size;
    void pump(entry);
  };
  const attach = async (grant: GuestBrowserGrant) => {
    const existing = entries.get(grant.grantId);
    if (existing) { closeEntry(existing); return; }
    if (entries.size >= 16 || grant.expiresAt <= Date.now()) {
      wire?.send({ type: 'close', id: grant.grantId });
      return;
    }
    const entry: Entry = { grant, controller: new AbortController(), alive: true, busy: false, tasks: [], bytes: 0,
      timer: setTimeout(() => closeEntry(entry), Math.min(grant.expiresAt - Date.now(), 2_147_483_647)) };
    entry.timer.unref();
    entries.set(grant.grantId, entry);
    try {
      const result = await options.verify(grant);
      if (!result.ok || !live(entry) || !sameSession(entry, result.ref)) return closeEntry(entry);
      const presenter = await options.createPresenter({
        ref: result.ref,
        browser: result.browser,
        signal: entry.controller.signal,
        verify: pageId => verify(entry, pageId),
        emit: message => enqueue(entry, Buffer.byteLength(JSON.stringify(message)), async () => {
          if (await verify(entry, 'pageId' in message ? message.pageId : undefined)) wire?.send({ type: 'event', id: grant.grantId, message });
        }),
        frame: (frame, payload) => {
          if (!live(entry)) return;
          if (payload.byteLength > 512 * 1024 || payload.byteLength !== frame.byteLength) return closeEntry(entry);
          if (guestPerf) queuedAt.set(frame, guestPerfNow());
          entry.latest = { frame, payload: Uint8Array.from(payload) };
          void pump(entry);
        },
      });
      if (!live(entry)) { dispose(presenter); return; }
      entry.presenter = presenter;
      void pump(entry);
    } catch { closeEntry(entry); }
  };
  const schedule = (attempt: number) => {
    if (!enabled || attempt !== epoch || retry) return;
    retry = setTimeout(() => { retry = undefined; void connect(attempt); }, 500);
    retry.unref();
  };
  const connect = async (attempt: number) => {
    try {
      const token = (await readFile(paths.tokenPath, 'utf8')).trim();
      if (!enabled || attempt !== epoch) return;
      if (!/^[a-f0-9]{64}$/.test(token)) return schedule(attempt);
      const next = net.createConnection(paths.socketPath);
      socket = next;
      let ready = false;
      const timeout = setTimeout(() => next.destroy(), 1500);
      timeout.unref();
      const connection = createGuestBrowserWire(next, packet => {
        if (!ready) {
          if (packet.type !== 'ready') return connection.close();
          ready = true;
          clearTimeout(timeout);
          return;
        }
        if (packet.type === 'attach') void attach(packet.grant);
        else if (packet.type === 'close') {
          const entry = entries.get(packet.id);
          if (entry) closeEntry(entry, false);
        } else if (packet.type === 'command') {
          const entry = entries.get(packet.id);
          if (!entry) return;
          const message = packet.message as GuestBrowserCommand;
          // A backlog of continuous input loses that input, not the whole browser access.
          if (entry.tasks.length >= 32 && droppable(message)) {
            // The guest waits for this answer before sending the next movement. It only echoes its own request.
            if (message.type === 'browser.move') wire?.send({ type: 'event', id: packet.id, message: { type: 'browser.moved', pageId: message.pageId, geometryId: message.geometryId, seq: message.seq, rect: null } });
            return;
          }
          const arrivedAt = guestPerf && guestPerfNow();
          enqueue(entry, Buffer.byteLength(JSON.stringify(message)), async () => {
            const startAt = guestPerf && guestPerfNow();
            if (!await verify(entry)) return;
            const verifiedAt = guestPerf && guestPerfNow();
            await entry.presenter?.command(message);
            guestPerf?.({ at: 'link.command', type: message.type, seq: 'seq' in message ? message.seq : undefined, arrived: arrivedAt, start: startAt, verified: verifiedAt, done: guestPerfNow() });
          });
        } else connection.close();
      });
      wire = connection;
      next.once('connect', () => connection.send({ type: 'hello', token }));
      next.once('close', () => {
        clearTimeout(timeout);
        if (socket !== next) return;
        socket = undefined;
        wire = undefined;
        clear();
        schedule(attempt);
      });
    } catch { schedule(attempt); }
  };
  const recheck = setInterval(() => {
    for (const entry of entries.values()) if (!entry.busy && entry.presenter) enqueue(entry, 0, async () => { await verify(entry); });
  }, 1000);
  recheck.unref();
  const setEnabled = (value: boolean) => {
    if (enabled === value) return;
    enabled = value;
    epoch++;
    if (retry) clearTimeout(retry);
    retry = undefined;
    clear();
    const previous = socket;
    socket = undefined;
    wire = undefined;
    previous?.destroy();
    if (enabled) void connect(epoch);
  };
  return { setEnabled, clear, dispose() { setEnabled(false); clearInterval(recheck); } };
}
