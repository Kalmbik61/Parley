/** Быстрые сроки меню задачи и общих действий. */
import { localDay } from '../../shared/local-day.js';

export function dayFromNow(days: number): string {
  const date = new Date();
  date.setDate(date.getDate() + days);
  return localDay(date);
}
export const DUE_PRESETS = [['today', 0], ['tomorrow', 1], ['week', 7]] as const;
