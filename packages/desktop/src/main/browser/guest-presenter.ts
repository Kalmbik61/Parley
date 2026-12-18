/**
 * Показ приглашённому участнику страниц панели его гостевой сессии (G47b): те же вкладки и те же гости, что у владельца
 * (`guest-panel.ts`), кадры — из общего зеркала, ввод и диагностика — общим инспектором main. Все отложенные действия
 * снова проверяют допуск и геометрию. Конец допуска останавливает поток и ввод, страницы остаются владельцу.
 */
import { randomUUID } from 'node:crypto';
import { nativeImage, type WebContents } from 'electron';
import type { GuestBrowserPolicy } from '@parley/protocol';
import { guestPerf, guestPerfNow } from '@parley/protocol/guest-perf';
import {
  GUEST_FRAME_MAX_BYTES, guestClientMessageSchema, guestServerMessageSchema,
  type GuestBrowserCommand, type GuestBrowserEvent, type GuestBrowserFrame,
} from '@parley/protocol/remote';
import type { PageCommand } from '../../shared/browser-types.js';
import { createGuestInput } from './agent-input.js';
import { createGuestContext } from './guest-context.js';
import { guestUrlAllowed } from './guest-network.js';
import type { GuestPanel, GuestPanelPage } from './guest-panel.js';
import type { Inspector } from './inspector.js';
import { MIRROR, type PageMirror } from './page-mirror.js';
import { FRAME_ACK_MS } from './page-presenter.js';

/** Страница глазами участника: id вкладки и её нынешний гость. */
export interface GuestPage {
  readonly id: string;
  readonly contents: WebContents;
}

export interface GuestContextTarget {
  page: GuestPage;
  geometryId: string;
  size: { width: number; height: number };
  verify(): Promise<boolean>;
  /** Отдать свежий кадр после перерисовки меток; ответ — номер кадра, на котором она уже есть. */
  refresh(): Promise<number>;
}
export interface GuestContextHandler {
  command(msg: Extract<GuestBrowserCommand, { type: 'browser.capture' | 'browser.body' | 'browser.move' | 'browser.unhover' | 'browser.mark' | 'browser.pins' }>, target: GuestContextTarget): void | Promise<void>;
  invalidate(pageId: string): void;
  dispose(): void | Promise<void>;
}

/** Общий инспектор main: участнику не нужны ни подключение, ни произвольные скрипты. */
export type GuestInspector = Pick<Inspector, 'send' | 'startCapture' | 'snapshot' | 'responseBody' | 'onBatch'>;

const VERIFY_MS = 2_000;
const COMMAND_MS = 10_000;
/** Переход человека может ждать загрузку дольше срока команды: дальше его ход виден в состоянии страницы. */
const NAVIGATE_MS = 8_000;
const MAX_COMMANDS = 64;
const MAX_PAGES = 32;
const BLOCKED = 'The guest destination is not allowed.';
const stale = () => new Error('stale_page');
class CommandTimeout extends Error {}

function deadline<T>(operation: Promise<T>, ms: number): Promise<T> {
  let timer: NodeJS.Timeout;
  return Promise.race([operation, new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => reject(new CommandTimeout('unavailable')), ms);
    timer.unref();
  })]).finally(() => clearTimeout(timer));
}

interface Attached extends GuestPage {
  /** Читается сразу: у уничтоженного гостя спрашивать уже нечего. */
  contentsId: number;
  input: ReturnType<typeof createGuestInput>;
  listeners: Array<() => void>;
}

interface Entry {
  id: string;
  info: GuestPanelPage;
  page: Attached | null;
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
  reviving: boolean;
  /** Идёт команда размера этого участника: новый размер он заберёт по её окончании. */
  sizing: boolean;
  /** Допуск кончается: отпустить нажатые клавиши и кнопки можно уже без проверки. */
  releasing: boolean;
  release: (() => void) | null;
}

export async function createGuestPresenter(options: {
  browser: GuestBrowserPolicy;
  signal?: AbortSignal;
  verify(pageId?: string): Promise<boolean>;
  emit(msg: GuestBrowserEvent): void;
  frame(frame: GuestBrowserFrame, payload: Uint8Array): void;
  panel: GuestPanel;
  mirror: PageMirror;
  inspector: GuestInspector;
  /** Цветовой профиль кадрам, пересжатым здесь или снятым не зеркалом; нет — как есть. */
  tag?(contentsId: number, jpeg: Buffer): Buffer;
}): Promise<{ command(msg: GuestBrowserCommand): Promise<void>; dispose(): Promise<void> }> {
  options.signal?.throwIfAborted();
  const { panel, mirror, inspector } = options;
  const tag = options.tag ?? ((_id: number, jpeg: Buffer) => jpeg);
  /** Получатель этого участника в общем потоке кадров. */
  const receiver = {};
  let context: GuestContextHandler | undefined;
  let unsubscribe: (() => void) | undefined;
  let closed = false;
  let visible = true;
  let active: string | null = null;
  let stateDirty = false;
  let stateSending = false;
  const entries = new Map<string, Entry>();
  /** Только замер: когда снимок дошёл до презентера. */
  const capturedAt = new WeakMap<Buffer, number>();
  const jobs: Array<{ msg: GuestBrowserCommand; resolve(): void }> = [];
  let working = false;
  let ready = false;

  const error = (code: 'stale_page' | 'unavailable' | 'bad_request' | 'rate_limited' | 'too_large') => {
    if (!closed) options.emit({ type: 'browser.error', code });
  };
  // Единственная проверка адреса участника: переходы, новые вкладки и popup.
  const allowed = (url: string): boolean => url === 'about:blank' || guestUrlAllowed(url, options.browser) || panel.allows(url);
  const owned = (e: Entry) => !closed && entries.get(e.id) === e;
  const current = (e: Entry, geometryId: string) => owned(e) && visible && active === e.id && e.geometryId === geometryId && !e.loading && e.page !== null && !e.page.contents.isDestroyed();

  const clearFrames = (e: Entry) => {
    clearTimeout(e.ackTimer); e.ackTimer = undefined;
    e.pending = null; e.unacked = null; e.stream = null; e.restart = false;
  };
  const stop = (e: Entry) => {
    const streaming = e.stream !== null;
    clearFrames(e);
    if (streaming && e.page) void mirror.stop(e.page.contentsId, receiver).catch(() => {});
  };
  const detach = (e: Entry) => {
    stop(e);
    for (const remove of e.page?.listeners ?? []) remove();
    e.page = null;
  };
  const unhold = (e: Entry) => { e.release?.(); e.release = null; };
  const hold = (e: Entry) => { e.release ??= panel.hold(e.id); };

  const dispose = (): Promise<void> => {
    if (closed) return Promise.resolve();
    closed = true;
    options.signal?.removeEventListener('abort', abort);
    for (const job of jobs.splice(0)) job.resolve();
    clearInterval(recheck);
    unsubscribe?.();
    for (const e of entries.values()) {
      e.releasing = true;
      void e.page?.input.reset();
      unhold(e);
      detach(e);
    }
    entries.clear();
    return Promise.resolve().then(() => context?.dispose());
  };
  const verify = async (e?: Entry): Promise<boolean> => {
    if (closed || (e && !owned(e))) return false;
    let granted = false;
    try { granted = await deadline(options.verify(e?.id), VERIFY_MS); } catch { /* Закрыто при недоступном Host. */ }
    if (!granted) { void dispose().catch(() => {}); return false; }
    return !closed && (!e || owned(e));
  };
  const authorize = async (e: Entry, geometryId?: string) => {
    if (!owned(e) || (geometryId !== undefined && !current(e, geometryId))) throw stale();
    if (!await verify(e)) throw stale();
    if (geometryId !== undefined && !current(e, geometryId)) throw stale();
  };

  const sendState = async () => {
    if (stateSending || !ready || closed) return;
    stateSending = true;
    try {
      while (stateDirty && !closed) {
        stateDirty = false;
        if (!await verify()) return;
        const pages = [...entries.values()].map(e => ({
          pageId: e.id, geometryId: e.geometryId, url: e.info.url || 'about:blank', title: [...e.info.title].slice(0, 256).join(''), error: e.info.error,
        }));
        const message = guestServerMessageSchema.safeParse({ type: 'browser.state', pages, activePageId: active });
        if (message.success) options.emit(message.data as GuestBrowserEvent);
        else error('too_large');
      }
    } finally { stateSending = false; }
  };
  const changed = () => { stateDirty = true; void sendState().catch(() => { error('unavailable'); }); };

  const flush = async (e: Entry) => {
    if (e.delivering || e.unacked !== null || !e.pending) return;
    const geometryId = e.geometryId;
    e.delivering = true;
    try {
      const flushAt = guestPerf && guestPerfNow();
      await authorize(e, geometryId);
      const authorizedAt = guestPerf && guestPerfNow();
      const pending = e.pending; e.pending = null;
      if (!pending || !e.page) return;
      // Кадр общего потока бывает крупнее (его смотрит и окно), а снимок — в DPR дисплея; участнику всегда CSS 1×.
      const image = nativeImage.createFromBuffer(pending);
      if (image.isEmpty()) return;
      const size = image.getSize();
      const jpeg = size.width === e.size.width && size.height === e.size.height ? pending
        : tag(e.page.contentsId, image.resize({ ...e.size, quality: 'good' }).toJPEG(MIRROR.quality));
      if (!jpeg.byteLength || jpeg.byteLength > GUEST_FRAME_MAX_BYTES || !current(e, geometryId)) return;
      const seq = ++e.seq;
      e.unacked = seq;
      e.ackTimer = setTimeout(() => {
        e.ackTimer = undefined;
        if (e.unacked !== seq) return;
        guestPerf?.({ at: 'presenter.ackTimeout', pageId: e.id, seq });
        e.unacked = null; void flush(e);
      }, FRAME_ACK_MS);
      e.ackTimer.unref();
      guestPerf?.({ at: 'presenter.frame', pageId: e.id, seq, capture: capturedAt.get(pending), flush: flushAt, authorized: authorizedAt, encoded: guestPerfNow(), bytes: jpeg.byteLength, sourceBytes: pending.byteLength, source: `${size.width}x${size.height}`, target: `${e.size.width}x${e.size.height}` });
      options.frame({ type: 'browser.frame', pageId: e.id, geometryId, seq, ...e.size, mime: 'image/jpeg', byteLength: jpeg.byteLength }, jpeg);
    } catch { /* Отзыв или новая геометрия отбрасывают кадр. */ }
    finally {
      e.delivering = false;
      if (e.pending && e.unacked === null && current(e, e.geometryId)) void flush(e);
    }
  };
  const frame = (e: Entry, token: object, bytes: Buffer) => {
    if (e.stream !== token || !current(e, e.geometryId) || !bytes.byteLength || bytes.byteLength > 8 * 1024 * 1024) return;
    if (guestPerf) { capturedAt.set(bytes, guestPerfNow()); guestPerf({ at: 'presenter.capture', pageId: e.id, t: guestPerfNow(), bytes: bytes.byteLength }); }
    e.pending = bytes;
    void flush(e);
  };
  const shoot = async (e: Entry, geometryId: string, token: object) => {
    const id = e.page!.contentsId;
    const shot = await inspector.send<{ data?: string }>(id, 'Page.captureScreenshot', { format: 'jpeg', quality: MIRROR.quality, captureBeyondViewport: false });
    if (typeof shot.data === 'string' && current(e, geometryId)) frame(e, token, tag(id, Buffer.from(shot.data, 'base64')));
  };
  /** Номер следующего кадра: неподвижная страница сама новый кадр не даст, поэтому он снимается здесь. */
  const refresh = async (e: Entry, geometryId: string): Promise<number> => {
    if (e.stream && current(e, geometryId)) await shoot(e, geometryId, e.stream).catch(() => {});
    return e.seq + 1;
  };
  const startOne = async (e: Entry) => {
    const geometryId = e.geometryId;
    try {
      await authorize(e, geometryId);
      const id = e.page!.contentsId;
      const token = {}; e.stream = token;
      await mirror.start(id, { ...e.size, dpr: 1 }, bytes => frame(e, token, bytes), receiver);
      // Пока поток запускался, участник ушёл со страницы: подписку снимаем сами.
      if (!current(e, geometryId) || e.stream !== token) {
        if (e.stream === null) void mirror.stop(id, receiver).catch(() => {});
        return;
      }
      await authorize(e, geometryId);
      await shoot(e, geometryId, token);
    } catch { /* Следующая навигация/visibility попробует снова. */ }
  };
  const start = (e: Entry): Promise<void> => {
    e.restart = true;
    if (e.starting) return e.starting;
    e.starting = (async () => {
      while (e.restart && !closed) { e.restart = false; await startOne(e); }
    })().finally(() => { e.starting = null; if (e.restart && !closed) void start(e); });
    return e.starting;
  };

  const invalidate = (e: Entry) => {
    e.geometryId = randomUUID(); stop(e); void e.page?.input.reset(); context?.invalidate(e.id);
  };
  const update = (e: Entry, restart: boolean) => {
    invalidate(e); changed();
    if (restart && visible && active === e.id && !e.loading && e.page) void start(e);
  };

  /** Гостя у страницы нет, а адрес есть: поднимаем ту, что участник смотрит. */
  const revive = (e: Entry) => {
    if (!visible || active !== e.id || e.page !== null || e.info.url === '' || e.reviving) return;
    e.reviving = true;
    void (async () => {
      try { if (await verify(e)) await panel.revive(e.id); }
      catch { /* Причину участник видит в состоянии страницы. */ }
      finally { e.reviving = false; }
    })();
  };

  const attach = (e: Entry, contents: WebContents | null): boolean => {
    if ((e.page?.contents ?? null) === contents) return false;
    detach(e);
    if (contents === null) { e.loading = false; return true; }
    const listeners: Array<() => void> = [];
    const contentsId = contents.id;
    e.page = {
      id: e.id, contents, contentsId, listeners,
      input: createGuestInput({
        contents, inspector: { send: (id, method, params) => inspector.send(id, method, params) },
        size: () => e.size, mobile: () => e.mobile, error,
        // Отпускание зажатого после конца допуска проверки не ждёт — в том числе начатое до него.
        verify: async () => { try { if (!e.releasing) await authorize(e); } catch (reason) { if (!e.releasing) throw reason; } },
      }),
    };
    // Гость, которому ещё не дали адрес, и ждущий ответа сервера кадров не имеют.
    const url = contents.getURL();
    e.loading = contents.isWaitingForResponse() || ((url === '' || url === 'about:blank') && e.info.url !== '');
    const source: NodeJS.EventEmitter = contents;
    const listen = <Args extends unknown[]>(name: string, fn: (...args: Args) => void) => {
      source.on(name, fn); listeners.push(() => source.removeListener(name, fn));
    };
    listen('did-start-navigation', (details: Electron.Event<Electron.WebContentsDidStartNavigationEventParams>) => { if (details.isMainFrame) { e.loading = true; update(e, false); } });
    listen('did-navigate', () => { update(e, false); });
    listen('did-navigate-in-page', (_event, _url, main) => { if (main) { e.loading = false; update(e, true); } });
    const loaded = () => {
      if (!e.loading) return;
      e.loading = false; changed();
      if (visible && active === e.id) void start(e);
    };
    listen('dom-ready', loaded);
    listen('did-stop-loading', loaded);
    listen('render-process-gone', () => { e.loading = true; update(e, false); });
    listen('destroyed', () => { invalidate(e); detach(e); changed(); });
    return true;
  };

  const activate = (id: string | null) => {
    if (id === active) return;
    const old = active === null ? undefined : entries.get(active);
    if (old) { invalidate(old); unhold(old); }
    active = id;
    const e = id === null ? undefined : entries.get(id);
    if (!e) return;
    if (visible) hold(e);
    update(e, true);
    revive(e);
  };

  /** Сверка с панелью: вкладки, их гости и размеры. Синхронна: её зовут прямо из изменений хранилища. */
  const sync = () => {
    if (closed) return;
    const list = panel.pages().slice(0, MAX_PAGES);
    const ids = new Set(list.map(info => info.pageId));
    for (const e of [...entries.values()]) {
      if (ids.has(e.id)) continue;
      invalidate(e); unhold(e); detach(e); entries.delete(e.id);
      if (active === e.id) active = null;
    }
    let opened: string | null = null;
    for (const info of list) {
      let e = entries.get(info.pageId);
      if (!e) {
        e = { id: info.pageId, info, page: null, geometryId: randomUUID(), size: info.size, mobile: info.mobile, loading: false, seq: 0, pending: null,
          unacked: null, ackTimer: undefined, delivering: false, stream: null, starting: null, restart: false, reviving: false, sizing: false, releasing: false, release: null };
        entries.set(info.pageId, e);
        // Новая вкладка, чья бы она ни была, становится вкладкой участника.
        if (ready) opened = info.pageId;
      }
      const addressed = e.info.url === '' && info.url !== '';
      e.info = info;
      const resized = !e.sizing && (e.size.width !== info.size.width || e.size.height !== info.size.height || e.mobile !== info.mobile);
      if (resized) { e.size = info.size; e.mobile = info.mobile; }
      const swapped = attach(e, panel.contents(info.pageId));
      if (swapped || resized) update(e, true);
      if (addressed) revive(e);
    }
    if (opened !== null) activate(opened);
    else if (active === null) activate(list.find(info => info.shown)?.pageId ?? list[0]?.pageId ?? null);
    changed();
  };

  const navigate = async (e: Entry, command: PageCommand) => {
    invalidate(e); changed();
    const geometryId = e.geometryId;
    let timer: NodeJS.Timeout | undefined;
    const result = await Promise.race([
      panel.command(e.id, command),
      new Promise<{ ok: true }>(resolve => { timer = setTimeout(() => resolve({ ok: true }), NAVIGATE_MS); timer.unref(); }),
    ]).finally(() => clearTimeout(timer));
    if (!result.ok) error('unavailable');
    // Переход не начался (истории нет, страница на месте): кадры возвращаются без нового документа.
    if (owned(e) && e.geometryId === geometryId && !e.loading && visible && active === e.id && e.page) void start(e);
  };

  const execute = async (msg: GuestBrowserCommand) => {
    if (closed) return;
    if (msg.type === 'browser.open') {
      if (entries.size >= MAX_PAGES) { error('rate_limited'); return; }
      if (!await verify()) return;
      if (!allowed(msg.url)) throw new Error(BLOCKED);
      const result = panel.open(msg.url);
      if (!result.ok) { error(result.limit ? 'rate_limited' : 'unavailable'); return; }
      sync();
      activate(result.pageId); changed(); return;
    }
    if (!('pageId' in msg)) return;
    const e = entries.get(msg.pageId);
    if (!e || e.geometryId !== msg.geometryId || (msg.type !== 'browser.select' && msg.type !== 'browser.close' && active !== e.id)) { error('stale_page'); return; }
    if (!await verify(e) || e.geometryId !== msg.geometryId) return;
    if (msg.type === 'browser.select') {
      if (active === e.id) { update(e, true); revive(e); } else { activate(e.id); changed(); }
      return;
    }
    if (msg.type === 'browser.close') { panel.close(e.id); sync(); return; }
    if (!visible || e.loading) throw stale();
    if (msg.type === 'browser.navigate') {
      if (!allowed(msg.url)) throw new Error(BLOCKED);
      await navigate(e, { kind: 'navigate', url: msg.url }); return;
    }
    if (msg.type === 'browser.back' || msg.type === 'browser.forward') {
      const history = e.page?.contents.navigationHistory;
      const target = history?.getEntryAtIndex(history.getActiveIndex() + (msg.type === 'browser.back' ? -1 : 1));
      if (target && !allowed(target.url)) throw new Error(BLOCKED);
      await navigate(e, { kind: msg.type === 'browser.back' ? 'back' : 'forward' }); return;
    }
    if (msg.type === 'browser.reload') {
      const url = e.page?.contents.getURL() || e.info.url;
      if (url && !allowed(url)) throw new Error(BLOCKED);
      await navigate(e, { kind: 'reload' }); return;
    }
    const page = e.page;
    if (!page) throw new Error('The guest page is not loaded.');
    await authorize(e, msg.geometryId);
    switch (msg.type) {
      case 'browser.input': await page.input.send(msg.action, () => authorize(e, msg.geometryId)); break;
      case 'browser.find': if (msg.text) page.contents.findInPage(msg.text, { forward: msg.forward }); else page.contents.stopFindInPage('clearSelection'); break;
      case 'browser.capture': case 'browser.body': case 'browser.move': case 'browser.unhover': case 'browser.mark': case 'browser.pins':
        if (msg.type === 'browser.mark' && (Math.max(msg.x, msg.toX) >= e.size.width || Math.max(msg.y, msg.toY) >= e.size.height)) { error('bad_request'); break; }
        if (msg.type === 'browser.move') {
          if (msg.x >= e.size.width || msg.y >= e.size.height) { error('bad_request'); break; }
          if (!msg.inspect) {
            await page.input.send({ kind: 'pointer', phase: 'move', x: msg.x, y: msg.y, button: 0 }, () => authorize(e, msg.geometryId));
            await authorize(e, msg.geometryId);
            options.emit({ type: 'browser.moved', pageId: msg.pageId, geometryId: msg.geometryId, seq: msg.seq, rect: null });
            break;
          }
        }
        if (!context) { error('unavailable'); break; }
        await context.command(msg, {
          page, geometryId: msg.geometryId, size: { ...e.size },
          verify: async () => current(e, msg.geometryId) && await verify(e) && current(e, msg.geometryId),
          refresh: () => refresh(e, msg.geometryId),
        }); break;
      case 'browser.resize': case 'browser.emulate': case 'browser.zoom': {
        invalidate(e); changed(); const geometryId = e.geometryId;
        await page.input.reset(); await authorize(e, geometryId);
        if (msg.type === 'browser.zoom') page.contents.setZoomFactor(msg.factor);
        else {
          const next = { width: msg.width, height: msg.height, mobile: msg.type === 'browser.emulate' ? msg.mobile : e.mobile };
          if (next.width !== e.size.width || next.height !== e.size.height || next.mobile !== e.mobile) {
            e.sizing = true;
            try { if (!(await panel.resize(e.id, next)).ok) error('unavailable'); }
            finally { e.sizing = false; }
            const info = panel.pages().find(item => item.pageId === e.id);
            if (info) { e.size = info.size; e.mobile = info.mobile; }
          }
        }
        if (owned(e) && !e.loading) update(e, true);
        break;
      }
    }
  };
  const pump = async () => {
    if (working || !ready || closed) return;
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
        guestPerf?.({ at: 'presenter.ack', pageId: e.id, seq: msg.seq, t: guestPerfNow() });
        clearTimeout(e.ackTimer); e.ackTimer = undefined; e.unacked = null; void flush(e);
      }
      return Promise.resolve();
    }
    if (msg.type === 'browser.visibility') {
      visible = msg.visible;
      const e = active ? entries.get(active) : null;
      if (e) {
        if (visible) { hold(e); update(e, true); revive(e); }
        else { stop(e); unhold(e); void e.page?.input.reset(); context?.invalidate(e.id); changed(); }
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
    context = createGuestContext({
      page: id => entries.get(id)?.page ?? null,
      inspector,
      emit: msg => {
        if ('pageId' in msg) {
          const e = entries.get(msg.pageId);
          if (!e || !current(e, msg.geometryId)) return;
        }
        if (!closed) options.emit(msg);
      },
    });
    unsubscribe = panel.subscribe({ changed: sync, popup: url => { void command({ type: 'browser.open', url }); } });
    sync();
    ready = true;
    // Начальный адрес приглашения: без вкладки этого сайта он открывается новой и становится активной. Вкладка сайта
    // уже есть — повторное подключение копий не плодит.
    const startUrl = options.browser.startUrl;
    if (startUrl !== undefined && allowed(startUrl)) {
      const site = new URL(startUrl).origin;
      if (!panel.pages().some(info => URL.canParse(info.url) && new URL(info.url).origin === site)) panel.open(startUrl);
    }
    changed();
    void pump();
    return { command, dispose };
  } catch (reason) { await dispose(); throw reason; }
}
