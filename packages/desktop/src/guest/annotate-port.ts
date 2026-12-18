/**
 * Страница для общих лотка меток и панели Console | Network (G50a, G50b): то, что у владельца делает `ParleyBridge`, у
 * участника — сообщения `browser.*`.
 * Жест по кадру шлёт `GuestBrowser` (`browser.mark`), ответ приходит сюда и достаётся ожидающему `annotateStart`.
 */
import type { GuestBrowserEvent } from '@parley/protocol/remote';
import type { ResponseBody } from '../shared/browser-devtools.js';
import type { AnnotationPick, AnnotationPosition } from '../shared/browser-types.js';
import type { AnnotateBridge } from '../renderer/browser/annotate/use-annotate-mode.js';
import type { DevtoolsBridge } from '../renderer/browser/devtools/RequestDetails.js';
import type { GuestAdapter, GuestFramePayload } from './platform.js';

const REPLY_MS = 10_000;
type Geometry = { pageId: string; geometryId: string };
const same = (a: Geometry, b: Geometry) => a.pageId === b.pageId && a.geometryId === b.geometryId;

export interface GuestAnnotatePort extends AnnotateBridge {
  browser: AnnotateBridge['browser'] & DevtoolsBridge['browser'];
  /** Подписка на ответы и кадры; отписка отпускает всё ожидающее. */
  connect(): () => void;
  /** Кадр последнего `annotateCapture`: метки перерисовки на нём уже стоят. */
  screenshot(): GuestFramePayload | null;
}

export function createGuestAnnotatePort(options: {
  adapter: GuestAdapter;
  page(): Geometry | null;
  /** Ответ на жест, которого никто не ждёт (открыт редактор): на странице остался временный номер. */
  stray(): void;
}): GuestAnnotatePort {
  const { adapter } = options;
  let seq = 0;
  let waiter: ((pick: AnnotationPick | null) => void) | null = null;
  const syncs = new Map<number, (positions: AnnotationPosition[] | null) => void>();
  const bodies = new Map<number, (body: ResponseBody | null) => void>();
  let synced: { geometry: Geometry; frameSeq: number; positions: AnnotationPosition[] } | null = null;
  let latest: GuestFramePayload | null = null;
  let captured: GuestFramePayload | null = null;
  const frameWaiters = new Set<(frame: GuestFramePayload | null) => void>();

  const answer = (pick: AnnotationPick | null) => {
    const resolve = waiter;
    waiter = null;
    resolve?.(pick);
  };
  const failSyncs = () => {
    for (const finish of [...syncs.values()]) finish(null);
    for (const finish of [...bodies.values()]) finish(null);
  };
  const receive = (message: GuestBrowserEvent) => {
    if (message.type === 'browser.error') failSyncs();
    const page = options.page();
    if (message.type === 'browser.bodied') bodies.get(message.seq)?.(message.body);
    if (message.type === 'browser.marked') {
      // Пустое место — режим ждёт дальше; выбор Select разбирает панель.
      if (!page || !same(page, message) || message.target === null || message.target.kind === 'select') return;
      if (waiter) answer(message.target as AnnotationPick);
      else options.stray();
    }
    if (message.type === 'browser.pinned') {
      const finish = syncs.get(message.seq);
      if (!finish) return;
      synced = { geometry: { pageId: message.pageId, geometryId: message.geometryId }, frameSeq: message.frameSeq, positions: message.positions };
      finish(message.positions);
    }
  };

  return {
    connect() {
      const offEvents = adapter.subscribe(message => {
        if (message.type.startsWith('browser.')) receive(message as GuestBrowserEvent);
      });
      const offFrames = adapter.subscribeFrame(value => {
        latest = value;
        for (const offer of [...frameWaiters]) offer(value);
      });
      return () => {
        offEvents();
        offFrames();
        answer(null);
        failSyncs();
        for (const offer of [...frameWaiters]) offer(null);
      };
    },
    screenshot: () => captured,
    browser: {
      annotateStart: () => new Promise(resolve => {
        answer(null);
        waiter = resolve;
      }),
      annotateCancel: async () => answer(null),
      annotateSync: (_id, pins) => new Promise((resolve, reject) => {
        const page = options.page();
        if (!page) { reject(new Error('the guest page is not ready')); return; }
        const current = ++seq;
        const finish = (positions: AnnotationPosition[] | null) => {
          clearTimeout(timer);
          syncs.delete(current);
          if (positions) resolve(positions);
          else reject(new Error('the guest page did not answer'));
        };
        const timer = setTimeout(() => finish(null), REPLY_MS);
        syncs.set(current, finish);
        try { adapter.send({ type: 'browser.pins', pageId: page.pageId, geometryId: page.geometryId, seq: current, pins }); }
        catch { finish(null); }
      }),
      annotateCapture: async () => {
        captured = null;
        const mark = synced;
        // Меток на странице нет (новый документ): снимок без них солгал бы — файл уйдёт без снимка.
        if (!mark || !mark.positions.some(position => position.rect !== null)) return { path: null };
        const fits = (value: GuestFramePayload) => same(value.frame, mark.geometry) && value.frame.seq >= mark.frameSeq;
        captured = latest && fits(latest) ? latest : await new Promise<GuestFramePayload | null>(resolve => {
          const offer = (value: GuestFramePayload | null) => {
            if (value && !fits(value)) return;
            clearTimeout(timer);
            frameWaiters.delete(offer);
            resolve(value);
          };
          const timer = setTimeout(() => offer(null), REPLY_MS);
          frameWaiters.add(offer);
        });
        return { path: captured ? 'browser-screenshot.png' : null };
      },
      responseBody: (_id, entryId) => new Promise(resolve => {
        const page = options.page();
        if (!page) { resolve(null); return; }
        const current = ++seq;
        const finish = (body: ResponseBody | null) => {
          clearTimeout(timer);
          bodies.delete(current);
          resolve(body);
        };
        const timer = setTimeout(() => finish(null), REPLY_MS);
        bodies.set(current, finish);
        try { adapter.send({ type: 'browser.body', pageId: page.pageId, geometryId: page.geometryId, seq: current, entryId }); }
        catch { finish(null); }
      }),
    },
  };
}
