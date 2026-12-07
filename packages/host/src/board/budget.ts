// Предпроверка бюджета работы перед стартом с доски (спека диспетчера, Р6 «Предпроверка бюджета»).
import { resourceStatus, teamStartFits } from '@parley/core';
import type { ResourceLimits, WorkMap } from '@parley/core';

/**
 * Поместятся ли `team` новых подъёмов в бюджет работы: та же арифметика, что `reserveAttempt` — занятые и
 * зарезервированные слоты против `workConcurrent`, запуски окна часа против `workLaunches`. Порог созданий
 * (`workNewSessions`) проверяет сам `create`: после своего `create` он уже съеден, и вторая проверка перед подъёмом
 * отказала бы зря.
 */
export function budgetFits(map: WorkMap, limits: ResourceLimits, team: number, now: number): boolean {
  // Письма бюджету слотов и запусков не нужны (как `start-recipe.ts`).
  return teamStartFits(resourceStatus({ ...map, messages: [] }, limits, now), team).fits;
}
