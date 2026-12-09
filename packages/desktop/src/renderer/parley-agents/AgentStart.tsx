/** Экран начала создания агента: выбор примера или пустого черновика. */
import { ArrowLeft } from 'lucide-react';
import { PARLEY_AGENT_TEMPLATES } from '@parley/core/parley-agent-templates';
import { S } from '../../shared/strings.js';
import type { AgentInitialDraft } from './agent-draft.js';
import { useParleyAgentsStore } from './agents-store.js';

export interface AgentStartProps {
  onBack: () => void;
  onSelect: (initial: AgentInitialDraft) => void;
}

const COLOR_INDEX = {
  clay: 0,
  olive: 1,
  slate: 2,
  plum: 3,
  ochre: 4,
  teal: 5,
} as const;

function initials(name: string): string {
  const parts = name.trim().split(/\s+/).filter(Boolean);
  if (parts.length === 0) return '';
  const first = parts[0]!;
  if (parts.length === 1) return first.slice(0, 2).toUpperCase();
  return (first.charAt(0) + parts[1]!.charAt(0)).toUpperCase();
}

function templateDraft(template: (typeof PARLEY_AGENT_TEMPLATES)[number]): AgentInitialDraft {
  return {
    name: template.name,
    description: template.description,
    mode: template.mode,
    color: template.color,
    tools: [...template.tools],
    instructions: template.instructions,
  };
}

const BLANK_DRAFT: AgentInitialDraft = { stem: '', name: '', description: '', tools: [], instructions: '' };
const ICON_BUTTON = 'shrink-0 rounded-full p-1 text-muted-foreground outline-none transition-colors hover:bg-foreground/8 focus-visible:ring-2 focus-visible:ring-ring';

export function AgentStart({ onBack, onSelect }: AgentStartProps): JSX.Element {
  const modesReady = useParleyAgentsStore((s) => s.modesReady);
  const templates = PARLEY_AGENT_TEMPLATES.filter((template) => modesReady.includes(template.mode));
  const A = S.parleyAgents;

  return (
    <div className="flex h-full min-h-0 flex-col gap-3 p-(--space-3)" data-agent-start>
      <div className="flex min-w-0 flex-wrap items-center gap-2">
        <button
          type="button"
          className={ICON_BUTTON}
          aria-label={A.agentStart.back}
          title={A.agentStart.back}
          onClick={onBack}
          data-agent-start-back
        >
          <ArrowLeft aria-hidden size={18} />
        </button>
        <h2 className="shrink-0 font-heading text-lg">{A.newAgent}</h2>
        <span className="min-w-0 text-sm text-muted-foreground">{A.agentStart.subtitle}</span>
      </div>
      <div className="scrollbar-sleek flex min-h-0 flex-1 flex-col gap-4 overflow-y-auto">
        <section className="flex min-w-0 flex-col gap-2">
          <h3 className="font-heading text-base">{A.agentStart.templatesTitle}</h3>
          <div className="grid grid-cols-1 min-[600px]:grid-cols-2 gap-3">
            {templates.map((template) => (
              <button
                key={template.id}
                type="button"
                className="flex items-start gap-3 rounded-2xl border border-border bg-card p-3 text-start hover:bg-accent focus-visible:ring-2 focus-visible:ring-ring"
                onClick={() => onSelect(templateDraft(template))}
                data-template={template.id}
              >
                <span
                  className="flex h-10 w-10 shrink-0 items-center justify-center rounded-xl text-sm font-semibold text-white"
                  style={{ backgroundColor: `var(--agent-colour-${COLOR_INDEX[template.color]})` }}
                  aria-hidden
                  data-template-avatar
                >
                  {initials(template.name)}
                </span>
                <div className="flex min-w-0 flex-1 flex-col gap-1">
                  <span className="font-medium">{template.name}</span>
                  <span className="text-sm text-muted-foreground">{template.description}</span>
                  <span className="self-start rounded-full bg-muted px-2 py-0.5 text-xs text-muted-foreground">
                    {A.modes[template.mode]}
                  </span>
                </div>
              </button>
            ))}
          </div>
        </section>
        <div className="flex min-w-0 flex-wrap items-center gap-3">
          <button
            type="button"
            className="shrink-0 rounded-full border border-border px-4 py-1.5 text-sm font-medium hover:bg-accent focus-visible:ring-2 focus-visible:ring-ring"
            onClick={() => onSelect(BLANK_DRAFT)}
            data-blank-agent
          >
            {A.agentStart.blankAgent}
          </button>
          <span className="text-sm text-muted-foreground">{A.agentStart.blankHint}</span>
        </div>
      </div>
    </div>
  );
}
