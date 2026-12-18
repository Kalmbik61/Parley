import { readFile } from 'node:fs/promises';
import net from 'node:net';
import {
  createGuestBrowserWire, guestBrowserLocalPaths,
  type GuestBrowserGrant, type GuestBrowserPolicy, type GuestOwnerResults,
} from '@parley/protocol';
import { guestPerf, guestPerfNow } from '@parley/protocol/guest-perf';
import { guestContinuousInput, type GuestBrowserCommand, type GuestBrowserEvent, type GuestBrowserFrame } from '@parley/protocol/remote';

type Presenter = { command(msg: GuestBrowserCommand): void | Promise<void>; dispose(): void | Promise<void> };
/** Сессия гостевого допуска: по ней Desktop находит панель. */
export type GuestBrowserRef = Extract<GuestOwnerResults['guest.browser.verify'], { ok: true }>['ref'];
export type PresenterOptions = {
  ref: GuestBrowserRef;
  browser: GuestBrowserPolicy;
  signal: AbortSignal;
  /** `cached` — для кадров, ack и непрерывного ввода годится разрешение не старше `VERDICT_MS`. */
  verify: (pageId?: string, cached?: boolean) => Promise<boolean>;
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
  /** Когда спрошено последнее разрешение Host (он проверяет допуск, не вкладку). */
  verifiedAt?: number;
  /** Команды участника и исходящее идут своими очередями: кадр не ждёт, пока команды выполнятся (G53b). */
  commands: Lane;
  out: Lane;
  bytes: number;
  latest?: { frame: GuestBrowserFrame; payload: Uint8Array };
  timer: NodeJS.Timeout;
};

type Lane = { busy: boolean; tasks: Array<{ size: number; run: () => Promise<void> }> };
/** Сколько после запроса годится разрешение для кадров, ack и непрерывного ввода: отзыв без события останавливает их не позже. */
const VERDICT_MS = 250;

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
  /** Растёт при изменении карт: ответ Host, спрошенный раньше, отметкой не становится. */
  let generation = 0;
  const dispose = (presenter: Presenter) => { void Promise.resolve().then(() => presenter.dispose()).catch(() => {}); };
  const closeEntry = (entry: Entry, notify = true) => {
    if (!entry.alive) return;
    entry.alive = false;
    entry.controller.abort();
    entries.delete(entry.grant.grantId);
    clearTimeout(entry.timer);
    entry.commands.tasks.length = 0;
    entry.out.tasks.length = 0;
    delete entry.verifiedAt;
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
  const verify = async (entry: Entry, pageId?: string, cached = false): Promise<boolean> => {
    if (!live(entry)) { closeEntry(entry); return false; }
    const at = Date.now();
    if (cached && entry.verifiedAt !== undefined && at - entry.verifiedAt < VERDICT_MS) return true;
    const asked = generation;
    try {
      const result = await options.verify(entry.grant, pageId);
      if (result.ok && sameSession(entry, result.ref) && live(entry)) {
        if (asked === generation) entry.verifiedAt = Math.max(entry.verifiedAt ?? 0, at);
        return true;
      }
    } catch { /* Host unavailable means the grant cannot be used. */ }
    closeEntry(entry);
    return false;
  };
  /** События уходят раньше кадра, выпущенного после них; кадр — когда событий не осталось. */
  const pump = async (entry: Entry, lane: Lane) => {
    if (lane.busy || !entry.presenter || !live(entry)) return;
    lane.busy = true;
    try {
      while (live(entry)) {
        const task = lane.tasks.shift();
        if (task) { entry.bytes -= task.size; await task.run(); continue; }
        if (lane !== entry.out) break;
        const latest = entry.latest;
        delete entry.latest;
        if (!latest) break;
        const startAt = guestPerf && guestPerfNow();
        if (await verify(entry, latest.frame.pageId, true)) {
          const verifiedAt = guestPerf && guestPerfNow();
          wire?.send({ type: 'frame', id: entry.grant.grantId, frame: latest.frame }, latest.payload);
          guestPerf?.({ at: 'link.frame', pageId: latest.frame.pageId, seq: latest.frame.seq, queued: queuedAt.get(latest.frame), start: startAt, verified: verifiedAt, sent: guestPerfNow() });
        }
      }
    } catch { closeEntry(entry); }
    finally { lane.busy = false; }
  };
  const enqueue = (entry: Entry, lane: Lane, size: number, run: () => Promise<void>) => {
    if (!live(entry)) return;
    if (entry.commands.tasks.length + entry.out.tasks.length >= 128 || entry.bytes + size > 256 * 1024) return closeEntry(entry);
    lane.tasks.push({ size, run });
    entry.bytes += size;
    void pump(entry, lane);
  };
  const attach = async (grant: GuestBrowserGrant) => {
    const existing = entries.get(grant.grantId);
    if (existing) { closeEntry(existing); return; }
    if (entries.size >= 16 || grant.expiresAt <= Date.now()) {
      wire?.send({ type: 'close', id: grant.grantId });
      return;
    }
    const entry: Entry = { grant, controller: new AbortController(), alive: true, commands: { busy: false, tasks: [] }, out: { busy: false, tasks: [] }, bytes: 0,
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
        verify: (pageId, cached) => verify(entry, pageId, cached),
        emit: message => enqueue(entry, entry.out, Buffer.byteLength(JSON.stringify(message)), async () => {
          // `browser.moved` — эхо движения участника, идёт с той же проверкой, что само движение.
          if (await verify(entry, 'pageId' in message ? message.pageId : undefined, message.type === 'browser.moved')) wire?.send({ type: 'event', id: grant.grantId, message });
        }),
        frame: (frame, payload) => {
          if (!live(entry)) return;
          if (payload.byteLength > 512 * 1024 || payload.byteLength !== frame.byteLength) return closeEntry(entry);
          if (guestPerf) queuedAt.set(frame, guestPerfNow());
          entry.latest = { frame, payload: Uint8Array.from(payload) };
          void pump(entry, entry.out);
        },
      });
      if (!live(entry)) { dispose(presenter); return; }
      entry.presenter = presenter;
      void pump(entry, entry.commands);
      void pump(entry, entry.out);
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
          const continuous = guestContinuousInput(message);
          if (entry.commands.tasks.length >= 32 && continuous) {
            // The guest waits for this answer before sending the next movement. It only echoes its own request.
            if (message.type === 'browser.move') wire?.send({ type: 'event', id: packet.id, message: { type: 'browser.moved', pageId: message.pageId, geometryId: message.geometryId, seq: message.seq, rect: null } });
            return;
          }
          const arrivedAt = guestPerf && guestPerfNow();
          const run = async () => {
            const startAt = guestPerf && guestPerfNow();
            if (!await verify(entry, undefined, continuous || message.type === 'browser.ack')) return;
            const verifiedAt = guestPerf && guestPerfNow();
            await entry.presenter?.command(message);
            guestPerf?.({ at: 'link.command', type: message.type, seq: 'seq' in message ? message.seq : undefined, arrived: arrivedAt, start: startAt, verified: verifiedAt, done: guestPerfNow() });
          };
          // Ack только освобождает окно кадров: выполняющуюся перед ним команду он не ждёт.
          if (message.type === 'browser.ack') void run().catch(() => closeEntry(entry));
          else enqueue(entry, entry.commands, Buffer.byteLength(JSON.stringify(message)), run);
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
    for (const entry of entries.values()) if (!entry.commands.busy && entry.presenter) enqueue(entry, entry.commands, 0, async () => { await verify(entry); });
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
  /** Карты изменились (снимок работ): отзыв мог уже случиться, разрешения спрашиваются заново. */
  const invalidate = () => { generation++; for (const entry of entries.values()) delete entry.verifiedAt; };
  return { setEnabled, clear, invalidate, dispose() { setEnabled(false); clearInterval(recheck); } };
}
