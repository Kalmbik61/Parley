import { afterEach, describe, expect, it, vi } from 'vitest';
import { localDay } from './local-day.js';

afterEach(() => { vi.unstubAllEnvs(); });

describe('localDay', () => {
  it('после полуночи восточнее UTC день уже следующий', () => {
    vi.stubEnv('TZ', 'Europe/Moscow');
    const night = new Date('2026-12-25T21:49:00.000Z');
    expect(localDay(night)).toBe('2026-12-26');
    expect(night.toISOString().slice(0, 10)).toBe('2026-12-25');
  });
});
