/** Пункт Agents в навигации сайдбара: открывает вкладку своих агентов; без метода `agents.list` у хоста строки нет. */

import { Bot } from 'lucide-react';
import { S } from '../../shared/strings.js';
import { useHostSupports } from '../lib/capabilities.js';

export function AgentsNavItem({ onOpen, className }: { onOpen(): void; className: string }): JSX.Element | null {
  const supported = useHostSupports('agents.list');
  if (!supported) return null;
  return (
    <button type="button" onClick={onOpen} className={className}>
      <Bot className="size-3.5 shrink-0" aria-hidden="true" />
      <span className="flex-1 text-left">{S.parleyAgents.title}</span>
    </button>
  );
}
