/**
 * Окно кадров участника без ack (план гостевых сессий, G53c), по сети. Пределы: кадров — до `frames`, байтов — не
 * больше min(`bytes`, 2 × BDP), где BDP = скорость подтверждённых байтов × наименьшее время до ack. Пока самый старый
 * кадр ждёт ack дольше наименьшего времени + `slackMs`, новый не уходит. Один кадр разрешён всегда.
 *
 * Внутри пределов число кадров в пути растёт и сжимается по очереди в сети: раз за круг наименьшее время до ack
 * сравнивается с наименьшим по дороге. Не больше `growMs` сверх — можно ещё кадр, больше `shrinkMs` — на кадр меньше.
 * Наименьшее за круг, а не каждое: время ack колеблется на десятки миллисекунд и без очереди.
 *
 * Наименьшее по дороге замер под очередью только завысил бы. Поэтому, когда `sampleMs` не было ack без очереди, окно
 * пустеет и первый следующий кадр меряет дорогу заново.
 */
export const GUEST_WINDOW = { frames: 6, bytes: 1024 * 1024, sampleMs: 2000, slackMs: 100, growMs: 10, shrinkMs: 40 } as const;

export interface GuestFrameWindow {
  /** Можно ли отдать ещё кадр такого размера. */
  fits(bytes: number): boolean;
  /** `lost` — ack так и не пришёл: место свободно. */
  add(seq: number, bytes: number, timeoutMs: number, lost: () => void): void;
  /** Ack кадра подтверждает и все более ранние; `false` — такого кадра в пути нет. */
  ack(seq: number): boolean;
  /** Забывает кадры в пути; замеры сети остаются. */
  clear(): void;
  /** Сколько замеров скорости хранится: не больше, чем пришло ack за `sampleMs`. */
  readonly samples: number;
}

interface Sent { bytes: number; at: number; delivered: number; alone: boolean; timer: NodeJS.Timeout }

export function createGuestFrameWindow(): GuestFrameWindow {
  const flight = new Map<number, Sent>();
  /** Всего подтверждённых байтов. */
  let delivered = 0;
  /** Скорости (байт/мс) за последние `sampleMs`. */
  let rates: Array<{ at: number; rate: number }> = [];
  const prune = (now: number) => { rates = rates.filter(sample => now - sample.at <= GUEST_WINDOW.sampleMs); };
  let base: { at: number; rtt: number } | undefined;
  /** Сколько кадров пускает очередь. */
  let size = 1;
  /** Идущий круг: с него, наименьшее время до ack в нём и упиралось ли окно в `size`. */
  let round: { from: number; rtt: number; full: boolean } | undefined;
  const drop = (seq: number) => {
    const sent = flight.get(seq);
    if (sent) { clearTimeout(sent.timer); flight.delete(seq); }
  };
  return {
    fits(bytes) {
      const oldest = flight.values().next().value;
      if (!oldest) return true;
      const now = Date.now();
      if (!base || now - base.at > GUEST_WINDOW.sampleMs) return false;
      if (flight.size >= size) { if (round) round.full = true; return false; }
      if (now - oldest.at > base.rtt + GUEST_WINDOW.slackMs) return false;
      prune(now);
      const bdp = Math.max(0, ...rates.map(sample => sample.rate)) * base.rtt;
      let total = bytes;
      for (const sent of flight.values()) total += sent.bytes;
      return total <= Math.min(GUEST_WINDOW.bytes, 2 * bdp);
    },
    add(seq, bytes, timeoutMs, lost) {
      const timer = setTimeout(() => { flight.delete(seq); lost(); }, timeoutMs);
      timer.unref?.();
      flight.set(seq, { bytes, at: Date.now(), delivered, alone: flight.size === 0, timer });
    },
    ack(seq) {
      const sent = flight.get(seq);
      if (!sent) return false;
      for (const [other, earlier] of flight) if (other <= seq) { delivered += earlier.bytes; drop(other); }
      const now = Date.now();
      const rtt = Math.max(1, now - sent.at);
      rates.push({ at: now, rate: (delivered - sent.delivered) / rtt });
      // Здесь, а не только в `fits`: при окне в один кадр тот до замеров не доходит.
      prune(now);
      // Замер без очереди заменяет устаревший и большим значением: дорога могла стать длиннее.
      if (!base || rtt < base.rtt || sent.alone && now - base.at > GUEST_WINDOW.sampleMs) base = { at: now, rtt };
      else if (rtt <= base.rtt + GUEST_WINDOW.growMs / 2) base.at = now;
      // Круг кончается на ack кадра, отданного уже в нём.
      if (!round) round = { from: now, rtt: Infinity, full: true };
      round.rtt = Math.min(round.rtt, rtt);
      if (sent.at >= round.from) {
        const queue = round.rtt - base.rtt;
        if (queue > GUEST_WINDOW.shrinkMs) size = Math.max(1, size - 1);
        else if (queue <= GUEST_WINDOW.growMs && round.full) size = Math.min(GUEST_WINDOW.frames, size + 1);
        round = { from: now, rtt: Infinity, full: false };
      }
      return true;
    },
    clear() {
      for (const seq of [...flight.keys()]) drop(seq);
      round = undefined;
    },
    get samples() { return rates.length; },
  };
}
