import { S } from '../../shared/strings.js';
import { AgentIcon } from '../components/AgentIcon.js';
import { useProvidersStore } from '../store/providers.js';
import { Tooltip, TooltipContent, TooltipTrigger } from '../ui/tooltip.js';

export function AgentProvider({ provider, model }: { provider: string | undefined; model?: string | null }): JSX.Element {
  const name = useProvidersStore(s => s.providers.find(row => row.id === provider)?.label);
  const label = name ?? (provider || S.parleyAgents.providerDefault);

  return (
    <span className="inline-flex min-w-0 max-w-full items-center gap-1.5">
      <Tooltip>
        <TooltipTrigger asChild>
          <span role="img" aria-label={label} tabIndex={0}
            className="inline-flex shrink-0 rounded-sm p-0.5 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring">
            <AgentIcon provider={provider ?? ''} size={16} />
          </span>
        </TooltipTrigger>
        <TooltipContent className="max-w-64 [overflow-wrap:anywhere]">{label}</TooltipContent>
      </Tooltip>
      {model && <span className="min-w-0 [overflow-wrap:anywhere]">{model}</span>}
    </span>
  );
}
