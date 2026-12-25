/** Выбор агента кнопками: общий для «Delegate…» и формы новой задачи. */
import { Check } from 'lucide-react';
import type { AgentSummary } from '@parley/protocol';
import { S } from '../../shared/strings.js';
import { AgentAvatar } from '../parley-agents/AgentAvatar.js';
import { Button } from '../ui/button.js';

export function AgentChoiceList({ agents, selected, disabled = false, detail, onSelect }: {
  agents: readonly AgentSummary[];
  selected: string;
  disabled?: boolean;
  /** Подпись под именем: вендор агента. */
  detail?: (agent: AgentSummary) => string | undefined;
  onSelect(agent: AgentSummary): void;
}): JSX.Element {
  const label = S.board.dispatch.yourAgents;
  return (
    <div role="group" aria-label={label} className="flex min-w-0 flex-col gap-1">
      <span className="text-xs font-medium text-muted-foreground">{label}</span>
      {agents.map(item => (
        <Button key={item.id} type="button" size="sm" variant="outline" disabled={disabled}
          aria-pressed={selected === item.id} onClick={() => onSelect(item)}
          className={`justify-start gap-2 font-sans font-normal ${selected === item.id ? 'border-primary bg-accent ring-2 ring-primary' : ''}`}>
          <AgentAvatar agent={item} size="xs" />
          <span className="min-w-0 flex-1 truncate text-left">{item.name}{detail?.(item) !== undefined && <span className="text-xs opacity-70"> · {detail(item)}</span>}</span>
          <span className="shrink-0 text-xs">{S.parleyAgents.modes[item.mode]}</span>
          {selected === item.id && <Check className="size-4 shrink-0 text-primary" aria-hidden="true" />}
        </Button>
      ))}
    </div>
  );
}
