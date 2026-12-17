/** Отдельный показ временного профиля. Все отложенные действия снова проверяют допуск и геометрию. */
import { randomUUID } from 'node:crypto';
import { nativeImage } from 'electron';
import type { GuestBrowserPolicy } from '@parley/protocol';
import {
  GUEST_FRAME_MAX_BYTES, guestClientMessageSchema, guestServerMessageSchema,
  type GuestBrowserCommand, type GuestBrowserEvent, type GuestBrowserFrame,
} from '@parley/protocol/remote';
import { createGuestContext } from './guest-context.js';
import { createGuestProfile, type GuestPage, type GuestProfile } from './guest-profile.js';
import { createPageMirror, MIRROR } from './page-mirror.js';
import { FRAME_ACK_MS } from './page-presenter.js';
import { createGuestInput } from './agent-input.js';
import { viewportCommands } from './emulation.js';
import type { Inspector } from './inspector.js';

export interface GuestContextTarget {
  page: GuestPage;
  geometryId: string;
  size: { width: number; height: number };
  verify(): Promise<boolean>;
}
export interface GuestContextHandler {
  command(msg: Extract<GuestBrowserCommand, { type: 'browser.capture' | 'browser.pick' | 'browser.move' }>, target: GuestContextTarget): void | Promise<void>;
  invalidate(pageId: string): void;
  dispose(): void | Promise<void>;
}

const VERIFY_MS = 2_000;
const COMMAND_MS = 10_000;
const MAX_COMMANDS = 64;
const DEFAULT_SIZE = { width: 1280, height: 800 };
const stale = () => new Error('stale_page');
class CommandTimeout extends Error {}

function deadline<T>(operation: Promise<T>, ms: number): Promise<T> {
  let timer: NodeJS.Timeout;
  return Promise.race([operation, new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => reject(new CommandTimeout('unavailable')), ms);
    timer.unref();
  })]).finally(() => clearTimeout(timer));
}

interface Entry {
  page: GuestPage;
  geometryId: string;
  size: { width: number; height: number };
  mobile: boolean;
  loading: boolean;
  seq: number;
  pending: Buffer | null;
  unacked: number | null;
  ackTimer: NodeJS.Timeout | undefined;
  delivering: boolean;
  stream: object | null;
  starting: Promise<void> | null;
  restart: boolean;
  input: ReturnType<typeof createGuestInput>;
  listeners: Array<() => void>;
}

export async function createGuestPresenter(options: {
  browser: GuestBrowserPolicy;
  signal?: AbortSignal;
  verify(pageId?: string): Promise<boolean>;
  emit(msg: GuestBrowserEvent): void;
  frame(frame: GuestBrowserFrame, payload: Uint8Array): void;
}): Promise<{ command(msg: GuestBrowserCommand): Promise<void>; dispose(): Promise<void> }> {
  options.signal?.throwIfAborted();
  const lifetime = new AbortController();
  let profile: GuestProfile | undefined;
  let context: GuestContextHandler | undefined;
  let closed = false;
  let disposing: Promise<void> | undefined;
  let visible = true;
  let active: string | null = null;
  let stateDirty = false;
  let stateSending = false;
  const entries = new Map<string, Entry>();
  const jobs: Array<{ msg: GuestBrowserCommand; resolve(): void }> = [];
  let working = false;

  const error = (code: 'stale_page' | 'unavailable' | 'bad_request' | 'rate_limited' | 'too_large') => {
    if (!closed) options.emit({ type: 'browser.error', code });
  };
  const owned = (e: Entry) => !closed && entries.get(e.page.id) === e && profile?.page(e.page.id) === e.page && !e.page.contents.isDestroyed();
  const current = (e: Entry, geometryId: string) => owned(e) && visible && active === e.page.id && e.geometryId === geometryId && !e.loading;
  const clearFrames = (e: Entry) => {
    clearTimeout(e.ackTimer); e.ackTimer = undefined;
    e.pending = null; e.unacked = null; e.stream = null; e.restart = false;
  };
  const dispose = (): Promise<void> => {
    if (disposing) return disposing;
    closed = true;
    options.signal?.removeEventListener('abort', abort);
    for (const job of jobs.splice(0)) job.resolve();
    clearInterval(recheck);
    for (const e of entries.values()) {
      clearFrames(e);
      for (const remove of e.listeners) remove();
    }
    entries.clear();
    lifetime.abort();
    disposing = Promise.all([
      Promise.resolve().then(() => profile?.dispose()),
      Promise.resolve().then(() => context?.dispose()),
    ]).then(() => {});
    return disposing;
  };
  const verify = async (e?: Entry): Promise<boolean> => {
    if (closed || (e && !owned(e))) return false;
    let allowed = false;
    try { allowed = await deadline(options.verify(e?.page.id), VERIFY_MS); } catch { /* Закрыто при недоступном Host. */ }
    if (!allowed) { void dispose().catch(() => {}); return false; }
    return !closed && (!e || owned(e));
  };
  const authorize = async (e: Entry, geometryId?: string) => {
    if (!owned(e) || (geometryId !== undefined && !current(e, geometryId))) throw stale();
    if (!await verify(e)) throw stale();
    if (geometryId !== undefined && !current(e, geometryId)) throw stale();
  };

  const sendState = async () => {
    if (stateSending || !profile || closed) return;
    stateSending = true;
    try {
      while (stateDirty && !closed) {
        stateDirty = false;
        if (!await verify()) return;
        const pages = [...entries.values()].filter(owned).map(e => {
          const p = e.page.state();
          return { pageId: p.id, geometryId: e.geometryId, url: p.url || 'about:blank', title: [...p.title].slice(0, 256).join(''), error: p.error };
        });
        const message = guestServerMessageSchema.safeParse({ type: 'browser.state', pages, activePageId: active });
        if (message.success) options.emit(message.data as GuestBrowserEvent);
        else error('too_large');
      }
    } finally { stateSending = false; }
  };
  const changed = () => { stateDirty = true; void sendState().catch(() => { error('unavailable'); }); };

  // PageMirror проверяет допуск и для внутренних ACK/резервных снимков, а не только при start.
  const mirrorInspector: Pick<Inspector, 'send' | 'onEvent' | 'onDestroyed'> = {
    async send<T>(id: number, method: string, params?: Record<string, unknown>): Promise<T> {
      const e = [...entries.values()].find(e => e.page.contents.id === id);
      if (!e) throw stale();
      await authorize(e);
      return profile!.inspector.send<T>(id, method, params);
    },
    onEvent: (id, method, listener) => profile!.inspector.onEvent(id, method, listener),
    onDestroyed: listener => profile!.inspector.onDestroyed(listener),
  };
  let mirror: ReturnType<typeof createPageMirror> | undefined;
  const stop = (e: Entry) => {
    const streaming = e.stream !== null;
    clearFrames(e);
    if (streaming) void mirror?.stop(e.page.contents.id).catch(() => {});
  };
  const flush = async (e: Entry) => {
    if (e.delivering || e.unacked !== null || !e.pending) return;
    const geometryId = e.geometryId;
    e.delivering = true;
    try {
      await authorize(e, geometryId);
      const pending = e.pending; e.pending = null;
      if (!pending) return;
      // Резервный captureScreenshot может прийти в DPR дисплея; в сеть всегда идёт CSS 1×.
      const image = nativeImage.createFromBuffer(pending);
      if (image.isEmpty()) return;
      const size = image.getSize();
      const jpeg = size.width === e.size.width && size.height === e.size.height ? pending
        : image.resize({ ...e.size, quality: 'good' }).toJPEG(MIRROR.quality);
      if (!jpeg.byteLength || jpeg.byteLength > GUEST_FRAME_MAX_BYTES || !current(e, geometryId)) return;
      const seq = ++e.seq;
      e.unacked = seq;
      e.ackTimer = setTimeout(() => {
        e.ackTimer = undefined;
        if (e.unacked !== seq) return;
        e.unacked = null; void flush(e);
      }, FRAME_ACK_MS);
      e.ackTimer.unref();
      options.frame({ type: 'browser.frame', pageId: e.page.id, geometryId, seq, ...e.size, mime: 'image/jpeg', byteLength: jpeg.byteLength }, jpeg);
    } catch { /* Отзыв или новая геометрия отбрасывают кадр. */ }
    finally {
      e.delivering = false;
      if (e.pending && e.unacked === null && current(e, e.geometryId)) void flush(e);
    }
  };
  const frame = (e: Entry, token: object, bytes: Buffer) => {
    if (e.stream !== token || !current(e, e.geometryId) || !bytes.byteLength || bytes.byteLength > 8 * 1024 * 1024) return;
    e.pending = bytes;
    void flush(e);
  };
  const startOne = async (e: Entry) => {
    const geometryId = e.geometryId;
    try {
      await authorize(e, geometryId);
      const token = {}; e.stream = token;
      await mirror!.start(e.page.contents.id, { ...e.size, dpr: 1 }, bytes => frame(e, token, bytes));
      if (!current(e, geometryId) || e.stream !== token) return;
      const shot = await mirrorInspector.send<{ data?: string }>(e.page.contents.id, 'Page.captureScreenshot', { format: 'jpeg', quality: MIRROR.quality, captureBeyondViewport: false });
      if (typeof shot.data === 'string' && current(e, geometryId)) frame(e, token, Buffer.from(shot.data, 'base64'));
    } catch { /* Следующая навигация/visibility попробует снова. */ }
  };

  const start = (e: Entry): Promise<void> => {
    if (!mirror) return Promise.resolve();
    e.restart = true;
    if (e.starting) return e.starting;
    e.starting = (async () => {
      while (e.restart && !closed) { e.restart = false; await startOne(e); }
    })().finally(() => { e.starting = null; if (e.restart && !closed) void start(e); });
    return e.starting;
  };

  const invalidate = (e: Entry) => {
    e.geometryId = randomUUID(); stop(e); void e.input.reset(); context?.invalidate(e.page.id);
  };
  const update = (e: Entry, restart: boolean) => {
    invalidate(e); changed();
    if (restart && visible && active === e.page.id && !e.loading) void start(e);
  };
  const register = (page: GuestPage) => {
    if (closed) { page.destroy(); return; }
    if (entries.has(page.id)) return;
    if (entries.size >= 32) { page.destroy(); return; }
    const e: Entry = { page, geometryId: randomUUID(), size: { ...DEFAULT_SIZE }, mobile: false, loading: false,
      seq: 0, pending: null, unacked: null, ackTimer: undefined, delivering: false, stream: null, starting: null, restart: false, input: createGuestInput({ contents: page.contents, inspector: { send: (id, method, params) => profile!.inspector.send(id, method, params) }, size: () => e.size, mobile: () => e.mobile, verify: () => authorize(e), error }), listeners: [] };
    entries.set(page.id, e);
    if (active === null) active = page.id;
    const source: NodeJS.EventEmitter = page.contents;
    const listen = <Args extends unknown[]>(name: string, fn: (...args: Args) => void) => {
      source.on(name, fn); e.listeners.push(() => source.removeListener(name, fn));
    };
    listen('did-start-navigation', (details: Electron.Event<Electron.WebContentsDidStartNavigationEventParams>) => { if (details.isMainFrame) { e.loading = true; update(e, false); } });
    listen('did-navigate', () => { update(e, false); });
    listen('did-navigate-in-page', (_event, _url, main) => { if (main) { e.loading = false; update(e, true); } });
    const ready = () => {
      if (!e.loading) return;
      e.loading = false; changed();
      if (visible && active === e.page.id) void start(e);
    };
    listen('dom-ready', ready);
    listen('did-stop-loading', ready);
    listen('page-title-updated', changed);
    listen('did-fail-load', changed);
    listen('render-process-gone', () => { e.loading = true; update(e, false); });
    listen('destroyed', () => {
      invalidate(e); for (const remove of e.listeners) remove(); entries.delete(page.id);
      if (active === page.id) { active = entries.keys().next().value ?? null; const next = active ? entries.get(active) : null; if (next) update(next, true); }
      changed();
    });
    changed();
  };

  const execute = async (msg: GuestBrowserCommand) => {
    if (closed) return;
    if (msg.type === 'browser.open') {
      if (entries.size >= 32) { error('rate_limited'); return; }
      if (!await verify()) return;
      const page = await profile!.open(msg.url); register(page);
      if (closed) { page.destroy(); return; }
      const old = active ? entries.get(active) : null;
      if (old?.page === page) {
        changed(); if (!old.stream && !old.starting) void start(old);
        return;
      }
      if (old) invalidate(old);
      active = page.id; update(entries.get(page.id)!, true); return;
    }
    if (!('pageId' in msg)) return;
    const e = entries.get(msg.pageId);
    if (!e || !owned(e) || e.geometryId !== msg.geometryId || (msg.type !== 'browser.select' && msg.type !== 'browser.close' && active !== e.page.id)) { error('stale_page'); return; }
    if (!await verify(e) || e.geometryId !== msg.geometryId) return;
    if (msg.type === 'browser.select') {
      const old = active ? entries.get(active) : null; if (old) invalidate(old);
      active = e.page.id; update(e, true); return;
    }
    if (msg.type === 'browser.close') { profile!.close(e.page.id); return; }
    await authorize(e, msg.geometryId);
    switch (msg.type) {
      case 'browser.input': await e.input.send(msg.action, () => authorize(e, msg.geometryId)); break;
      case 'browser.find': if (msg.text) e.page.contents.findInPage(msg.text, { forward: msg.forward }); else e.page.contents.stopFindInPage('clearSelection'); break;
      case 'browser.capture': case 'browser.pick': case 'browser.move':
        if (msg.type === 'browser.move') {
          if (msg.x >= e.size.width || msg.y >= e.size.height) { error('bad_request'); break; }
          if (!msg.inspect) {
            await e.input.send({ kind: 'pointer', phase: 'move', x: msg.x, y: msg.y, button: 0 }, () => authorize(e, msg.geometryId));
            await authorize(e, msg.geometryId);
            options.emit({ type: 'browser.moved', pageId: msg.pageId, geometryId: msg.geometryId, seq: msg.seq, rect: null });
            break;
          }
        }
        if (!context) { error('unavailable'); break; }
        await context.command(msg, { page: e.page, geometryId: msg.geometryId, size: { ...e.size }, verify: async () => current(e, msg.geometryId) && await verify(e) && current(e, msg.geometryId) }); break;
      case 'browser.navigate': case 'browser.back': case 'browser.forward': case 'browser.reload': {
        invalidate(e); e.loading = true; changed();
        const geometryId = e.geometryId;
        try {
          if (msg.type === 'browser.navigate') await e.page.navigate(msg.url);
          else await e.page[msg.type.slice(8) as 'back' | 'forward' | 'reload']();
        } finally {
          if (owned(e) && e.loading && e.geometryId === geometryId) { e.loading = false; update(e, true); }
        } break;
      }
      case 'browser.resize': case 'browser.emulate': case 'browser.zoom': {
        invalidate(e); changed(); const geometryId = e.geometryId;
        await e.input.reset(); await authorize(e, geometryId);
        if (msg.type === 'browser.zoom') e.page.contents.setZoomFactor(msg.factor);
        else {
          e.size = { width: msg.width, height: msg.height };
          if (msg.type === 'browser.emulate') e.mobile = msg.mobile;
          e.page.resize(e.size);
          for (const c of viewportCommands({ ...e.size, mobile: e.mobile, dpr: 1 }, e.size, 1).commands) {
            await authorize(e, geometryId); await profile!.inspector.send(e.page.contents.id, c.method, c.params);
          }
        }
        if (current(e, geometryId)) update(e, true); break;
      }
    }
  };
  const pump = async () => {
    if (working || !profile || closed) return;
    working = true;
    try {
      while (jobs.length && !closed) {
        const job = jobs.shift()!;
        try { await deadline(execute(job.msg), COMMAND_MS); }
        catch (reason) {
          if (reason instanceof Error && reason.message === 'stale_page') error('stale_page');
          else { error('unavailable'); if (reason instanceof CommandTimeout) void dispose().catch(() => {}); }
        } finally { job.resolve(); }
      }
    } finally { working = false; }
  };
  const command = (msg: GuestBrowserCommand): Promise<void> => {
    if (closed) return Promise.resolve();
    const parsed = guestClientMessageSchema.safeParse(msg);
    if (!parsed.success || !parsed.data.type.startsWith('browser.')) { error('bad_request'); return Promise.resolve(); }
    if (msg.type === 'browser.ack') {
      const e = entries.get(msg.pageId);
      if (e && current(e, msg.geometryId) && e.unacked === msg.seq) {
        clearTimeout(e.ackTimer); e.ackTimer = undefined; e.unacked = null; void flush(e);
      }
      return Promise.resolve();
    }
    if (msg.type === 'browser.visibility') {
      visible = msg.visible;
      const e = active ? entries.get(active) : null;
      if (e) {
        if (visible) update(e, true);
        else { stop(e); void e.input.reset(); context?.invalidate(e.page.id); changed(); }
      }
      return Promise.resolve();
    }
    if (jobs.length >= MAX_COMMANDS) { error('rate_limited'); return Promise.resolve(); }
    return new Promise<void>(resolve => { jobs.push({ msg: parsed.data as GuestBrowserCommand, resolve }); void pump(); });
  };
  const abort = (): void => { void dispose().catch(() => {}); };
  const recheck = setInterval(() => { if (!working) void verify(); }, 1_000);
  recheck.unref();
  options.signal?.addEventListener('abort', abort, { once: true });
  if (options.signal?.aborted) abort();
  try {
    if (!await verify()) throw stale();
    const creation = createGuestProfile(options.browser, { signal: lifetime.signal, pageCreated: register, popup: url => { void command({ type: 'browser.open', url }); } });
    void creation.then(p => { if (closed) void p.dispose().catch(() => {}); }, () => {});
    profile = await deadline(creation, COMMAND_MS);
    if (!await verify()) throw stale();
    for (const p of profile.list()) { const page = profile.page(p.id); if (page) register(page); }
    context = createGuestContext({ profile, emit: msg => {
      if ('pageId' in msg) {
        const e = entries.get(msg.pageId);
        if (!e || !current(e, msg.geometryId)) return;
      }
      if (!closed) options.emit(msg);
    } });
    mirror = createPageMirror({ inspector: mirrorInspector });
    changed();
    const first = active ? entries.get(active) : null; if (first) await start(first);
    void pump();
    return { command, dispose };
  } catch (reason) { await dispose(); throw reason; }
}
