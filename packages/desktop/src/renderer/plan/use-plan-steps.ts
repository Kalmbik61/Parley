/** Шаги плана с заданиями вместе с живой активностью исполнителей; состояния считает `planSteps` core. */

import { useShallow } from 'zustand/react/shallow';
import type { WindowWorkEntry, WorkSession } from '@parley/core';
import { planSteps, type AgentPlan, type PlanStep } from '@parley/core/agent-plan';
import { refKey } from '@parley/protocol';
import { sessionAttention } from '../attention/derive.js';
import { useActivityStore, type ActivityEntry } from '../store/activity.js';

export interface PlanSteps {
  steps: PlanStep<WorkSession>[];
  live: ReadonlyMap<string, ActivityEntry>;
}

/** `null` — плана с заданиями нет. Подписка только на исполнителей этого плана: чужие метрики панель не перерисовывают. */
export function usePlanSteps(entry: WindowWorkEntry | undefined, hostId: string, plan: AgentPlan | null): PlanSteps | null {
  const executors =
    entry === undefined || plan?.startedAt === undefined
      ? []
      : entry.map.sessions.filter((session) => session.createdBy === hostId && session.planStep?.plan === plan.startedAt);
  const activity = useActivityStore(
    useShallow((state) =>
      executors.map((session) => state.byRef[refKey({ projectPath: entry!.projectPath, workId: entry!.map.work.id, sessionId: session.id })]),
    ),
  );
  if (entry === undefined || plan?.startedAt === undefined) return null;
  const live = new Map<string, ActivityEntry>();
  const waiting = new Set<string>();
  executors.forEach((session, index) => {
    const found = activity[index];
    if (found === undefined) return;
    live.set(session.id, found);
    if (sessionAttention(session, found.activity) === 'needs-you') waiting.add(session.id);
  });
  return { steps: planSteps(plan, hostId, entry.map.sessions, waiting), live };
}
