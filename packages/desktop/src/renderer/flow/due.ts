/** Быстрые сроки меню задачи и общих действий. */
const DAY_MS = 24 * 60 * 60 * 1000;
export const dayFromNow = (days: number): string => new Date(Date.now() + days * DAY_MS).toISOString().slice(0, 10);
export const DUE_PRESETS = [['today', 0], ['tomorrow', 1], ['week', 7]] as const;
