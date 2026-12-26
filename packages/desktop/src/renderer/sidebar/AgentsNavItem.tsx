/**
 * Пункт Agents в навигации сайдбара: открывает вкладку своих агентов; без метода `agents.list` у хоста строки нет.
 * Справа — идущие записи и ожидания (включая паузы сторожа); ноль — бейджа нет. Отдельный бейдж — число предложений, ждущих решения.
 */

import { Bot } from 'lucide-react';
import { S } from '../../shared/strings.js';
import { useHostSupports } from '../lib/capabilities.js';
import { useParleyAgentsStore } from '../parley-agents/agents-store.js';
import { agentNavCounts } from '../parley-agents/schedule-text.js';
import { badgeVariants } from '../ui/badge.js';

export function AgentsNavItem({ onOpen, className }: { onOpen(): void; className: string }): JSX.Element | null {
  const supported = useHostSupports('agents.list');
  const schedulesSupported = useHostSupports('agents.schedules');
  const activitySupported = useHostSupports('agents.activity');
  const schedules = useParleyAgentsStore(s => s.schedules);
  const counters = useParleyAgentsStore(s => s.activity?.counters);
  const proposals = useParleyAgentsStore(s => s.proposals.length + s.changes.filter(row => row.state === 'proposed').length);
  const { running, waits } = agentNavCounts(schedulesSupported ? schedules : [], activitySupported ? counters : undefined);
  const A = S.parleyAgents;
  if (!supported) return null;
  return (
    <button type="button" onClick={onOpen} className={className}>
      <Bot className="size-3.5 shrink-0" aria-hidden="true" />
      <span className="flex-1 text-left">{A.title}</span>
      {/* Бейдж — `span`, а не `Badge`: тот рисует `div`, а в кнопке допустим только поток фраз. */}
      {running > 0 && (
        <span className={badgeVariants({ variant: 'accent-2' })} data-agents-running={running} aria-label={A.activityCounts.running(running)}>
          {running}
        </span>
      )}
      {proposals > 0 && (
        <span className={badgeVariants({ variant: 'accent' })} data-agents-proposals={proposals} aria-label={A.proposals.waiting(proposals)}>
          {proposals}
        </span>
      )}
      {waits > 0 && (
        <span className={badgeVariants({ variant: 'accent' })} data-agents-waiting={waits} aria-label={activitySupported ? A.activityCounts.waits(waits) : A.schedules.waiting(waits)}>
          {waits}
        </span>
      )}
    </button>
  );
}
