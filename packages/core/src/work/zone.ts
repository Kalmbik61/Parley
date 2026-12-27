/** Часовые пояса через `Intl`, без зависимостей: общее для лимитов вендоров (`stuck.ts`) и чисел обзора. */

/** Создавать формат дорого, а свёртки журнала спрашивают день тысячи раз: один формат на пояс. */
const clocks = new Map<string, Intl.DateTimeFormat>();

/** Формат стенных часов пояса; `null` — `Intl` такого пояса не знает. */
export function zoneClock(timeZone: string): Intl.DateTimeFormat | null {
  const known = clocks.get(timeZone);
  if (known !== undefined) return known;
  try {
    const clock = new Intl.DateTimeFormat('en-US', {
      timeZone,
      hourCycle: 'h23',
      year: 'numeric',
      month: 'numeric',
      day: 'numeric',
      hour: 'numeric',
      minute: 'numeric',
      second: 'numeric',
    });
    clocks.set(timeZone, clock);
    return clock;
  } catch {
    return null;
  }
}

/**
 * Стенные часы пояса в момент `ms`, записанные как UTC-метка («метка стенных часов»). Календарь по таким
 * меткам считается без летнего времени: следующие сутки — это `+ DAY_MS`. Разница метки и самого момента —
 * смещение пояса.
 */
export function wallClock(clock: Intl.DateTimeFormat, ms: number): number {
  const parts = clock.formatToParts(ms);
  const field = (type: Intl.DateTimeFormatPartTypes): number =>
    Number(parts.find((part) => part.type === type)?.value);
  return Date.UTC(
    field('year'),
    field('month') - 1,
    field('day'),
    field('hour'),
    field('minute'),
    field('second'),
  );
}
