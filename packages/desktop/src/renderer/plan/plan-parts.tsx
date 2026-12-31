/**
 * Общие куски панели плана (`PlanPanel.tsx`) и плана во вкладке «Субагенты» (`PlanSection.tsx`): пункты плана комнаты,
 * назначенные сессии, и список шагов.
 */

import { useEffect, useState } from 'react';
import { CheckCircle2, Circle, LoaderCircle } from 'lucide-react';
import type { AgentPlanItem } from '@parley/core/agent-plan';
import { S } from '../../shared/strings.js';
import { RoomMarkdown } from '../components/rooms/RoomMarkdown.js';
import { getHostClient } from '../host-client.js';
import type { roomPlanLinks } from './plan-links.js';

export function PlanRoomLinks({ links, onOpenRoom }: { links: ReturnType<typeof roomPlanLinks>; onOpenRoom: (roomId: string) => void }): JSX.Element {
  return (
    <>
      {links.map((link) => (
        <button
          key={`${link.planId}:${link.itemId}`}
          type="button"
          title={link.scope}
          onClick={() => onOpenRoom(link.roomId)}
          className="text-left text-xs text-primary hover:underline"
        >{`${link.planId} · item ${link.itemId}: ${link.title}`}</button>
      ))}
    </>
  );
}

export function PlanSteps({ items, working }: { items: readonly AgentPlanItem[]; working: boolean }): JSX.Element {
  return (
    <ol className="flex min-w-0 flex-col">
      {items.map((item, index) => (
        <PlanStep key={item.id ?? index} item={item} working={working} />
      ))}
    </ol>
  );
}

/** Шаг на общей вертикальной нитке: отрезки до и после значка, у первого и последнего — только один. */
function PlanStep({ item, working }: { item: AgentPlanItem; working: boolean }): JSX.Element {
  const [open, setOpen] = useState(item.status === 'in_progress');
  useEffect(() => {
    if (item.status === 'in_progress') setOpen(true);
  }, [item.status]);
  const spins = working && item.status === 'in_progress';
  const Icon = item.status === 'completed' ? CheckCircle2 : spins ? LoaderCircle : Circle;
  const tone = item.status === 'completed' ? 'text-status-success-text' : item.status === 'in_progress' ? 'text-accent-600' : 'text-muted-foreground';
  const word = item.status === 'completed' ? S.planPanel.stepDone : item.status === 'in_progress' ? S.planPanel.stepRunning : S.planPanel.stepAhead;
  const title = <span className={`min-w-0 break-words${item.status === 'in_progress' ? ' font-semibold' : ''}`}>{item.subject}</span>;
  return (
    <li className="relative min-w-0 py-1 pl-6 text-sm before:absolute before:left-[7px] before:top-0 before:h-1.5 before:border-l before:border-border after:absolute after:bottom-0 after:left-[7px] after:top-[22px] after:border-l after:border-border first:before:hidden last:after:hidden">
      <Icon className={`absolute left-0 top-1.5 size-3.5 ${tone}${spins ? ' animate-spin motion-reduce:animate-none' : ''}`} aria-hidden="true" />
      {item.description ? (
        <button type="button" aria-expanded={open} onClick={() => setOpen(!open)} className="flex w-full text-left">
          {title}
        </button>
      ) : (
        <div className="flex">{title}</div>
      )}
      <span className="sr-only">{word}</span>
      {item.description && open ? (
        <div className="mt-1 min-w-0 break-words text-muted-foreground">
          <RoomMarkdown text={item.description} labelOf={() => null} onOpenExternal={(url) => void getHostClient().app.openExternal(url)} />
        </div>
      ) : null}
    </li>
  );
}
