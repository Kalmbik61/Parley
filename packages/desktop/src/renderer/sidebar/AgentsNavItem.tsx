/**
 * Пункт Agents в навигации сайдбара: открывает вкладку своих агентов; без метода `agents.list` у хоста строки нет.
 * Справа — число расписаний, которые стоят не по слову человека (бейдж, как у Board); ноль — бейджа нет.
 */

import { Bot } from 'lucide-react';
import { S } from '../../shared/strings.js';
import { useHostSupports } from '../lib/capabilities.js';
import { useParleyAgentsStore } from '../parley-agents/agents-store.js';
import { waitingCount } from '../parley-agents/schedule-text.js';
import { badgeVariants } from '../ui/badge.js';

export function AgentsNavItem({ onOpen, className }: { onOpen(): void; className: string }): JSX.Element | null {
  const supported = useHostSupports('agents.list');
  const schedulesSupported = useHostSupports('agents.schedules');
  const waiting = waitingCount(useParleyAgentsStore(s => s.schedules));
  if (!supported) return null;
  return (
    <button type="button" onClick={onOpen} className={className}>
      <Bot className="size-3.5 shrink-0" aria-hidden="true" />
      <span className="flex-1 text-left">{S.parleyAgents.title}</span>
      {/* Бейдж — `span`, а не `Badge`: тот рисует `div`, а в кнопке допустим только поток фраз. */}
      {schedulesSupported && waiting > 0 ? (
        <span className={badgeVariants({ variant: 'accent' })} data-agents-waiting={waiting} aria-label={S.parleyAgents.schedules.waiting(waiting)}>
          {waiting}
        </span>
      ) : null}
    </button>
  );
}
