import { readFile } from 'node:fs/promises';
import net from 'node:net';
import {
  createGuestBrowserWire, guestBrowserLocalPaths,
  type GuestBrowserGrant, type GuestBrowserPolicy, type linkBrowserVerdictSchema, type WorksSnapshot,
} from '@parley/protocol';
import { guestPerf, guestPerfNow } from '@parley/protocol/guest-perf';
import { guestContinuousInput, type GuestBrowserCommand, type GuestBrowserEvent, type GuestBrowserFrame } from '@parley/protocol/remote';

type Presenter = {
  command(msg: GuestBrowserCommand): void | Promise<void>;
  dispose(): void | Promise<void>;
  /** `false` — панели презентера больше нет (браузер выключили и включили быстрее проверки Host, допуск тот же). */
  current(): boolean;
};
type Verdict = ReturnType<typeof linkBrowserVerdictSchema.parse>;
/** Сессия участника ссылки: по ней Desktop находит панель. */
export type GuestBrowserRef = Extract<Verdict, { ok: true }>['ref'];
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
  verify: (grant: GuestBrowserGrant, pageId?: string) => Promise<Verdict>;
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
  /** Идущая проверка: проверки по кэшу присоединяются к ней, а не зовут Host заново. */
  asking?: { at: number; generation: number; result: Promise<boolean> };
  /** Растёт, когда сессия в снимке работ изменилась: ответ Host, спрошенный раньше, отметкой не становится. */
  generation: number;
  /** Гостевое состояние сессии из последнего снимка работ. */
  mark?: string;
  /** Последний ack участника, ещё не отданный презентеру: он подтверждает и все более ранние. */
  ack?: { message: GuestBrowserCommand; arrivedAt: number | undefined };
  acking: boolean;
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
/** Всё, что снимок работ говорит о праве участника на сессию: нет сессии — `null`. */
const sessionMark = (snapshot: WorksSnapshot, ref: GuestBrowserRef): string => {
  const map = snapshot.entries.find(e => e.projectPath === ref.projectPath && e.map.work.id === ref.workId)?.map;
  const session = map?.sessions.find(s => s.id === ref.sessionId);
  return JSON.stringify(map && session ? [map.work.status, session.lifecycle, session.shared, session.sharedBrowser] : null);
};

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
    entry.commands.tasks.length = 0;
    entry.out.tasks.length = 0;
    delete entry.verifiedAt;
    delete entry.asking;
    delete entry.ack;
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
  const ask = async (entry: Entry, pageId: string | undefined, at: number, generation: number): Promise<boolean> => {
    try {
      const result = await options.verify(entry.grant, pageId);
      if (result.ok && sameSession(entry, result.ref) && live(entry)) {
        if (generation === entry.generation) entry.verifiedAt = Math.max(entry.verifiedAt ?? 0, at);
        return true;
      }
    } catch { /* Host unavailable means the grant cannot be used. */ }
    closeEntry(entry);
    return false;
  };
  const verify = async (entry: Entry, pageId?: string, cached = false): Promise<boolean> => {
    // Мёртвый показ закрывается здесь: Bridge сообщит странице гостя, и её повторный `guest.hello` поднимет новый.
    if (!live(entry) || entry.presenter?.current() === false) { closeEntry(entry); return false; }
    const at = Date.now();
    if (cached) {
      if (entry.verifiedAt !== undefined && at - entry.verifiedAt < VERDICT_MS) return true;
      const asking = entry.asking;
      if (asking && asking.generation === entry.generation && at - asking.at < VERDICT_MS) return asking.result;
    }
    const result = ask(entry, pageId, at, entry.generation);
    entry.asking = { at, generation: entry.generation, result };
    return result;
  };
  const execute = async (entry: Entry, message: GuestBrowserCommand, arrivedAt: number | undefined) => {
    const startAt = guestPerf && guestPerfNow();
    if (!await verify(entry, undefined, message.type === 'browser.ack' || guestContinuousInput(message))) return;
    const verifiedAt = guestPerf && guestPerfNow();
    await entry.presenter?.command(message);
    guestPerf?.({ at: 'link.command', type: message.type, seq: 'seq' in message ? message.seq : undefined, arrived: arrivedAt, start: startAt, verified: verifiedAt, done: guestPerfNow() });
  };
  /** Ack только освобождает окно кадров: выполняющуюся перед ним команду он не ждёт, и в очереди он всегда один. */
  const acknowledge = async (entry: Entry) => {
    if (entry.acking) return;
    entry.acking = true;
    try {
      while (live(entry) && entry.presenter && entry.ack) {
        const { message, arrivedAt } = entry.ack;
        delete entry.ack;
        await execute(entry, message, arrivedAt);
      }
    } catch { closeEntry(entry); }
    finally { entry.acking = false; }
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
    const entry: Entry = { grant, controller: new AbortController(), alive: true, commands: { busy: false, tasks: [] }, out: { busy: false, tasks: [] }, bytes: 0, generation: 0, acking: false,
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
      void acknowledge(entry);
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
          if (message.type === 'browser.ack') { entry.ack = { message, arrivedAt }; void acknowledge(entry); }
          else enqueue(entry, entry.commands, Buffer.byteLength(JSON.stringify(message)), () => execute(entry, message, arrivedAt));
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
  /**
   * Снимок работ: разрешение спрашивается заново лишь там, где изменилась сама гостевая сессия (или её не стало).
   * Отзыв в снимок не пишется — он закрывает канал, и кэш уходит вместе с ним.
   */
  const works = (snapshot: WorksSnapshot) => {
    for (const entry of entries.values()) {
      if (!entry.ref) continue;
      const mark = sessionMark(snapshot, entry.ref);
      if (mark === entry.mark) continue;
      entry.mark = mark; entry.generation++; delete entry.verifiedAt;
    }
  };
  return { setEnabled, clear, works, dispose() { setEnabled(false); clearInterval(recheck); } };
}
