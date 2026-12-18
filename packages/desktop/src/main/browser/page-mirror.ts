// packages/desktop/src/main/browser/page-mirror.ts
/**
 * Источник кадров страницы сервиса (план «страницы сервиса», Поправка 1 часть Б, пункты 1–4; проба 0.2).
 *
 * Поток один на гостя: `Page.startScreencast` с JPEG-кадрами в размер области × DPR. Получателей у потока может быть
 * несколько (окно владельца и приглашённый участник): поток берёт наибольший их размер, и уход одного не останавливает
 * другого. Кадр уходит получателям сразу;
 * подтверждение `Page.screencastFrameAck` — не чаще раза в `MIRROR.ackMs` (без него Chromium шлёт ~100 кадров в
 * секунду). Пока подтверждение отложено, Chromium отбрасывает новые кадры и последний не досылает, поэтому через
 * `MIRROR.catchUpMs` после отложенного подтверждения снимается один `Page.captureScreenshot`. Снимок, равный
 * предыдущему, получателю не идёт и включает тихий интервал `MIRROR.quietMs`: при DPR 2 снимок сам порождает кадры
 * screencast, и без обрыва цепочка крутилась бы по кругу.
 *
 * Остановленному потоку и уничтоженному гостю не уходит ничего: каждое отложенное подтверждение и каждый снимок
 * проверяют поток до отправки и до передачи байтов (вызов на уничтоженной странице ронял main стенда исключением).
 * Отказы команд, которые `start` не ждёт, глотаются: необработанных отказов нет.
 */
import { tagJpeg } from './frame-color.js';
import type { Inspector } from './inspector.js';

/** Числа рецепта (проба 0.2). */
export const MIRROR = { quality: 80, ackMs: 33, catchUpMs: 150, quietMs: 120 } as const;

export interface MirrorSize {
  width: number;
  height: number;
  dpr: number;
}

export interface PageMirror {
  /**
   * Подписывает получателя `receiver` на поток кадров гостя. Поток того же размера уже идёт — получатель обновляется, а
   * новый получает один снимок: неподвижная страница кадров сама не шлёт. Наибольший размер получателей изменился —
   * поток перезапускается. Отказ `Page.startScreencast` — отказ вызова, потока нет.
   */
  start(contentsId: number, size: MirrorSize, sink: (jpeg: Buffer) => void, receiver?: unknown): Promise<void>;
  /** Отписывает получателя; последний — поток останавливается. Потока нет — ничего. Не бросает. */
  stop(contentsId: number, receiver?: unknown): Promise<void>;
  running(contentsId: number): boolean;
}

interface Stream {
  id: number;
  width: number;
  height: number;
  receivers: Map<unknown, { width: number; height: number; sink: (jpeg: Buffer) => void }>;
  /** Профиль, которым метятся кадры потока; `null` — кадры идут как есть. */
  profile: Uint8Array | null;
  stopped: boolean;
  /** Ближайший момент, раньше которого подтверждение не шлётся. */
  nextAck: number;
  /** До этого момента добирающий снимок не ставится (прошлый снимок совпал с предыдущим). */
  quietUntil: number;
  /** Прошлый снимок потока (base64): с ним сравнивается следующий. */
  lastShot: string | null;
  ackTimers: Set<ReturnType<typeof setTimeout>>;
  catchUpTimer: ReturnType<typeof setTimeout> | null;
  unsubscribe: () => void;
}

export function createPageMirror(deps: {
  inspector: Pick<Inspector, 'send' | 'onEvent' | 'onDestroyed'>;
  now?: () => number;
  /** Цветовой профиль кадров гостя; спрашивается один раз при запуске потока. Нет или `null` — кадры без метки. */
  profile?(contentsId: number): Uint8Array | null;
}): PageMirror {
  const { inspector } = deps;
  const now = deps.now ?? Date.now;
  const streams = new Map<number, Stream>();

  /** Команда, чей отказ не интересен: не бросает ни синхронно, ни обещанием. */
  const fire = async <T>(id: number, method: string, params?: Record<string, unknown>): Promise<T | undefined> => {
    try {
      return await inspector.send<T>(id, method, params);
    } catch {
      return undefined;
    }
  };

  const deliver = (stream: Stream, base64: string, only?: (jpeg: Buffer) => void): void => {
    if (stream.stopped) return;
    const raw = Buffer.from(base64, 'base64');
    // `tagJpeg` отдаёт тот же `Buffer` или новый (`Buffer.concat`) и не бросает на любых байтах.
    const jpeg = stream.profile === null ? raw : (tagJpeg(raw, stream.profile) as Buffer);
    for (const sink of only === undefined ? [...stream.receivers.values()].map((receiver) => receiver.sink) : [only]) {
      try {
        sink(jpeg);
      } catch (error) {
        console.warn('[page-mirror] frame sink threw', error);
      }
    }
  };

  const sendAck = (stream: Stream, sessionId: number): void => {
    if (stream.stopped) return;
    void fire(stream.id, 'Page.screencastFrameAck', { sessionId });
  };

  const catchUp = (stream: Stream): void => {
    stream.catchUpTimer = null;
    if (stream.stopped) return;
    void fire<{ data?: unknown }>(stream.id, 'Page.captureScreenshot', {
      format: 'jpeg',
      quality: MIRROR.quality,
      optimizeForSpeed: true,
    }).then((result) => {
      if (stream.stopped) return;
      const data = result?.data;
      if (typeof data !== 'string') return;
      if (data === stream.lastShot) {
        // Совпавший снимок снимает и ожидающий таймер снимка (прототип пробы): цепочка обрывается.
        if (stream.catchUpTimer) clearTimeout(stream.catchUpTimer);
        stream.catchUpTimer = null;
        stream.quietUntil = now() + MIRROR.quietMs;
        return;
      }
      stream.lastShot = data;
      deliver(stream, data);
    });
  };

  const onFrame = (stream: Stream, params: unknown): void => {
    if (stream.stopped) return;
    const { data, sessionId } = (params ?? {}) as { data?: unknown; sessionId?: unknown };
    if (typeof data !== 'string' || typeof sessionId !== 'number') return;
    deliver(stream, data);
    const t = now();
    const wait = Math.max(0, stream.nextAck - t);
    stream.nextAck = t + wait + MIRROR.ackMs;
    if (wait === 0) {
      sendAck(stream, sessionId);
      return;
    }
    const timer = setTimeout(() => {
      stream.ackTimers.delete(timer);
      sendAck(stream, sessionId);
    }, wait);
    timer.unref?.();
    stream.ackTimers.add(timer);
    if (t > stream.quietUntil) {
      if (stream.catchUpTimer) clearTimeout(stream.catchUpTimer);
      stream.catchUpTimer = setTimeout(() => catchUp(stream), MIRROR.catchUpMs);
      stream.catchUpTimer.unref?.();
    }
  };

  /** Помечает поток остановленным, снимает таймеры и подписку; `Page.stopScreencast` — только если гость жив. */
  const teardown = async (stream: Stream, sendStop: boolean): Promise<void> => {
    stream.stopped = true;
    for (const timer of stream.ackTimers) clearTimeout(timer);
    stream.ackTimers.clear();
    if (stream.catchUpTimer) clearTimeout(stream.catchUpTimer);
    stream.catchUpTimer = null;
    stream.unsubscribe();
    if (streams.get(stream.id) === stream) streams.delete(stream.id);
    if (sendStop) await fire(stream.id, 'Page.stopScreencast');
  };

  inspector.onDestroyed((id) => {
    const stream = streams.get(id);
    if (stream) void teardown(stream, false);
  });

  /** Хвост очереди вызовов гостя: следующий вызов начинается, когда предыдущий закончился (успехом или отказом). */
  const queues = new Map<number, Promise<void>>();
  const enqueue = <T>(id: number, task: () => Promise<T>): Promise<T> => {
    const run = (queues.get(id) ?? Promise.resolve()).then(task);
    const tail = run.then(
      () => undefined,
      () => undefined,
    );
    queues.set(id, tail);
    void tail.then(() => {
      if (queues.get(id) === tail) queues.delete(id);
    });
    return run;
  };

  /** Наибольшие стороны получателей: кадр меньшему получатель уменьшает сам. */
  const largest = (receivers: Stream['receivers']): { width: number; height: number } => ({
    width: Math.max(...[...receivers.values()].map((receiver) => receiver.width)),
    height: Math.max(...[...receivers.values()].map((receiver) => receiver.height)),
  });

  const doStart = async (contentsId: number, size: MirrorSize, sink: (jpeg: Buffer) => void, receiver: unknown): Promise<void> => {
    const own = { width: Math.round(size.width * size.dpr), height: Math.round(size.height * size.dpr), sink };
    const existing = streams.get(contentsId);
    const receivers: Stream['receivers'] = existing?.receivers ?? new Map();
    const joined = !receivers.has(receiver);
    receivers.set(receiver, own);
    const { width, height } = largest(receivers);
    if (existing) {
      if (existing.width === width && existing.height === height) {
        // Неподвижная страница кадров не шлёт: пришедшему позже нужен свой снимок.
        if (joined) {
          void fire<{ data?: unknown }>(contentsId, 'Page.captureScreenshot', { format: 'jpeg', quality: MIRROR.quality }).then((shot) => {
            // Получатель мог уже обновить `sink` повторным `start` — снимок идёт нынешнему.
            const now = existing.receivers.get(receiver);
            if (typeof shot?.data === 'string' && now !== undefined) deliver(existing, shot.data, now.sink);
          });
        }
        return;
      }
      await teardown(existing, true);
    }
    let profile: Uint8Array | null = null;
    try {
      profile = deps.profile?.(contentsId) ?? null;
    } catch (error) {
      // Без метки цвет неточный, без потока панель пустая.
      console.warn('[page-mirror] colour profile unavailable', error);
    }
    const stream: Stream = {
      id: contentsId,
      width,
      height,
      receivers,
      profile,
      stopped: false,
      nextAck: 0,
      quietUntil: 0,
      lastShot: null,
      ackTimers: new Set(),
      catchUpTimer: null,
      unsubscribe: () => undefined,
    };
    stream.unsubscribe = inspector.onEvent(contentsId, 'Page.screencastFrame', (params) => onFrame(stream, params));
    streams.set(contentsId, stream);
    try {
      await inspector.send(contentsId, 'Page.startScreencast', {
        format: 'jpeg',
        quality: MIRROR.quality,
        maxWidth: width,
        maxHeight: height,
        everyNthFrame: 1,
      });
    } catch (error) {
      await teardown(stream, false);
      throw error;
    }
  };

  return {
    start(contentsId, size, sink, receiver = 'window') {
      return enqueue(contentsId, () => doStart(contentsId, size, sink, receiver));
    },
    stop(contentsId, receiver = 'window') {
      return enqueue(contentsId, async () => {
        const stream = streams.get(contentsId);
        if (!stream) return;
        stream.receivers.delete(receiver);
        // Поток остаётся остальным в прежнем размере: перезапуск ради меньшего кадра не нужен.
        if (stream.receivers.size === 0) await teardown(stream, true);
      });
    },
    running(contentsId) {
      return streams.has(contentsId);
    },
  };
}
