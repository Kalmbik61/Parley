import { displayLocale } from '../../shared/app-locale.js';
import { localDay } from '../../shared/local-day.js';

/** Даты Flow — одним видом на языке окна. Отметка времени показывается местным днём, голая дата — как есть. */
export function dayText(iso: string): string {
  const day = iso.length > 10 && !Number.isNaN(Date.parse(iso)) ? localDay(new Date(iso)) : iso.slice(0, 10);
  const date = new Date(`${day}T00:00:00Z`);
  return Number.isNaN(date.getTime()) ? day : date.toLocaleDateString(displayLocale(), { dateStyle: 'medium', timeZone: 'UTC' });
}
