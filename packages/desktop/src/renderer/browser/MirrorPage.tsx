/**
 * Зеркало страницы сервиса: страница живёт в main, окно рисует её кадры на `<canvas>` и пересылает ввод человека.
 * Компонент ничего не знает о раскладке, панели и хранилищах: только страница, мост и своя рамка. Какие события
 * окна становятся командами странице — в `mirror-input.ts`; здесь они только слушаются и отправляются пачками.
 */
import {
  forwardRef,
  useEffect,
  useImperativeHandle,
  useRef,
  type ClipboardEvent,
  type FormEvent,
  type KeyboardEvent,
  type MouseEvent as ReactMouseEvent,
} from 'react';
import type { ParleyBridge } from '../../shared/bridge.js';
import type { PageCommand, PageInputEvent } from '../../shared/browser-types.js';
import type { ActionId } from '../../shared/keybindings.js';
import { keyDownDecision, keyUpInput, mouseInput, textInputs, wheelInput, type KeyInput } from './mirror-input.js';

/** Что поверхности браузера нужно от страницы: у вкладки это сам `<webview>`, у страницы сервиса — зеркало. */
export interface PageView {
  loadURL(url: string): Promise<void>;
  reload(): void;
  stop(): void;
  goBack(): void;
  goForward(): void;
  focus(): void;
  getBoundingClientRect(): DOMRect;
}

export interface MirrorPageProps {
  bridge: ParleyBridge;
  workKey: string;
  pageId: string;
  /** Страница показана человеку: скрытая кадров не просит. */
  visible: boolean;
  /** Рамка страницы в поле при заданном размере; `null` — во всё поле. */
  stage: { left: number; top: number; width: number; height: number } | null;
  /** Действие окна, которое живёт только у страницы (⌘F, масштаб, Select, Annotate, DevTools, Console). */
  onAction(id: ActionId, repeat: boolean): void;
  /** Человек нажал на зеркало. */
  onFocus(): void;
}

/** Тишина после последнего изменения размера, прежде чем сообщить его main (человек тянет границу панели). */
const RESIZE_QUIET_MS = 100;
/** Больше событий в одной пачке main не принимает. */
const MAX_BATCH = 64;

const warn = (what: string) => (error: unknown) => {
  console.warn(`[MirrorPage] ${what}`, error);
};

/** Поля нажатия, нужные `keyDownDecision`; у React-события `isComposing` лежит на исходном. */
function keyInputOf(event: KeyboardEvent<HTMLTextAreaElement>): KeyInput {
  const native = event.nativeEvent;
  return {
    key: native.key,
    code: native.code,
    keyCode: native.keyCode,
    altKey: native.altKey,
    ctrlKey: native.ctrlKey,
    metaKey: native.metaKey,
    shiftKey: native.shiftKey,
    isComposing: native.isComposing,
  };
}

export const MirrorPage = forwardRef<PageView, MirrorPageProps>(function MirrorPage(props, ref) {
  const { bridge, workKey, pageId, visible, stage } = props;
  const rootRef = useRef<HTMLDivElement>(null);
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const keysRef = useRef<HTMLTextAreaElement>(null);

  // Свежие значения для обработчиков, живущих дольше одного рендера (слушатели окна, кадр анимации).
  const live = useRef(props);
  live.current = props;
  const mountedRef = useRef(false);

  // --- Отправка ввода -------------------------------------------------------------------------------------------
  const queueRef = useRef<PageInputEvent[]>([]);
  const pendingMoveRef = useRef<PageInputEvent | null>(null);
  const frameRef = useRef<number | null>(null);

  const dropQueue = (): void => {
    queueRef.current = [];
    pendingMoveRef.current = null;
    if (frameRef.current !== null) {
      cancelAnimationFrame(frameRef.current);
      frameRef.current = null;
    }
  };

  const flush = (): void => {
    if (frameRef.current !== null) {
      cancelAnimationFrame(frameRef.current);
      frameRef.current = null;
    }
    const events = queueRef.current;
    if (pendingMoveRef.current !== null) events.push(pendingMoveRef.current);
    queueRef.current = [];
    pendingMoveRef.current = null;
    const { bridge: b, workKey: key, pageId: id } = live.current;
    for (let start = 0; start < events.length; start += MAX_BATCH) {
      b.browser.pageInput(key, id, events.slice(start, start + MAX_BATCH)).catch(warn('pageInput'));
    }
  };

  /** Движение мыши ждёт кадра окна и заменяет предыдущее; любое другое событие уходит сразу, после накопленного движения. */
  const send = (events: PageInputEvent[]): void => {
    if (!mountedRef.current || !live.current.visible || events.length === 0) return;
    for (const event of events) {
      if (event.kind === 'mouse' && event.type === 'move') {
        pendingMoveRef.current = event;
        continue;
      }
      if (pendingMoveRef.current !== null) {
        queueRef.current.push(pendingMoveRef.current);
        pendingMoveRef.current = null;
      }
      queueRef.current.push(event);
    }
    if (queueRef.current.length > 0) {
      flush();
    } else if (frameRef.current === null) {
      frameRef.current = requestAnimationFrame(() => {
        frameRef.current = null;
        flush();
      });
    }
  };

  // --- Кадры: подписка стоит раньше первого `pagePresent` (первый кадр main шлёт один раз) ---------------------------
  useEffect(() => {
    let active = true;
    const ack = (seq: number): void => {
      if (active) bridge.browser.pageFrameAck(workKey, pageId, seq).catch(warn('pageFrameAck'));
    };
    const draw = async (seq: number, jpeg: Uint8Array): Promise<void> => {
      if (!active) return;
      let bitmap: ImageBitmap;
      try {
        bitmap = await createImageBitmap(new Blob([jpeg as BlobPart], { type: 'image/jpeg' }));
      } catch (error) {
        // Без подтверждения поток встал бы на секунду.
        if (active) console.warn('[MirrorPage] frame decode', error);
        ack(seq);
        return;
      }
      if (!active) {
        bitmap.close();
        return;
      }
      const canvas = canvasRef.current;
      const context = canvas?.getContext('2d') ?? null;
      if (canvas !== null && context !== null) {
        if (canvas.width !== bitmap.width) canvas.width = bitmap.width;
        if (canvas.height !== bitmap.height) canvas.height = bitmap.height;
        context.drawImage(bitmap, 0, 0);
      }
      bitmap.close();
      ack(seq);
    };
    // Кадры идут одним упорядоченным каналом и рисуются по одному в порядке прихода: номера не сравниваются (main
    // начинает счёт заново при каждом новом показе, запоздавший кадр прежнего показа не должен глушить новые).
    let chain: Promise<void> = Promise.resolve();
    const unsubscribe = bridge.browser.onPageFrame((frame) => {
      if (frame.workKey !== workKey || frame.pageId !== pageId) return;
      chain = chain.then(() => draw(frame.seq, frame.jpeg));
    });
    return () => {
      active = false;
      unsubscribe();
    };
  }, [bridge, workKey, pageId]);

  // --- Показ: размер корня ведёт ResizeObserver; первый раз сразу, смена размера — через 100 мс тишины ------------------
  useEffect(() => {
    const root = rootRef.current;
    if (!visible || root === null || typeof ResizeObserver === 'undefined') return undefined;
    let shown = false;
    let shownSize = '';
    let timer: ReturnType<typeof setTimeout> | undefined;
    const present = (width: number, height: number): void => {
      shown = true;
      shownSize = `${width}x${height}`;
      bridge.browser.pagePresent(workKey, pageId, { width, height }).then(undefined, warn('pagePresent'));
    };
    const observer = new ResizeObserver((items) => {
      const item = items[items.length - 1];
      if (item === undefined) return;
      const width = Math.round(item.contentRect.width);
      const height = Math.round(item.contentRect.height);
      if (width < 1 || height < 1) return;
      if (!shown) {
        present(width, height);
        return;
      }
      clearTimeout(timer);
      timer = undefined;
      if (`${width}x${height}` === shownSize) return;
      timer = setTimeout(() => {
        timer = undefined;
        present(width, height);
      }, RESIZE_QUIET_MS);
    });
    observer.observe(root);
    return () => {
      observer.disconnect();
      clearTimeout(timer);
      dropQueue();
      if (shown) {
        bridge.browser.pageUnpresent(workKey, pageId).catch(warn('pageUnpresent'));
      }
    };
  }, [bridge, workKey, pageId, visible]);

  // --- Мышь -----------------------------------------------------------------------------------------------------
  const dragCleanupRef = useRef<(() => void) | null>(null);

  const frameRect = (): DOMRect | null => canvasRef.current?.getBoundingClientRect() ?? null;

  const sendMouse = (type: 'move' | 'down' | 'up', event: MouseEvent | ReactMouseEvent): void => {
    const rect = frameRect();
    if (rect === null) return;
    const input = mouseInput(type, event, rect);
    if (input !== null) send([input]);
  };

  const onMouseDown = (event: ReactMouseEvent<HTMLCanvasElement>): void => {
    event.preventDefault();
    keysRef.current?.focus({ preventScroll: true });
    live.current.onFocus();
    sendMouse('down', event);
    // Протяжка за край кадра: до отпускания движение и отпускание слушаются на окне.
    dragCleanupRef.current?.();
    const onMove = (moveEvent: MouseEvent): void => sendMouse('move', moveEvent);
    const onUp = (upEvent: MouseEvent): void => {
      sendMouse('up', upEvent);
      if ((upEvent.buttons & 7) === 0) stopDrag();
    };
    const stopDrag = (): void => {
      window.removeEventListener('mousemove', onMove);
      window.removeEventListener('mouseup', onUp);
      dragCleanupRef.current = null;
    };
    window.addEventListener('mousemove', onMove);
    window.addEventListener('mouseup', onUp);
    dragCleanupRef.current = stopDrag;
  };

  const onMouseMove = (event: ReactMouseEvent<HTMLCanvasElement>): void => {
    // Пока кнопка зажата, движение шлёт слушатель окна.
    if (dragCleanupRef.current !== null || event.buttons !== 0) return;
    sendMouse('move', event);
  };

  // Указатель ушёл с зеркала: страница узнаёт об этом движением в точку вне кадра (доля вне 0…1), иначе её `:hover` и
  // рамка Annotate остаются. Пока кнопка зажата, протяжку ведут слушатели окна — они же донесут и точку за краем.
  const onMouseLeave = (event: ReactMouseEvent<HTMLCanvasElement>): void => {
    if (dragCleanupRef.current !== null || event.buttons !== 0) return;
    sendMouse('move', event);
    // Движение ждало бы кадра окна, а курсор уже в другом месте окна: уходит сразу.
    flush();
  };

  // Колесо: слушатель с `passive: false`, иначе `preventDefault` не работает.
  useEffect(() => {
    const canvas = canvasRef.current;
    if (canvas === null) return undefined;
    const onWheel = (event: WheelEvent): void => {
      event.preventDefault();
      const rect = canvas.getBoundingClientRect();
      const input = wheelInput(event, rect);
      if (input !== null) send([input]);
    };
    canvas.addEventListener('wheel', onWheel, { passive: false });
    return () => canvas.removeEventListener('wheel', onWheel);
  }, []);

  // --- Жизнь компонента ---------------------------------------------------------------------------------------------
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      dragCleanupRef.current?.();
      dropQueue();
    };
  }, []);

  // --- Клавиатура: обработчики React на скрытом поле -------------------------------------------------------------------
  const composingRef = useRef(false);

  const onKeyDown = (event: KeyboardEvent<HTMLTextAreaElement>): void => {
    const decision = keyDownDecision(keyInputOf(event));
    if (decision.kind === 'window') return;
    // Корень поверхности сам ловит часть сочетаний: без `stopPropagation` оно сработало бы дважды.
    event.preventDefault();
    event.stopPropagation();
    if (decision.kind === 'page') send([decision.event]);
    else live.current.onAction(decision.id, event.repeat);
  };

  const onKeyUp = (event: KeyboardEvent<HTMLTextAreaElement>): void => {
    const input = keyUpInput(keyInputOf(event));
    if (input !== null) send([input]);
  };

  const onPaste = (event: ClipboardEvent<HTMLTextAreaElement>): void => {
    event.preventDefault();
    send(textInputs(event.clipboardData.getData('text/plain')));
  };

  /** Содержимое скрытого поля — текст составного ввода; поле очищается. */
  const takeFieldText = (): void => {
    const field = keysRef.current;
    if (field === null) return;
    const text = field.value;
    field.value = '';
    send(textInputs(text));
  };

  const onCompositionEnd = (): void => {
    composingRef.current = false;
    takeFieldText();
  };

  const onInput = (event: FormEvent<HTMLTextAreaElement>): void => {
    if (composingRef.current || (event.nativeEvent as InputEvent).isComposing) return;
    takeFieldText();
  };

  // --- Ручка ------------------------------------------------------------------------------------------------------
  useImperativeHandle(
    ref,
    () => {
      const command = async (what: PageCommand): Promise<void> => {
        try {
          const result = await bridge.browser.pageCommand(workKey, pageId, what);
          if (!result.ok) console.warn('[MirrorPage] pageCommand', what.kind, result);
        } catch (error) {
          console.warn('[MirrorPage] pageCommand', what.kind, error);
        }
      };
      return {
        loadURL: (url) => command({ kind: 'navigate', url }),
        reload: () => void command({ kind: 'reload' }),
        stop: () => void command({ kind: 'stop' }),
        goBack: () => void command({ kind: 'back' }),
        goForward: () => void command({ kind: 'forward' }),
        focus: () => keysRef.current?.focus({ preventScroll: true }),
        getBoundingClientRect: () => canvasRef.current?.getBoundingClientRect() ?? new DOMRect(),
      };
    },
    [bridge, workKey, pageId],
  );

  return (
    <div
      ref={rootRef}
      data-testid="mirror-page"
      className={stage === null ? 'relative flex h-full w-full bg-white' : 'absolute flex bg-white shadow-md'}
      style={stage === null ? undefined : { left: stage.left, top: stage.top, width: stage.width, height: stage.height }}
    >
      <canvas
        ref={canvasRef}
        data-testid="mirror-canvas"
        className="h-full w-full"
        onMouseDown={onMouseDown}
        onMouseMove={onMouseMove}
        onMouseLeave={onMouseLeave}
        onContextMenu={(event) => event.preventDefault()}
      />
      <textarea
        ref={keysRef}
        data-testid="mirror-keys"
        tabIndex={-1}
        aria-hidden
        autoCapitalize="off"
        autoCorrect="off"
        spellCheck={false}
        className="pointer-events-none absolute left-0 top-0 h-px w-px opacity-0"
        onKeyDown={onKeyDown}
        onKeyUp={onKeyUp}
        onPaste={onPaste}
        onCompositionStart={() => {
          composingRef.current = true;
        }}
        onCompositionEnd={onCompositionEnd}
        onInput={onInput}
      />
    </div>
  );
});
