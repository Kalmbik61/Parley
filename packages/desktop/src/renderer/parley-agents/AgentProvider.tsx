import type { ScheduleView } from '@parley/protocol';
import { S } from '../../shared/strings.js';
import { AgentIcon } from '../components/AgentIcon.js';
import { useParleyAgentsStore } from './agents-store.js';
import { useProvidersStore } from '../store/providers.js';
import { Tooltip, TooltipContent, TooltipTrigger } from '../ui/tooltip.js';

/**
 * Модель запуска расписания — по правилу хоста (`agentModel` core): своя у расписания, иначе модель агента того же
 * провайдера, иначе не названа.
 */
export function useScheduleModel(schedule: Pick<ScheduleView, 'agent' | 'provider' | 'model'>): string | null | undefined {
  const inherited = useParleyAgentsStore(s => s.agents.find(row => row.stem === schedule.agent && row.provider === schedule.provider)?.model);
  return schedule.model ?? inherited;
}

/** Вендор и модель словами: «Claude · Haiku»; модель не названа — только вендор. */
export function useAgentProviderText(provider: string | undefined, model: string | null | undefined): { label: string; text: string } {
  const row = useProvidersStore(s => s.providers.find(entry => entry.id === provider));
  const name = row?.label;
  const word = row?.models?.find(entry => entry.id === model)?.label ?? model;
  const label = name ?? (provider || S.parleyAgents.providerDefault);
  return { label, text: word ? `${label} · ${word}` : label };
}

/** Те же слова без значка и подсказки — для строк, которые сами кнопки. */
export function AgentProviderWords({ provider, model }: { provider: string | undefined; model?: string | null | undefined }): JSX.Element {
  return <span className="min-w-0 truncate" data-agent-provider-text="">{useAgentProviderText(provider, model).text}</span>;
}

export function AgentProvider({ provider, model }: { provider: string | undefined; model?: string | null | undefined }): JSX.Element {
  const { label, text } = useAgentProviderText(provider, model);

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
      <span className="min-w-0 [overflow-wrap:anywhere]" data-agent-provider-text="">{text}</span>
    </span>
  );
}
