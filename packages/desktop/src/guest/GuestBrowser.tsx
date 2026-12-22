import { useCallback, useEffect, useRef, useState, useSyncExternalStore, type KeyboardEvent, type PointerEvent, type ReactNode } from 'react';
import { ArrowRight, Keyboard, Plus, Search, X } from 'lucide-react';
import { isPrivateIpv4 } from '@parley/protocol/remote';
import type { GuestBrowserCommand, GuestBrowserEvent, GuestErrorCode } from '@parley/protocol/remote';
import type { GuestBrowserSlotProps } from './GuestPage.js';
import type { GuestFramePayload } from './platform.js';
import { GuestContext } from './GuestContext.js';
import { BROWSER_PANEL_STRIP, BROWSER_TAB_LIST, BROWSER_VIEWPORT_BUTTON, BrowserAddressInput, BrowserChromeRow, BrowserFindBar, BrowserIconButton, BrowserMoreButton, BrowserPageTab, BrowserViewportLabel } from '../renderer/browser/BrowserChromeParts.js';
import { Popover, PopoverContent, PopoverTrigger } from '../renderer/ui/popover.js';
import './GuestBrowser.css';

type BrowserState = Extract<GuestBrowserEvent, { type: 'browser.state' }>;
type Input = Extract<GuestBrowserCommand, { type: 'browser.input' }>['action'];
type Move = Extract<GuestBrowserCommand, { type: 'browser.move' }>;
type PickMode = 'select' | 'annotate';
/** Рамка области рисуется у участника, пока кнопка нажата: на страницу уходит только готовый жест (`browser.mark`). */
type Box = { left: number; top: number; width: number; height: number };
export interface GuestBrowserContextSlotProps extends Pick<GuestBrowserSlotProps, 'adapter' | 'language' | 'onDraftAttachments'> {
  page: Pick<BrowserState['pages'][number], 'pageId' | 'geometryId' | 'url'> | null;
  layer: HTMLElement | null;
  anchorAt(anchor: { fx: number; fy: number }): { left: number; top: number };
  frame: GuestFramePayload | null;
  visible: boolean;
  selecting: boolean;
  onSelectingChange(selecting: boolean, mode?: PickMode): void;
}
export interface GuestBrowserProps extends GuestBrowserSlotProps {
  renderContext?: (props: GuestBrowserContextSlotProps) => ReactNode;
}
const empty: BrowserState = { type: 'browser.state', pages: [], activePageId: null };
const defaults = { zoom: '1', viewport: 'fit', width: 1280, height: 800 };
const mutations = new Set(['browser.open', 'browser.navigate', 'browser.close', 'browser.select', 'browser.back', 'browser.forward', 'browser.reload', 'browser.zoom', 'browser.resize', 'browser.emulate']);
const keys = new Set(['Backspace', 'Delete', 'Enter', 'Tab', 'ArrowLeft', 'ArrowRight', 'ArrowUp', 'ArrowDown', 'Home', 'End', 'PageUp', 'PageDown']);
const words = {
  en: {
    more: 'More browser actions', closeFind: 'Close search', address: 'Address', go: 'Go', back: 'Back', forward: 'Forward', reload: 'Reload', newTab: 'New tab', close: 'Close tab', tabs: 'Browser tabs', untitled: 'Untitled',
    find: 'Find on page', previous: 'Previous match', next: 'Next match', zoom: 'Zoom', viewport: 'Viewport', fit: 'Fit panel', desktop: 'Desktop', tablet: 'Tablet', mobile: 'Mobile', custom: 'Custom', width: 'Width', height: 'Height', resize: 'Resize',
    page: 'Remote page', keyboard: 'Page keyboard', focus: 'Control page', hint: 'Tab moves within the remote page. Escape or Shift+Tab returns to the controls. Paste text using your browser.',
    unavailable: 'Browser access is unavailable in this session. You can continue in chat.', waiting: 'Waiting for the remote page…', noPages: 'No open tabs. Enter an address to open a page.',
    failed: 'The page could not be displayed. Try Reload.', invalid: 'Enter an HTTP or HTTPS address without a username or password.',
    changed: 'The page changed. Wait for a fresh image and try again.', limited: 'Too many requests. Wait and try again.', denied: 'Browser access is unavailable. You can continue in chat.',
    refused: 'This is not available here. An address on the owner’s computer has to be opened by the owner or the agent first.',
  },
  ru: {
    more: 'Ещё действия браузера', closeFind: 'Закрыть поиск', address: 'Адрес', go: 'Перейти', back: 'Назад', forward: 'Вперёд', reload: 'Обновить', newTab: 'Новая вкладка', close: 'Закрыть вкладку', tabs: 'Вкладки браузера', untitled: 'Без названия',
    find: 'Найти на странице', previous: 'Предыдущее совпадение', next: 'Следующее совпадение', zoom: 'Масштаб', viewport: 'Размер экрана', fit: 'По панели', desktop: 'Компьютер', tablet: 'Планшет', mobile: 'Телефон', custom: 'Свой размер', width: 'Ширина', height: 'Высота', resize: 'Изменить размер',
    page: 'Удалённая страница', keyboard: 'Клавиатура страницы', focus: 'Управлять страницей', hint: 'Tab перемещает фокус на удалённой странице. Escape или Shift+Tab возвращает к управлению. Вставляйте текст средствами браузера.',
    unavailable: 'Браузер недоступен в этой сессии. Вы можете продолжить разговор в чате.', waiting: 'Ожидаем изображение страницы…', noPages: 'Нет открытых вкладок. Введите адрес, чтобы открыть страницу.',
    failed: 'Не удалось показать страницу. Нажмите «Обновить».', invalid: 'Введите адрес HTTP или HTTPS без имени пользователя и пароля.',
    changed: 'Страница изменилась. Дождитесь нового изображения и повторите действие.', limited: 'Слишком много запросов. Подождите и повторите действие.', denied: 'Доступ к браузеру недоступен. Вы можете продолжить разговор в чате.',
    refused: 'Здесь это недоступно. Адрес на компьютере владельца сначала должен открыть сам владелец или агент.',
  },
};
const same = (a: { pageId: string; geometryId: string } | null, b: { pageId: string; geometryId: string } | null) => !!a && !!b && a.pageId === b.pageId && a.geometryId === b.geometryId;
const dimension = (n: number) => Math.max(1, Math.min(4096, Math.round(n)));
const basicMoveInterval = 100;
// An unmerged trackpad stream closes the connection. 30 per second: each step may bring a new frame of the page.
const wheelInterval = 33;
/** Только замер (G53a): стенд с `PARLEY_GUEST_PERF=1` ставит этот приёмник до загрузки страницы. */
const perf = (stage: 'arrive' | 'decoded' | 'drawn' | 'shown', frame: GuestFramePayload['frame']) =>
  (globalThis as { parleyGuestPerf?: (entry: Record<string, unknown>) => void }).parleyGuestPerf?.({ at: `guest.${stage}`, pageId: frame.pageId, seq: frame.seq, t: performance.timeOrigin + performance.now() });

/** Guest input uses the displayed CSS geometry; Desktop's Mac window shortcuts stay in MirrorPage. */
export function GuestBrowser(props: GuestBrowserProps): JSX.Element {
  const { adapter, language, visible } = props;
  const copy = words[language];
  const connection = useSyncExternalStore(adapter.subscribeState, adapter.getState);
  const available = connection.status === 'connected' && connection.browser;
  const shown = available && visible;
  const [browser, setBrowser] = useState(empty);
  const page = browser.pages.find(p => p.pageId === browser.activePageId) ?? null;
  const [address, setAddress] = useState('');
  const [find, setFind] = useState('');
  const [findOpen, setFindOpen] = useState(false);
  const [moreOpen, setMoreOpen] = useState(false);
  const findButton = useRef<HTMLButtonElement>(null);
  const activeTab = useRef<HTMLDivElement>(null);
  const [preferences, setPreferences] = useState<Record<string, typeof defaults>>({});
  const { zoom, viewport, width, height } = preferences[page?.pageId ?? ''] ?? defaults;
  const updateSettings = (patch: Partial<typeof defaults>) => {
    if (page) setPreferences(previous => ({ ...previous, [page.pageId]: { ...(previous[page.pageId] ?? defaults), ...patch } }));
  };
  const [error, setError] = useState<GuestErrorCode | 'decode' | 'url' | null>(null);
  const [displayed, setDisplayed] = useState<GuestFramePayload | null>(null);
  const [pickMode, setPickMode] = useState<PickMode | null>(null);
  const selecting = pickMode !== null;
  const [drag, setDrag] = useState<Box | null>(null);
  const gesture = useRef<{ pointerId: number; x: number; y: number; clientX: number; clientY: number } | null>(null);
  const hovering = useRef(false);
  const markSeq = useRef(0);
  const movement = useRef<{ seq: number; flight: Move | null; pending: Omit<Move, 'seq'> | null }>({ seq: 0, flight: null, pending: null });
  const basicMove = useRef<{ position: { x: number; y: number } | null; sentAt: number; timer: ReturnType<typeof setTimeout> | null }>({ position: null, sentAt: 0, timer: null });
  const wheel = useRef<{ pending: { pageId: string; geometryId: string; x: number; y: number; dx: number; dy: number } | null; sentAt: number; timer: ReturnType<typeof setTimeout> | null }>({ pending: null, sentAt: 0, timer: null });
  const cancelWheel = () => {
    if (wheel.current.timer !== null) clearTimeout(wheel.current.timer);
    wheel.current.timer = null; wheel.current.pending = null;
  };
  const cancelBasicMove = () => {
    if (basicMove.current.timer !== null) clearTimeout(basicMove.current.timer);
    basicMove.current.timer = null; basicMove.current.position = null;
  };
  const invalidateMovement = () => {
    movement.current.pending = null; cancelBasicMove(); gesture.current = null; setDrag(null);
  };
  const [geometryChanging, setGeometryChanging] = useState(false);
  const pendingGeometry = useRef<{ pageId: string; geometryId: string } | null>(null);
  const controlsReady = shown && !geometryChanging;
  const [size, setSize] = useState({ width: 0, height: 0 });
  const canvas = useRef<HTMLCanvasElement>(null);
  const stage = useRef<HTMLDivElement | null>(null);
  const [layer, setLayer] = useState<HTMLDivElement | null>(null);
  const stageRef = useCallback((node: HTMLDivElement | null) => { stage.current = node; setLayer(node); }, []);
  const keyboard = useRef<HTMLTextAreaElement>(null);
  const focusButton = useRef<HTMLButtonElement>(null);
  const composing = useRef(false);
  const compositionEnd = useRef<string | null>(null);
  const touches = useRef(new Map<number, { id: number; x: number; y: number }>());
  const pointers = useRef(new Map<number, { pageId: string; geometryId: string }>());
  const heldKeys = useRef(new Set<string>());
  const announcedPage = useRef<BrowserState['pages'][number] | null>(null);
  const pendingFrame = useRef<GuestFramePayload | null>(null);
  const live = useRef({ shown, page, displayed, viewport, selecting });
  live.current = { shown, page, displayed, viewport, selecting };
  const send = (message: GuestBrowserCommand) => {
    if (mutations.has(message.type)) {
      if (pendingGeometry.current) return;
      invalidateMovement();
      pendingGeometry.current = live.current.page ?? { pageId: '', geometryId: '' }; setGeometryChanging(true);
    }
    try { adapter.send(message); } catch { invalidateMovement(); movement.current.flight = null; pendingGeometry.current = null; setGeometryChanging(false); setError('unavailable'); }
  };
  const ready = () => live.current.shown && !pendingGeometry.current && same(live.current.page, live.current.displayed?.frame ?? null);
  const flushMovement = () => {
    const queue = movement.current;
    if (queue.flight || !queue.pending || !ready()) return;
    const command = { ...queue.pending, seq: ++queue.seq }; queue.pending = null;
    queue.flight = command; send(command);
  };
  const input = (action: Input) => {
    const current = live.current.page;
    // В режимах Select и Annotate участника прокрутка идёт на страницу, клики и клавиши — нет.
    if (current && ready() && (!live.current.selecting || action.kind === 'reset' || action.kind === 'wheel')) {
      // The page must scroll before the click or key that followed the scrolling.
      if (action.kind !== 'wheel' && action.kind !== 'reset') { while (wheel.current.pending) sendWheel(); cancelWheel(); }
      invalidateMovement(); send({ type: 'browser.input', pageId: current.pageId, geometryId: current.geometryId, action });
    }
  };
  const flushBasicMove = () => {
    const position = basicMove.current.position;
    cancelBasicMove();
    if (position) {
      basicMove.current.sentAt = Date.now();
      input({ kind: 'pointer', phase: 'move', ...position, button: 0 });
    }
  };
  const moveBasic = (position: { x: number; y: number }) => {
    basicMove.current.position = position;
    if (basicMove.current.timer !== null) return;
    const delay = Math.max(0, basicMoveInterval - (Date.now() - basicMove.current.sentAt));
    if (delay === 0) flushBasicMove();
    else basicMove.current.timer = setTimeout(flushBasicMove, delay);
  };
  const flushWheel = () => {
    const queue = wheel.current, pending = queue.pending;
    if (queue.timer !== null || !pending) return;
    const delay = wheelInterval - (Date.now() - queue.sentAt);
    if (delay > 0) { queue.timer = setTimeout(() => { queue.timer = null; flushWheel(); }, delay); return; }
    sendWheel(); flushWheel();
  };
  const sendWheel = () => {
    const queue = wheel.current, pending = queue.pending;
    if (!pending) return;
    if (!same(live.current.page, pending)) { queue.pending = null; return; }
    const clamp = (value: number) => Math.max(-4096, Math.min(4096, value));
    const deltaX = clamp(pending.dx), deltaY = clamp(pending.dy);
    queue.sentAt = Date.now();
    queue.pending = pending.dx === deltaX && pending.dy === deltaY ? null : { ...pending, dx: pending.dx - deltaX, dy: pending.dy - deltaY };
    input({ kind: 'wheel', x: pending.x, y: pending.y, deltaX, deltaY });
  };
  const reset = () => {
    cancelWheel();
    invalidateMovement();
    input({ kind: 'reset' }); touches.current.clear(); pointers.current.clear(); heldKeys.current.clear();
    composing.current = false; compositionEnd.current = null;
    if (keyboard.current) keyboard.current.value = '';
  };
  const onSelectingChange = useCallback((value: boolean, mode: PickMode = 'select') => { reset(); setPickMode(value && ready() ? mode : null); }, [adapter]);
  const command = (type: 'browser.back' | 'browser.forward' | 'browser.reload' | 'browser.close') => {
    if (page && shown) {
      reset(); setError(null); send({ type, pageId: page.pageId, geometryId: page.geometryId });
      if (error === 'decode') send({ type: 'browser.visibility', visible: true });
    }
  };
  useEffect(() => adapter.subscribe(message => {
    if (message.type === 'browser.state') {
      announcedPage.current = message.pages.find(p => p.pageId === message.activePageId) ?? null;
      if (!same(live.current.page, announcedPage.current)) invalidateMovement();
      if (!announcedPage.current) { pendingGeometry.current = null; setGeometryChanging(false); }
      setBrowser(message);
    }
    if (message.type === 'browser.error') { invalidateMovement(); movement.current.flight = null; pendingGeometry.current = null; setGeometryChanging(false); setError(message.code); if (message.code === 'stale_page') setPickMode(null); }
    // Only the answer to a hello confirms the browser again: an ordinary state may follow a refused command at once.
    if (message.type === 'guest.capabilities' && message.features.includes('browser')) setError(current => current === 'unavailable' ? null : current);
    if (message.type === 'browser.moved') {
      const queue = movement.current, flight = queue.flight;
      if (!flight || flight.seq !== message.seq || !same(flight, message)) return;
      queue.flight = null;
      flushMovement();
    }
  }), [adapter]);
  useEffect(() => {
    invalidateMovement(); movement.current.flight = null;
    if (!available) { announcedPage.current = null; pendingFrame.current = null; setBrowser(empty); setDisplayed(null); setPreferences({}); }
  }, [available, connection.connectionId]);
  useEffect(() => {
    invalidateMovement(); movement.current.flight = null;
  }, [connection.extendedInput]);
  useEffect(() => { activeTab.current?.scrollIntoView?.({ block: 'nearest', inline: 'nearest' }); }, [page?.pageId, browser.pages.length]);
  useEffect(() => { setAddress(page?.url === 'about:blank' ? '' : page?.url ?? ''); }, [page?.pageId, page?.url]);
  useEffect(() => { setFind(''); }, [page?.pageId]);

  // The listener precedes visibility=true: main may immediately produce its first frame.
  useEffect(() => {
    let active = true;
    let latest = -1;
    let drawn = -1;
    // Растёт при отказе декодирования: начатое раньше не рисуется.
    let ticket = 0;
    const scheduled = new Set<number>();
    const timers = new Set<ReturnType<typeof setTimeout>>();
    const bitmaps = new Set<ImageBitmap>();
    const close = (bitmap: ImageBitmap) => { bitmaps.delete(bitmap); bitmap.close(); };
    const failed = () => {
      invalidateMovement();
      ticket++; pendingGeometry.current = null; setGeometryChanging(false);
      live.current.displayed = null; setDisplayed(null); setError('decode'); send({ type: 'browser.visibility', visible: false });
    };
    setDisplayed(null); live.current.displayed = null;
    const nextPaint = (fn: () => void) => {
      const id = requestAnimationFrame(() => { scheduled.delete(id); if (active) fn(); }); scheduled.add(id);
    };
    // A task queued from an animation frame runs right after it is painted; a second animation frame would add 16 ms
    // to every acknowledgement, and the frame window of the sender turns that into fewer frames per second.
    const afterPaint = (fn: () => void) => {
      const id = setTimeout(() => { timers.delete(id); if (active) fn(); }, 0); timers.add(id);
    };
    if (!shown) pendingFrame.current = null;
    const receive = (value: GuestFramePayload) => {
      const { frame, payload } = value;
      perf('arrive', frame);
      if (!active || !shown) return;
      // State and JPEG can arrive before React commits the new canvas geometry.
      if (!same(page, frame)) { if (same(announcedPage.current, frame)) pendingFrame.current = value; return; }
      if (!same(announcedPage.current, frame) || frame.seq <= latest) return;
      latest = frame.seq; const current = ticket;
      // Следующий кадр окна не отменяет этот: рисуется всё, что новее уже нарисованного, иначе поток не успевал бы показаться.
      const outdated = () => current !== ticket || frame.seq < drawn;
      const blob = new Blob([payload as BlobPart], { type: 'image/jpeg' });
      if (typeof createImageBitmap !== 'function') { failed(); return; }
      void createImageBitmap(blob).then(bitmap => {
        if (!active || outdated() || !live.current.shown || !same(live.current.page, frame) || !same(announcedPage.current, frame)) { bitmap.close(); return; }
        perf('decoded', frame);
        bitmaps.add(bitmap);
        nextPaint(() => {
          const target = canvas.current; const context = target?.getContext('2d');
          if (outdated() || !same(live.current.page, frame) || !same(announcedPage.current, frame)) { close(bitmap); return; }
          if (!target || !context) { close(bitmap); failed(); return; }
          target.width = bitmap.width; target.height = bitmap.height;
          try { context.drawImage(bitmap, 0, 0); } catch { close(bitmap); failed(); return; }
          close(bitmap); setError(null); drawn = frame.seq;
          perf('drawn', frame);
          if (pendingGeometry.current && !same(pendingGeometry.current, frame)) { pendingGeometry.current = null; setGeometryChanging(false); }
          live.current.displayed = value; setDisplayed(value);
          afterPaint(() => {
            if (current === ticket && live.current.shown && same(live.current.page, frame) && same(announcedPage.current, frame)) {
              // Ack подтверждает и все более ранние кадры: окно Desktop не держит пропущенные.
              perf('shown', frame);
              send({ type: 'browser.ack', pageId: frame.pageId, geometryId: frame.geometryId, seq: frame.seq });
            }
          });
        });
      }).catch(() => {
        if (active && !outdated()) failed();
      });
    };
    const unsubscribe = adapter.subscribeFrame(receive);
    const pending = pendingFrame.current; pendingFrame.current = null;
    if (pending && same(page, pending.frame)) receive(pending);
    return () => { active = false; ticket++; scheduled.forEach(cancelAnimationFrame); timers.forEach(clearTimeout); bitmaps.forEach(bitmap => bitmap.close()); bitmaps.clear(); unsubscribe(); };
  }, [adapter, shown, page?.pageId, page?.geometryId, connection.connectionId]);
  useEffect(() => {
    if (!shown) { pendingGeometry.current = null; setGeometryChanging(false); }
    if (available) send({ type: 'browser.visibility', visible: shown });
    return () => {
      cancelBasicMove(); cancelWheel();
      if (available) {
        if (page) send({ type: 'browser.input', pageId: page.pageId, geometryId: page.geometryId, action: { kind: 'reset' } });
        send({ type: 'browser.visibility', visible: false });
      }
      touches.current.clear(); pointers.current.clear(); heldKeys.current.clear();
    };
  }, [adapter, available, shown, connection.connectionId]);
  useEffect(() => {
    cancelWheel(); invalidateMovement(); setPickMode(null);
    // An invalidated surface may never acknowledge its old movement. Sequences stay monotonic.
    movement.current.flight = null;
    touches.current.clear(); pointers.current.clear(); heldKeys.current.clear(); composing.current = false; compositionEnd.current = null;
    if (keyboard.current) keyboard.current.value = '';
  }, [shown, page?.pageId, page?.geometryId]);
  // Режим сняли, а страница та же: подсветка под курсором уходит. Новую геометрию main чистит сам.
  useEffect(() => {
    if (!pickMode) return;
    const started = live.current.page;
    return () => { gesture.current = null; setDrag(null); if (same(live.current.page, started)) unhover(); };
  }, [pickMode]);
  useEffect(() => {
    const blur = () => reset(); window.addEventListener('blur', blur);
    return () => window.removeEventListener('blur', blur);
  });
  const lastResize = useRef('');
  useEffect(() => {
    const target = stage.current;
    if (!shown || !target || typeof ResizeObserver === 'undefined') return;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const observer = new ResizeObserver(entries => {
      const rect = entries.at(-1)?.contentRect;
      if (!rect || rect.width < 1 || rect.height < 1) return;
      const next = { width: dimension(rect.width), height: dimension(rect.height) }; setSize(next);
      // Opening the dock scales the canvas without invalidating page geometry or captured material.
      const dock = target.parentElement?.querySelector('[data-guest-browser-dock]');
      const viewportSize = { width: next.width, height: dimension(rect.height + (dock?.getBoundingClientRect().height ?? 0)) };
      clearTimeout(timer);
      timer = setTimeout(() => {
        const current = live.current.page;
        const key = `${current?.pageId}:${viewportSize.width}:${viewportSize.height}`;
        // visibility=true replaces geometryId; Fit waits for the first painted frame of the new surface.
        if (current && ready() && live.current.viewport === 'fit' && lastResize.current !== key) {
          lastResize.current = key; send({ type: 'browser.resize', pageId: current.pageId, geometryId: current.geometryId, ...viewportSize });
        }
      }, 100);
    });
    observer.observe(target);
    return () => { observer.disconnect(); clearTimeout(timer); };
  }, [adapter, shown, page?.pageId, viewport, geometryChanging, displayed?.frame.geometryId]);

  const point = (event: { clientX: number; clientY: number }) => {
    const rect = canvas.current?.getBoundingClientRect(); const frame = live.current.displayed?.frame;
    if (!ready() || !rect || !frame || rect.width <= 0 || rect.height <= 0) return null;
    return { x: Math.max(0, Math.min(frame.width - .001, (event.clientX - rect.left) / rect.width * frame.width)), y: Math.max(0, Math.min(frame.height - .001, (event.clientY - rect.top) / rect.height * frame.height)) };
  };
  useEffect(() => {
    const target = canvas.current;
    if (!target) return;
    const onWheel = (event: WheelEvent) => {
      const position = point(event); if (!position || event.ctrlKey || event.metaKey || event.altKey) return;
      event.preventDefault();
      const unit = event.deltaMode === 1 ? 16 : event.deltaMode === 2 ? live.current.displayed!.frame.height : 1;
      const current = live.current.page;
      if (!current || gesture.current) return;
      movement.current.pending = null; cancelBasicMove();
      const previous = same(wheel.current.pending, current) ? wheel.current.pending : null;
      wheel.current.pending = { pageId: current.pageId, geometryId: current.geometryId, ...position, dx: (previous?.dx ?? 0) + event.deltaX * unit, dy: (previous?.dy ?? 0) + event.deltaY * unit };
      flushWheel();
    };
    target.addEventListener('wheel', onWheel, { passive: false });
    return () => target.removeEventListener('wheel', onWheel);
  }, [adapter, available]);
  useEffect(() => {
    const target = keyboard.current; if (!target) return;
    const beforeInput = (event: InputEvent) => {
      if (event.isComposing || composing.current || !ready()) return;
      const key = event.inputType === 'deleteContentBackward' ? 'Backspace' : event.inputType === 'deleteContentForward' ? 'Delete'
        : ['insertLineBreak', 'insertParagraph'].includes(event.inputType) ? 'Enter' : null;
      if (key) { event.preventDefault(); input({ kind: 'key', phase: 'down', key }); input({ kind: 'key', phase: 'up', key }); }
    };
    target.addEventListener('beforeinput', beforeInput);
    return () => target.removeEventListener('beforeinput', beforeInput);
  }, [adapter, available]);
  const unhover = () => {
    const current = live.current.page;
    movement.current.pending = null;
    if (!hovering.current || !current || !ready()) return;
    hovering.current = false;
    send({ type: 'browser.unhover', pageId: current.pageId, geometryId: current.geometryId });
  };
  /** Жест режима: на страницу он не идёт, main ставит метку или выбирает элемент по точкам кадра. */
  const mark = (event: PointerEvent<HTMLCanvasElement>, phase: 'down' | 'move' | 'up' | 'cancel', position: { x: number; y: number }, mode: PickMode) => {
    const current = live.current.page!;
    const held = gesture.current;
    if (phase === 'down') {
      if (held || event.isPrimary === false || event.button > 0) return;
      unhover();
      gesture.current = { pointerId: event.pointerId, ...position, clientX: event.clientX, clientY: event.clientY };
      event.currentTarget.setPointerCapture?.(event.pointerId);
      return;
    }
    if (held?.pointerId === event.pointerId) {
      if (phase === 'move') {
        const rect = event.currentTarget.getBoundingClientRect();
        if (mode === 'annotate') setDrag({ left: Math.min(held.clientX, event.clientX) - rect.left, top: Math.min(held.clientY, event.clientY) - rect.top, width: Math.abs(event.clientX - held.clientX), height: Math.abs(event.clientY - held.clientY) });
        return;
      }
      gesture.current = null; setDrag(null);
      if (phase === 'up') send({ type: 'browser.mark', pageId: current.pageId, geometryId: current.geometryId, seq: ++markSeq.current, mode, x: held.x, y: held.y, toX: position.x, toY: position.y });
      return;
    }
    if (phase === 'move' && event.pointerType !== 'touch' && connection.extendedInput !== false) {
      hovering.current = true;
      movement.current.pending = { type: 'browser.move', pageId: current.pageId, geometryId: current.geometryId, ...position, inspect: mode };
      flushMovement();
    }
  };
  const pointer = (event: PointerEvent<HTMLCanvasElement>, phase: 'down' | 'move' | 'up' | 'cancel') => {
    const position = point(event); if (!position) return;
    event.preventDefault();
    if (pickMode) { mark(event, phase, position, pickMode); return; }
    if (phase === 'move' && event.pointerType !== 'touch') {
      if (event.buttons > 0 && !same(pointers.current.get(event.pointerId) ?? null, live.current.page)) return;
      if (connection.extendedInput === false) { moveBasic(position); return; }
      const current = live.current.page!;
      movement.current.pending = { type: 'browser.move', pageId: current.pageId, geometryId: current.geometryId, ...position, inspect: false };
      flushMovement(); return;
    }
    if (phase !== 'down' && (phase !== 'move' || event.buttons > 0) && !same(pointers.current.get(event.pointerId) ?? null, live.current.page)) return;
    if (phase === 'down' && live.current.page) pointers.current.set(event.pointerId, live.current.page);
    if (phase === 'up' || phase === 'cancel') pointers.current.delete(event.pointerId);
    if (phase === 'down') { keyboard.current?.focus({ preventScroll: true }); event.currentTarget.setPointerCapture?.(event.pointerId); }
    if (event.pointerType === 'touch') {
      if (phase === 'cancel') { touches.current.clear(); pointers.current.clear(); input({ kind: 'touch', phase: 'cancel', points: [] }); return; }
      if (phase === 'down') {
        const used = new Set([...touches.current.values()].map(p => p.id));
        const id = Array.from({ length: 10 }, (_, n) => n).find(n => !used.has(n));
        if (id === undefined) return; touches.current.set(event.pointerId, { id, ...position });
      } else if (phase === 'move') {
        const previous = touches.current.get(event.pointerId); if (!previous) return;
        touches.current.set(event.pointerId, { ...previous, ...position });
      } else touches.current.delete(event.pointerId);
      input({ kind: 'touch', phase: phase === 'down' ? 'start' : phase === 'up' ? 'end' : phase, points: [...touches.current.values()] });
    } else if (phase === 'cancel') reset();
    else if (event.button >= 0 && event.button <= 2 || phase === 'move') input({ kind: 'pointer', phase, ...position, button: phase === 'move' ? 0 : event.button });
  };
  const text = (value: string) => {
    // 4096 Unicode code points fit the protocol's 16 KiB UTF-8 text limit.
    let chunk = ''; let count = 0;
    for (const character of value) {
      if (count === 4096) { input({ kind: 'text', text: chunk }); chunk = ''; count = 0; }
      chunk += character; count++;
    }
    if (chunk) input({ kind: 'text', text: chunk });
  };
  const keyDown = (event: KeyboardEvent<HTMLTextAreaElement>) => {
    if (event.nativeEvent.isComposing || composing.current) return;
    if (event.key === 'Escape' || event.key === 'Tab' && event.shiftKey) { event.preventDefault(); reset(); setPickMode(null); focusButton.current?.focus(); return; }
    if (event.metaKey || event.ctrlKey || event.altKey) return;
    if (keys.has(event.key)) { event.preventDefault(); heldKeys.current.add(event.key); input({ kind: 'key', phase: 'down', key: event.key }); }
  };
  // Без явной схемы локальные адреса открываем по http, остальные — по https; политика решает на main.
  const defaultScheme = (raw: string): string => {
    const host = raw.split(/[/?#]/, 1)[0]!.replace(/:\d+$/, '').replace(/^\[|\]$/g, '').toLowerCase();
    return host === 'localhost' || host === '127.0.0.1' || host === '::1' || isPrivateIpv4(host) ? 'http:' : 'https:';
  };
  const navigate = (newTab = false) => {
    if (!shown) return;
    const raw = address.trim();
    let url: URL;
    try { url = new URL(raw.includes('://') ? raw : `${defaultScheme(raw)}//${raw}`); if (!['https:', 'http:'].includes(url.protocol) || url.username || url.password || url.href.length > 4096) throw new Error(); }
    catch { setError('url'); return; }
    setError(null); reset();
    if (!page || newTab) send({ type: 'browser.open', url: url.href });
    else send({ type: 'browser.navigate', pageId: page.pageId, geometryId: page.geometryId, url: url.href });
  };
  const changeViewport = (value: string) => {
    updateSettings({ viewport: value }); if (!page || !shown) return;
    if (value === 'custom') { setMoreOpen(true); return; }
    const dimensions = value === 'mobile' ? { width: 390, height: 844 } : value === 'tablet' ? { width: 768, height: 1024 } : value === 'desktop' ? { width: 1280, height: 800 } : { width: dimension(size.width || 800), height: dimension(size.height || 600) };
    updateSettings(dimensions);
    reset(); send({ type: 'browser.emulate', pageId: page.pageId, geometryId: page.geometryId, mobile: value === 'mobile', ...dimensions });
  };
  const findMatch = (forward: boolean) => { if (page && shown) send({ type: 'browser.find', pageId: page.pageId, geometryId: page.geometryId, text: find, forward }); };
  const closeFind = () => {
    setFindOpen(false);
    if (page && controlsReady) send({ type: 'browser.find', pageId: page.pageId, geometryId: page.geometryId, text: '', forward: true });
    findButton.current?.focus();
  };
  const selectTab = (tab: BrowserState['pages'][number]) => {
    if (shown) { reset(); send({ type: 'browser.select', pageId: tab.pageId, geometryId: tab.geometryId }); }
  };
  const errorText = error === 'url' ? copy.invalid : error === 'decode' ? copy.failed : error === 'stale_page' ? copy.changed : error === 'rate_limited' ? copy.limited : error === 'bad_request' ? copy.refused : error ? copy.denied : null;
  const currentFrame = same(page, displayed?.frame ?? null) ? displayed?.frame : null;
  const scale = currentFrame && size.width && size.height ? Math.min(1, size.width / currentFrame.width, size.height / currentFrame.height) : 1;
  const anchorAt = (anchor: { fx: number; fy: number }) => {
    const view = canvas.current?.getBoundingClientRect(), box = stage.current?.getBoundingClientRect();
    return view && box ? { left: view.left - box.left + anchor.fx * view.width, top: view.top - box.top + anchor.fy * view.height } : { left: 0, top: 0 };
  };
  const contextProps: GuestBrowserContextSlotProps = { adapter, language, layer, anchorAt, page: page ? { pageId: page.pageId, geometryId: page.geometryId, url: page.url } : null, frame: controlsReady && currentFrame ? displayed : null, visible: controlsReady, selecting, onSelectingChange, onDraftAttachments: props.onDraftAttachments };
  const renderChrome = (tools?: ReactNode) => <BrowserChromeRow loading={false} live={controlsReady} canGoBack={!!page} canGoForward={!!page}
    labels={{ back: copy.back, forward: copy.forward, reload: copy.reload, stop: copy.reload }}
    onBack={() => command('browser.back')} onForward={() => command('browser.forward')} onReload={() => command('browser.reload')} onStop={() => command('browser.reload')}
    address={<form className="relative min-w-0 flex-1" onSubmit={event => { event.preventDefault(); navigate(); }}>
      <BrowserAddressInput inputMode="url" aria-label={copy.address} placeholder="https://example.com" autoCapitalize="none" autoCorrect="off" value={address} title={address} className="pr-6" onChange={event => setAddress(event.target.value)} />
      <button type="submit" aria-label={copy.go} title={copy.go} disabled={!controlsReady || !address.trim()} className="absolute right-0 top-0 flex size-6 items-center justify-center text-muted-foreground hover:text-foreground disabled:opacity-40"><ArrowRight className="size-3.5" aria-hidden="true" /></button>
    </form>}
    viewport={wide => <label className={`relative focus-within:ring-1 focus-within:ring-ring ${BROWSER_VIEWPORT_BUTTON}${!page || !controlsReady ? ' opacity-40' : ''}`} title={copy[viewport as 'fit' | 'desktop' | 'tablet' | 'mobile' | 'custom']}>
      <BrowserViewportLabel name={copy[viewport as 'fit' | 'desktop' | 'tablet' | 'mobile' | 'custom']} showName={wide} />
      <select className="absolute inset-0 w-full cursor-pointer opacity-0 disabled:cursor-default" aria-label={copy.viewport} disabled={!page || !controlsReady} value={viewport} onChange={event => changeViewport(event.target.value)}>
        {(['fit', 'desktop', 'tablet', 'mobile', 'custom'] as const).map(value => <option key={value} value={value}>{copy[value]}</option>)}
      </select>
    </label>}>
    {tools}
    <Popover open={moreOpen} onOpenChange={setMoreOpen}>
      <PopoverTrigger asChild><BrowserMoreButton label={copy.more} disabled={!controlsReady} /></PopoverTrigger>
      <PopoverContent align="end" aria-label={copy.more} className="w-auto p-1">
      <div className="guest-browser-settings">
        <label>{copy.zoom}<select aria-label={copy.zoom} disabled={!page || !controlsReady} value={zoom} onChange={event => { updateSettings({ zoom: event.target.value }); if (page) { reset(); send({ type: 'browser.zoom', pageId: page.pageId, geometryId: page.geometryId, factor: Number(event.target.value) }); } }}>
          {[.25, .5, .75, 1, 1.25, 1.5, 2, 3, 4, 5].map(n => <option key={n} value={n}>{n * 100}%</option>)}
        </select></label>
        {viewport === 'custom' && <form onSubmit={event => { event.preventDefault(); if (page) { reset(); send({ type: 'browser.resize', pageId: page.pageId, geometryId: page.geometryId, width: dimension(width), height: dimension(height) }); setMoreOpen(false); } }}>
          <label>{copy.width}<input aria-label={copy.width} type="number" min={1} max={4096} required value={width} onChange={event => updateSettings({ width: Number(event.target.value) })} /></label>
          <label>{copy.height}<input aria-label={copy.height} type="number" min={1} max={4096} required value={height} onChange={event => updateSettings({ height: Number(event.target.value) })} /></label>
          <button type="submit" disabled={!page || !controlsReady}>{copy.resize}</button>
        </form>}
      </div>
    </PopoverContent>
    </Popover>
  </BrowserChromeRow>;
  if (!available) return <p className="guest-browser-empty" role="status">{copy.unavailable}</p>;
  return <div className="guest-browser-view" onKeyDown={event => {
    if (!event.defaultPrevented && event.key === 'Escape' && live.current.selecting) { event.preventDefault(); onSelectingChange(false); }
  }}>
    <div className={BROWSER_PANEL_STRIP}>
      <div role="tablist" aria-label={copy.tabs} className={BROWSER_TAB_LIST}>
        {browser.pages.map((tab, index) => <BrowserPageTab active={tab.pageId === page?.pageId} ref={tab.pageId === page?.pageId ? activeTab : null} key={tab.pageId} title={tab.url}>
          <button className="min-w-0 flex-1 truncate px-2 text-left" type="button" role="tab" aria-selected={tab.pageId === page?.pageId} aria-controls="guest-browser-page" tabIndex={tab.pageId === page?.pageId ? 0 : -1} disabled={!controlsReady} onClick={() => selectTab(tab)} onKeyDown={event => {
            const next = event.key === 'ArrowRight' ? (index + 1) % browser.pages.length : event.key === 'ArrowLeft' ? (index + browser.pages.length - 1) % browser.pages.length : event.key === 'Home' ? 0 : event.key === 'End' ? browser.pages.length - 1 : -1;
            if (next < 0) return; event.preventDefault();
            selectTab(browser.pages[next]!); event.currentTarget.closest('[role="tablist"]')?.querySelectorAll<HTMLButtonElement>('[role="tab"]')[next]?.focus();
          }}>{tab.title || tab.url || copy.untitled}</button>
          {tab.pageId === page?.pageId && <button className="mr-0.5 flex size-4 shrink-0 items-center justify-center rounded hover:bg-foreground/10" type="button" aria-label={`${copy.close}: ${tab.title || copy.untitled}`} title={`${copy.close}: ${tab.title || copy.untitled}`} disabled={!controlsReady} onClick={() => command('browser.close')}><X className="size-3" aria-hidden="true" /></button>}
        </BrowserPageTab>)}
      </div>
      <BrowserIconButton label={copy.newTab} disabled={!controlsReady} onClick={() => navigate(true)}><Plus className="size-3.5" aria-hidden="true" /></BrowserIconButton>
      <BrowserIconButton ref={findButton} label={copy.find} disabled={!page || !controlsReady} onClick={() => { if (findOpen) closeFind(); else setFindOpen(true); }}><Search className="size-3.5" aria-hidden="true" /></BrowserIconButton>
      <BrowserIconButton ref={focusButton} label={copy.focus} disabled={!controlsReady || !currentFrame} onClick={() => keyboard.current?.focus()}><Keyboard className="size-3.5" aria-hidden="true" /></BrowserIconButton>
    </div>
    {props.renderContext ? <>{renderChrome()}{props.renderContext(contextProps)}</> : <GuestContext {...contextProps} onPickModeChange={onSelectingChange} renderChrome={tools => renderChrome(tools)} />}
    {(errorText || page?.error) && <p className="guest-browser-error" role="alert">{errorText || page?.error}{error && !['url', 'decode', 'bad_request'].includes(error) && <small> ({error})</small>}</p>}
    <div className="guest-browser-stage" id="guest-browser-page" role="tabpanel" aria-label={page?.title || copy.page} ref={stageRef} data-selecting={selecting}>
      {findOpen && <BrowserFindBar query={find} onChange={setFind} onStep={findMatch} onClose={closeFind} disabled={!page || !controlsReady}
        labels={{ find: copy.find, placeholder: copy.find, previous: copy.previous, next: copy.next, close: copy.closeFind }} />}
      <div className="guest-browser-surface">
        <canvas ref={canvas} role="img" aria-label={copy.page} style={{ width: currentFrame ? currentFrame.width * scale : 0, height: currentFrame ? currentFrame.height * scale : 0 }} onPointerDown={event => pointer(event, 'down')} onPointerMove={event => pointer(event, 'move')} onPointerUp={event => pointer(event, 'up')} onPointerCancel={event => { pointer(event, 'cancel'); invalidateMovement(); }} onPointerLeave={() => { if (gesture.current) return; if (selecting) unhover(); else invalidateMovement(); }} onLostPointerCapture={event => { if (pointers.current.has(event.pointerId)) reset(); }} onContextMenu={event => event.preventDefault()} />
        {drag && selecting && <div className="guest-browser-drag" aria-hidden="true" style={drag} />}
      </div>
      {!currentFrame && <p role="status">{page ? copy.waiting : copy.noPages}</p>}
      <textarea ref={keyboard} className="guest-browser-keyboard" aria-label={copy.keyboard} aria-describedby="guest-browser-keyboard-help" disabled={!controlsReady || !currentFrame || selecting} autoCapitalize="none" autoCorrect="off" spellCheck={false}
        onKeyDown={keyDown} onKeyUp={event => { if (heldKeys.current.delete(event.key)) { event.preventDefault(); input({ kind: 'key', phase: 'up', key: event.key }); } }}
        onBlur={reset} onCompositionStart={() => { composing.current = true; compositionEnd.current = null; }} onCompositionEnd={event => { if (composing.current) text(event.data); composing.current = false; compositionEnd.current = event.data; event.currentTarget.value = ''; }}
        onInput={event => { const native = event.nativeEvent as InputEvent; if (composing.current || native.isComposing) return; const value = event.currentTarget.value; const committed = ['insertFromComposition', 'insertCompositionText'].includes(native.inputType) && value === compositionEnd.current; if (value && !committed) text(value); compositionEnd.current = null; event.currentTarget.value = ''; }}
        onPaste={event => { event.preventDefault(); text(event.clipboardData.getData('text/plain')); event.currentTarget.value = ''; }} />
    </div>
    <p id="guest-browser-keyboard-help" className="guest-browser-help">{copy.hint}</p>
  </div>;
}
