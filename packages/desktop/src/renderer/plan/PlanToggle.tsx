/**
 * Кнопка плана в шапке вида сессии, левее кнопки браузера: показывает и прячет панель плана справа от вида. Число
 * «сделано/всего» — только у полного непустого плана.
 */

import { ListChecks } from 'lucide-react';
import { refKey, type SessionRef } from '@parley/protocol';
import { planSummary } from '@parley/core/agent-plan';
import { S } from '../../shared/strings.js';
import { setPlanOpen } from '../layout/panels.js';
import { useLayoutStore } from '../layout/store.js';
import { workKey as workKeyOf } from '../lib/tree-order.js';
import { useActivityStore } from '../store/activity.js';
import { useWorksStore } from '../store/works.js';
import { Toggle } from '../ui/toggle.js';
import { NEEDS_YOU } from './TaskSteps.js';
import { usePlanSteps } from './use-plan-steps.js';

export function PlanToggle({ workKey, sessionRef }: { workKey: string; sessionRef: SessionRef }): JSX.Element {
  const { sessionId } = sessionRef;
  const open = useLayoutStore((state) => state.layouts[workKey]?.planPanels?.[sessionId]?.open === true);
  const plan = useActivityStore((state) => state.byRef[refKey(sessionRef)]?.metrics?.plan ?? null);
  const summary = plan === null || plan.partial || plan.items.length === 0 ? null : planSummary(plan);
  const entry = useWorksStore((state) => state.entries.find((item) => workKeyOf(item.projectPath, item.map.work.id) === workKey));
  const alert = usePlanSteps(entry, sessionId, plan)?.steps.some((step) => NEEDS_YOU.has(step.state)) === true;
  const progress = summary === null ? S.planPanel.title : S.planPanel.toggle(summary.done, summary.total);
  const label = alert ? `${progress}, ${S.planPanel.needsYou}` : progress;
  return (
    <Toggle
      size="xs"
      variant="outline"
      pressed={open}
      onPressedChange={(next) => useLayoutStore.getState().apply(workKey, (layout) => setPlanOpen(layout, sessionId, next))}
      aria-label={label}
      title={label}
      data-testid="plan-panel-toggle"
      className="relative shrink-0 gap-1"
    >
      <ListChecks className="size-3.5" aria-hidden="true" />
      {summary === null ? null : <span data-plan-count className="font-mono text-[11px] tabular-nums">{`${summary.done}/${summary.total}`}</span>}
      {alert ? <span data-testid="plan-alert" aria-hidden="true" className="absolute -right-0.5 -top-0.5 size-2 rounded-full bg-accent-600" /> : null}
    </Toggle>
  );
}
