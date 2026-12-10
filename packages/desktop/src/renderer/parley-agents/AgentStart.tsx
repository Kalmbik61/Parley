/** Экран начала создания агента: описание, пример или пустой черновик. */
import { useId, useState } from 'react';
import { ArrowLeft, Sparkles } from 'lucide-react';
import { toast } from 'sonner';
import { PARLEY_AGENT_BUILDER_TASK, PARLEY_AGENT_TEMPLATES } from '@parley/core/parley-agent-templates';
import type { ParleyBridge } from '../../shared/bridge.js';
import { S } from '../../shared/strings.js';
import { applyFocusTarget, buildFocusTargetDeps } from '../attention/focus-target.js';
import { Button } from '../ui/button.js';
import { Textarea } from '../ui/textarea.js';
import type { AgentInitialDraft } from './agent-draft.js';
import { useParleyAgentsStore } from './agents-store.js';
import { RunTargetFields, useRunTarget } from './RunTargetFields.js';
import { useRunWorkspace } from './RunWorkspaceField.js';
import { hostSentence } from './run-text.js';

export interface AgentStartProps {
  /** Без методов создания сессии и чтения предложений показываем только остальные пути. */
  builderBridge?: ParleyBridge | undefined;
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

const BLANK_DRAFT: AgentInitialDraft = { name: '', description: '', tools: [], instructions: '' };
const ICON_BUTTON = 'shrink-0 rounded-full p-1 text-muted-foreground outline-none transition-colors hover:bg-foreground/8 focus-visible:ring-2 focus-visible:ring-ring';

export function AgentStart({ builderBridge, onBack, onSelect }: AgentStartProps): JSX.Element {
  const modesReady = useParleyAgentsStore((s) => s.modesReady);
  const templates = PARLEY_AGENT_TEMPLATES.filter((template) => modesReady.includes(template.mode));
  const A = S.parleyAgents;

  return (
    <div className="flex h-full min-h-0 flex-col gap-2 p-2" data-agent-start>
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
      <div className="scrollbar-sleek flex min-h-0 flex-1 flex-col gap-3 overflow-y-auto">
        {builderBridge !== undefined && <DescribeAgent bridge={builderBridge} />}
        <section className="flex min-w-0 flex-col gap-1.5">
          <h3 className="font-heading text-base">{A.agentStart.templatesTitle}</h3>
          <div className="grid grid-cols-1 min-[600px]:grid-cols-2 gap-2">
            {templates.map((template) => (
              <button
                key={template.id}
                type="button"
                className="flex items-start gap-2 rounded-2xl border border-border bg-card p-2 text-start hover:bg-accent focus-visible:ring-2 focus-visible:ring-ring"
                onClick={() => onSelect(templateDraft(template))}
                data-template={template.id}
              >
                <span
                  className="flex h-8 w-8 shrink-0 items-center justify-center rounded-lg text-xs font-semibold text-white"
                  style={{ backgroundColor: `var(--agent-colour-${COLOR_INDEX[template.color]})` }}
                  aria-hidden
                  data-template-avatar
                >
                  {initials(template.name)}
                </span>
                <div className="flex min-w-0 flex-1 flex-col gap-0.5">
                  <span className="font-medium">{template.name}</span>
                  <span className="line-clamp-2 text-xs text-muted-foreground">{template.description}</span>
                  <span className="self-start rounded-full bg-muted px-2 py-0.5 text-xs text-muted-foreground">
                    {A.modes[template.mode]}
                  </span>
                </div>
              </button>
            ))}
          </div>
        </section>
        <div className="flex min-w-0 flex-wrap items-center gap-2">
          <button
            type="button"
            className="shrink-0 rounded-full border border-border px-3 py-1 text-sm font-medium hover:bg-accent focus-visible:ring-2 focus-visible:ring-ring"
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

const DESCRIPTION_LIMIT = 2000;

function DescribeAgent({ bridge }: { bridge: ParleyBridge }): JSX.Element {
  const A = S.parleyAgents.agentStart;
  const descriptionId = useId();
  const [description, setDescription] = useState('');
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const builder = useParleyAgentsStore(s => s.builder);
  const target = useRunTarget(bridge, undefined, { kind: 'builder' });
  const { workspace, workspaceField, creating } = useRunWorkspace(bridge, target.project, pending);
  const busy = creating || pending || builder?.status === 'waiting';
  const words = description.trim();

  const start = async (): Promise<void> => {
    if (busy || workspace === null || target.provider === null || words === '' || description.length > DESCRIPTION_LIMIT) return;
    setPending(true); setError(null);
    try {
      const { ref } = await bridge.call('sessions.create', {
        projectPath: workspace.projectPath,
        workId: workspace.id,
        provider: target.provider,
        label: 'Agent builder',
        task: `${PARLEY_AGENT_BUILDER_TASK}

Human's description:
${words}`,
        parent: null,
      });
      useParleyAgentsStore.getState().watchBuilder(bridge, ref);
    } catch (err: unknown) {
      setError(hostSentence(err, A.startFailed));
    } finally {
      setPending(false);
    }
  };

  const openSession = (): void => {
    if (builder !== null && !applyFocusTarget({ kind: 'session', ref: builder.ref }, buildFocusTargetDeps())) {
      toast(S.notifications.targetGone);
    }
  };

  return (
    <section className="flex min-w-0 flex-col gap-2 rounded-2xl border border-border bg-card p-3">
      <h3 className="flex items-center gap-1.5 font-heading text-base"><Sparkles aria-hidden size={16} />{A.describe}</h3>
      <p className="text-sm text-muted-foreground">{A.describeHint}</p>
      {builder?.status !== 'waiting' && (
        <>
          <label className="sr-only" htmlFor={descriptionId}>{A.description}</label>
          <Textarea id={descriptionId} className="min-h-[150px]" value={description} maxLength={DESCRIPTION_LIMIT}
            disabled={busy} onChange={event => setDescription(event.target.value)} />
          <div className="grid grid-cols-1 gap-2 min-[600px]:grid-cols-3">
            <RunTargetFields target={target} workspace={workspaceField} busy={busy} />
          </div>
          <div className="flex flex-wrap items-center gap-2">
            <Button type="button" size="sm" disabled={busy || words === '' || description.length > DESCRIPTION_LIMIT || workspace === null || target.provider === null}
              onClick={() => void start()}>{pending ? A.starting : A.write}</Button>
            <span className="text-xs text-muted-foreground">{A.writeHint}</span>
          </div>
        </>
      )}
      {error !== null && <p role="alert" className="break-words text-xs text-destructive">{error}</p>}
      {builder !== null && (
        <div className="flex flex-wrap items-center gap-2">
          <p role="status" className="text-sm">{builder.status === 'missing' ? A.missing : A.waiting}</p>
          <Button type="button" size="sm" variant="outline" onClick={openSession}>{A.openSession}</Button>
        </div>
      )}
    </section>
  );
}
