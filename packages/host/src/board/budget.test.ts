import { describe, expect, it } from 'vitest';
import { DEFAULT_RESOURCE_LIMITS, addSession, reserveAttempt, transitionSession } from '@parley/core';
import type { ResourceLimits, WorkMap } from '@parley/core';
import { budgetFits } from './budget.js';

const NOW = Date.now() + 60_000;
const iso = (ms: number): string => new Date(ms).toISOString();
const limits = (patch: Partial<ResourceLimits> = {}): ResourceLimits => ({ ...DEFAULT_RESOURCE_LIMITS, ...patch });
const emptyMap = (): WorkMap => ({
  schemaVersion: 2,
  work: { id: 'w-0001', title: 'board', goal: '', status: 'active', createdAt: iso(NOW), updatedAt: iso(NOW) },
  sessions: [],
  rooms: [],
});
const addActive = (map: WorkMap): string => {
  const session = addSession(map, { provider: 'claude', label: 'x', task: 'y' });
  transitionSession(map, session.id, 'active');
  return session.id;
};

describe('budgetFits', () => {
  it('занятые слоты против workConcurrent', () => {
    const map = emptyMap();
    addActive(map);
    expect(budgetFits(map, limits({ workConcurrent: 2 }), 1, NOW)).toBe(true);
    addActive(map);
    expect(budgetFits(map, limits({ workConcurrent: 2 }), 1, NOW)).toBe(false);
  });

  it('сессия pending без резерва (отложенный подъём) слот не держит, резерв — держит', () => {
    const map = emptyMap();
    const pending = addSession(map, { provider: 'claude', label: 'p', task: 't' });
    expect(budgetFits(map, limits({ workConcurrent: 1 }), 1, NOW)).toBe(true);
    reserveAttempt(map, { kind: 'launch', actor: 'board', session: pending.id, owner: 'host-a', limits: limits(), now: NOW });
    expect(budgetFits(map, limits({ workConcurrent: 1 }), 1, NOW)).toBe(false);
  });

  it('запуски окна часа против workLaunches; team больше остатка не помещается', () => {
    const map = emptyMap();
    const pending = addSession(map, { provider: 'claude', label: 'p', task: 't' });
    reserveAttempt(map, { kind: 'launch', actor: 'board', session: pending.id, owner: 'host-a', limits: limits(), now: NOW });
    expect(budgetFits(map, limits({ workLaunches: 1 }), 1, NOW)).toBe(false);
    expect(budgetFits(emptyMap(), limits({ workConcurrent: 3 }), 3, NOW)).toBe(true);
    expect(budgetFits(emptyMap(), limits({ workConcurrent: 3 }), 4, NOW)).toBe(false);
  });
});
