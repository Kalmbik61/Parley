import { planSummary, type AgentPlan } from '@parley/core/agent-plan';
import { S } from '../../shared/strings.js';
import type { roomPlanLinks } from './plan-links.js';
import { PlanRoomLinks, PlanSteps } from './plan-parts.js';

export function PlanSection({
  plan,
  links,
  working,
  finished,
  onOpenRoom,
}: {
  plan: AgentPlan | null;
  links: ReturnType<typeof roomPlanLinks>;
  /** Сессия работает: только тогда пункт `in_progress` крутится. */
  working: boolean;
  /** Сессия закончила с итогом `done`. */
  finished: boolean;
  onOpenRoom: (roomId: string) => void;
}): JSX.Element {
  const summary = plan === null ? null : planSummary(plan);
  return (
    <section
      className="flex min-w-0 flex-col gap-2 border-b border-border pb-3"
      aria-label={S.agentsPanel.plan}
    >
      <h3 className="text-sm font-medium">
        {plan === null || plan.items.length === 0 || plan.partial || summary === null
          ? S.agentsPanel.plan
          : `${S.agentsPanel.plan} · ${summary.done}/${summary.total}`}
      </h3>
      {!working && finished && summary !== null && summary.done < summary.total ? (
        <p className="text-xs text-muted-foreground">{S.agentsPanel.planUnfinished}</p>
      ) : null}
      {plan?.partial ? (
        <p className="text-xs text-muted-foreground">{S.agentsPanel.planIncomplete}</p>
      ) : null}
      <PlanRoomLinks links={links} onOpenRoom={onOpenRoom} />
      {plan === null || plan.items.length === 0 ? (
        <p className="text-xs text-muted-foreground">{S.agentsPanel.noPlan}</p>
      ) : null}
      {plan?.explanation ? (
        <p className="whitespace-pre-wrap text-sm text-muted-foreground">{plan.explanation}</p>
      ) : null}
      <PlanSteps items={plan?.items ?? []} working={working} />
      {plan != null && plan.omitted > 0 ? (
        <p className="text-xs text-muted-foreground">{S.agentsPanel.planMore(plan.omitted)}</p>
      ) : null}
    </section>
  );
}
