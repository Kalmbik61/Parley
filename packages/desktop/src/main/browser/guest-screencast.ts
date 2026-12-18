/**
 * Кадры участника (план гостевых сессий, G53b): своя CDP-сессия screencast той же страницы. Chromium сам отдаёт кадр в
 * размере участника и нужном качестве — main ничего не пересжимает, поток окна владельца (`page-mirror.ts`) не меняется.
 *
 * Пока страница движется, качество ниже (кадр не больше 100 КБ); после 150 мс без новых кадров — чёткий кадр из второй
 * сессии: первый кадр заново запущенного screencast есть и у неподвижной страницы, и поток движения он не будит.
 */
import { GUEST_FRAME_MAX_BYTES } from '@parley/protocol/remote';
import type { CdpSession, Inspector } from './inspector.js';

export const GUEST_CAST = {
  motionQuality: 50, minQuality: 20, qualityStep: 10, motionBytes: 100_000, sharpQuality: 80, restMs: 150,
  /** Подтверждение не чаще этого: без паузы Chromium шлёт десятки лишних кадров в секунду. */
  ackMs: 30,
  /** Дольше чёткий кадр не ждут: следующий покой снимет новый. */
  shotMs: 2_000,
} as const;

export interface GuestScreencast {
  /** Поток кадров страницы в размере `size`; прежний поток этой страницы останавливается. */
  start(contentsId: number, size: { width: number; height: number }, sink: (jpeg: Buffer) => void): Promise<void>;
  stop(contentsId: number): Promise<void>;
  /** Чёткий кадр нынешнего состояния; к ответу он уже отдан в `sink`. */
  refresh(contentsId: number): Promise<void>;
}

interface Stream {
  stopped: boolean;
  motion: CdpSession;
  still: CdpSession;
  quality: number;
  /** Счётчик кадров движения: чёткий кадр, снятый до последнего из них, уже устарел. */
  moved: number;
  last: string;
  restarting: boolean;
  nextAck: number;
  rest: NodeJS.Timeout | undefined;
  /** Очередь чётких кадров: сессия снимка одна. */
  shot: Promise<void>;
  sharp(): Promise<void>;
}

export function createGuestScreencast(deps: {
  inspector: Pick<Inspector, 'openSession'>;
  /** Цветовой профиль кадрам, как у потока окна; нет — как есть. */
  tag?(contentsId: number, jpeg: Buffer): Buffer;
}): GuestScreencast {
  const streams = new Map<number, Stream>();
  /** Вызовы одной страницы идут по очереди: stop во время запуска не должен пропасть. */
  const queues = new Map<number, Promise<unknown>>();
  const enqueue = (id: number, task: () => Promise<void>): Promise<void> => {
    const run = (queues.get(id) ?? Promise.resolve()).then(task);
    const tail = run.catch(() => {});
    queues.set(id, tail);
    void tail.then(() => { if (queues.get(id) === tail) queues.delete(id); });
    return run;
  };

  const teardown = (id: number): void => {
    const stream = streams.get(id);
    if (!stream) return;
    streams.delete(id);
    stream.stopped = true;
    clearTimeout(stream.rest);
    stream.motion.close();
    stream.still.close();
  };

  async function open(id: number, size: { width: number; height: number }, sink: (jpeg: Buffer) => void): Promise<void> {
    const motion = await deps.inspector.openSession(id);
    let still: CdpSession;
    try { still = await deps.inspector.openSession(id); }
    catch (error) { motion.close(); throw error; }
    const options = (quality: number) => ({ format: 'jpeg', quality, maxWidth: size.width, maxHeight: size.height, everyNthFrame: 1 });
    const decode = (data: string) => {
      const jpeg = Buffer.from(data, 'base64');
      return deps.tag?.(id, jpeg) ?? jpeg;
    };
    const ack = (session: CdpSession, sessionId: unknown) => { void session.send('Page.screencastFrameAck', { sessionId }).catch(() => {}); };

    /** Один кадр: запуск screencast, первый кадр, остановка. */
    const take = async (quality: number): Promise<Buffer | null> => {
      let timer: NodeJS.Timeout | undefined;
      const data = await new Promise<string | null>((resolve) => {
        timer = setTimeout(resolve, GUEST_CAST.shotMs, null);
        still.onFrame((params) => { const frame = params as { data?: unknown }; if (typeof frame.data === 'string') resolve(frame.data); });
        still.send('Page.startScreencast', options(quality)).catch(() => resolve(null));
      });
      clearTimeout(timer);
      still.onFrame(() => {});
      await still.send('Page.stopScreencast').catch(() => {});
      return data === null ? null : decode(data);
    };
    const sharpOnce = async (): Promise<void> => {
      if (stream.stopped) return;
      const moved = stream.moved;
      let jpeg = await take(GUEST_CAST.sharpQuality);
      // Очень плотная страница в полном качестве не входит в предел кадра протокола.
      if (jpeg !== null && jpeg.byteLength > GUEST_FRAME_MAX_BYTES) jpeg = await take(GUEST_CAST.motionQuality);
      if (jpeg !== null && !stream.stopped && moved === stream.moved) sink(jpeg);
    };

    const stream: Stream = {
      stopped: false, motion, still, quality: GUEST_CAST.motionQuality, moved: 0, last: '', restarting: false, nextAck: 0, rest: undefined, shot: Promise.resolve(),
      sharp() { return (stream.shot = stream.shot.then(sharpOnce).catch(() => {})); },
    };
    const restart = async () => {
      stream.restarting = true;
      await motion.send('Page.stopScreencast').catch(() => {});
      // Всё от прежнего запуска уже пришло: ответ CDP идёт после его событий.
      stream.restarting = false;
      if (!stream.stopped) await motion.send('Page.startScreencast', options(stream.quality)).catch(() => {});
    };
    motion.onFrame((params) => {
      const { data, sessionId } = params as { data?: unknown; sessionId?: unknown };
      if (stream.stopped || stream.restarting || typeof data !== 'string') return;
      const now = Date.now();
      const wait = Math.max(0, stream.nextAck - now);
      stream.nextAck = now + wait + GUEST_CAST.ackMs;
      if (wait === 0) ack(motion, sessionId);
      else setTimeout(() => { if (!stream.stopped) ack(motion, sessionId); }, wait);
      if (data === stream.last) return;
      stream.last = data;
      const jpeg = decode(data);
      if (jpeg.byteLength > GUEST_CAST.motionBytes && stream.quality > GUEST_CAST.minQuality) {
        stream.quality = Math.max(GUEST_CAST.minQuality, stream.quality - GUEST_CAST.qualityStep);
        void restart();
        return;
      }
      // Страница стала легче: качество возвращается (с запасом вдвое, чтобы не качаться туда-обратно).
      if (jpeg.byteLength < GUEST_CAST.motionBytes / 2 && stream.quality < GUEST_CAST.motionQuality) {
        stream.quality += GUEST_CAST.qualityStep;
        void restart();
      }
      stream.moved++;
      clearTimeout(stream.rest);
      stream.rest = setTimeout(() => void stream.sharp(), GUEST_CAST.restMs);
      sink(jpeg);
    });
    streams.set(id, stream);
    try { await motion.send('Page.startScreencast', options(stream.quality)); }
    catch (error) { teardown(id); throw error; }
  }

  return {
    start: (id, size, sink) => enqueue(id, async () => { teardown(id); await open(id, size, sink); }),
    stop: (id) => enqueue(id, async () => { teardown(id); }),
    refresh: async (id) => { await queues.get(id); await streams.get(id)?.sharp(); },
  };
}
