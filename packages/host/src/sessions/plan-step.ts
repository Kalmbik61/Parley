/** Можно ли запустить шаг плана сессии (спека плана 2026-12-31, 5.1): одна проверка для окна и агента. */

import { planStepLaunchRefusal, planSteps, type PlanStep, type WorkMap, type WorkSession } from '@parley/core';
import { HostError } from '../errors.js';
import { hostText } from '../host-text.js';

/** Что запускают: сессия-хозяин плана и номер шага. */
export interface PlanStepTarget {
  owner: string;
  step: string;
}

export interface CheckedPlanStep {
  owner: WorkSession;
  /** `startedAt` плана: номер шага имеет смысл только внутри него. */
  plan: string;
  step: PlanStep<WorkSession>;
}

/**
 * Бросает отказ или отдаёт шаг. `expected` — план, который видела предварительная проверка: номер шага в новом плане
 * значит другое. `created` — только что заведённая этой же записью сессия: сама себе она не исполнитель.
 */
export function checkPlanStep(map: WorkMap, target: PlanStepTarget, expected?: string, created?: string): CheckedPlanStep {
  if (map.work.status === 'archived') throw new HostError('bad_request', hostText('workspaceArchived'));
  const owner = map.sessions.find((session) => session.id === target.owner);
  if (owner === undefined || owner.lifecycle === 'closed') {
    throw new HostError('conflict', hostText('planStepOwnerClosed', { session: target.owner }));
  }
  const plan = owner.agentPlan?.startedAt;
  const step = plan === undefined || (expected !== undefined && plan !== expected)
    ? undefined
    : planSteps(owner.agentPlan!, owner.id, map.sessions.filter((session) => session.id !== created))
        .find((row) => row.item.id === target.step);
  if (plan === undefined || step === undefined) {
    throw new HostError('bad_request', hostText('planStepMissing', { session: owner.id, step: target.step }));
  }
  const number = target.step;
  switch (planStepLaunchRefusal(step)) {
    case 'no-task': throw new HostError('bad_request', hostText('planStepNoTask', { step: number }));
    case 'done': throw new HostError('conflict', hostText('planStepDone', { step: number }));
    case 'waiting-after':
      throw new HostError('conflict', hostText('planStepWaits', { step: number, after: step.pendingAfter.join(', ') }));
    case 'busy':
      throw new HostError('conflict', hostText('planStepBusy', { step: number, session: step.executor!.id }), {
        session: step.executor!.id,
      });
    default: return { owner, plan, step };
  }
}
