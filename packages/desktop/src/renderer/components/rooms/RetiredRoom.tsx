/** Комната снятого режима Autonomous: карточка незакрытого плана в ленте и замена поля ввода. */
import { useState } from 'react';
import type { RoomPlan, WindowWorkEntry } from '@parley/core';
import type { ParleyBridge } from '../../../shared/bridge.js';
import { workKey } from '../../../shared/work-keys.js';
import { S } from '../../../shared/strings.js';
import { useNewTaskDrafts } from '../../flow/NewTask.js';
import { useHostSupports } from '../../lib/capabilities.js';
import { openBoard } from '../../parley-agents/open-board.js';
import { Button } from '../../ui/button.js';
import { usePlanRequest } from './PlanPanel.js';

export function RetiredPlanCard({ plan, entry, bridge }: { plan: RoomPlan; entry: WindowWorkEntry; bridge: ParleyBridge }): JSX.Element {
  const action = usePlanRequest([entry.projectPath, entry.map.work.id, plan.roomId, plan.id, plan.rev].join('\0'), bridge, entry.map.work.status);
  const canCreate = useHostSupports('tasks.create');
  const [confirming, setConfirming] = useState(false);
  const createTask = (): void => {
    useNewTaskDrafts.getState().request(entry.projectPath, plan.goal);
    openBoard({ projectPath: entry.projectPath, id: entry.map.work.id });
  };
  return (
    <section data-retired-plan="" className="max-w-[680px] space-y-2 rounded border p-4 text-sm">
      <h4>{S.plans.retiredPlan}</h4>
      {confirming ? <p>{S.plans.closeWarning}</p> : null}
      <div className="flex flex-wrap gap-2">
        {action.methods.has('plans.cancel') ? (
          <>
            <Button type="button" data-close-plan="" disabled={action.busy || action.succeeded} onClick={() => {
              if (!confirming) return setConfirming(true);
              // Закрыть можно и в архивном Workspace: иначе его сессии и копии остались бы навсегда.
              void action.run(() => bridge.call('plans.cancel', { projectPath: entry.projectPath, workId: entry.map.work.id, planId: plan.id, rev: plan.rev }), true);
            }}>{confirming ? S.plans.confirmClose : S.plans.closePlan}</Button>
            {confirming ? <Button type="button" variant="outline" disabled={action.busy} onClick={() => setConfirming(false)}>{S.common.cancel}</Button> : null}
          </>
        ) : <p>{S.plans.oldHost}</p>}
        {canCreate ? <Button type="button" variant="outline" data-create-task="" onClick={createTask}>{S.plans.createTask}</Button> : null}
      </div>
      {action.feedback ? <p role="status">{action.feedback}</p> : null}
    </section>
  );
}

export function RetiredRoomNote({ entry, roomId, bridge, canContinue }: { entry: WindowWorkEntry; roomId: string; bridge: ParleyBridge; canContinue: boolean }): JSX.Element {
  const action = usePlanRequest([workKey(entry.projectPath, entry.map.work.id), roomId].join('\0'), bridge, entry.map.work.status);
  return (
    <div data-room-retired-note="" className="flex shrink-0 flex-wrap items-center gap-3 border-t border-[color-mix(in_srgb,currentColor_12%,transparent)] px-9 py-3">
      <span className="min-w-0 flex-1 basis-48 text-sm text-muted-foreground">{S.plans.retiredNote}</span>
      {canContinue && action.canMutate && action.methods.has('rooms.setMode') ? (
        <Button type="button" variant="outline" data-continue-lightweight="" disabled={action.busy || action.succeeded} onClick={() => {
          void action.run(() => bridge.call('rooms.setMode', { projectPath: entry.projectPath, workId: entry.map.work.id, roomId, mode: 'free', reason: S.plans.retiredReason }));
        }}>{S.plans.continueLightweight}</Button>
      ) : null}
      {action.feedback ? <p role="status" className="basis-full text-sm">{action.feedback}</p> : null}
    </div>
  );
}
