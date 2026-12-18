/**
 * Замер кадров гостя (план гостевых сессий, G53a). Только Node (Desktop main и Bridge), поэтому отдельный вход пакета.
 * Без `PARLEY_GUEST_PERF=1` и `PARLEY_HOME` — `undefined`: вызов через `?.` не вычисляет и аргументы.
 */
import { appendFileSync } from 'node:fs';
import { join } from 'node:path';

/** Миллисекунды эпохи с долями: часы разных процессов одной машины сравнимы. */
export const guestPerfNow = (): number => performance.timeOrigin + performance.now();

const file = process.env.PARLEY_GUEST_PERF === '1' && process.env.PARLEY_HOME ? join(process.env.PARLEY_HOME, 'guest-perf.jsonl') : undefined;

export const guestPerf = file === undefined ? undefined : (entry: Record<string, unknown>): void => {
  try { appendFileSync(file, `${JSON.stringify(entry)}\n`, { mode: 0o600 }); } catch { /* Замер не ломает поток. */ }
};
