/** Экран начала создания агента: описание, пример или пустой черновик. */
import { useId, useState } from 'react';
import { ArrowLeft, Sparkles } from 'lucide-react';
import { PARLEY_AGENT_TEMPLATES } from '@parley/core/parley-agent-templates';
import { GROK_CHAT_FEATURE, GROK_SHARED_TERMINAL_FEATURE, KIMI_NATIVE_TERMINAL_FEATURE, KIMI_SHARED_TERMINAL_FEATURE, type AgentMode } from '@parley/protocol';
import type { ParleyBridge } from '../../shared/bridge.js';
import { S } from '../../shared/strings.js';
import { useHostStore } from '../store/host.js';
import { Button } from '../ui/button.js';
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '../ui/select.js';
import { Textarea } from '../ui/textarea.js';
import type { AgentInitialDraft } from './agent-draft.js';
import { AGENT_COLOR_VARS } from './AgentAvatar.js';
import { useParleyAgentsStore } from './agents-store.js';
import { BuilderPanel } from './BuilderPanel.js';
import { FIT_LIST, RunTargetFields, useRunTarget } from './RunTargetFields.js';
import { useRunWorkspace } from './RunWorkspaceField.js';

export interface AgentStartProps {
  /** Без методов создания сессии и чтения предложений показываем только остальные пути. */
  builderBridge?: ParleyBridge | undefined;
  /** Экран виден человеку (работа активна). */
  active?: boolean;
  onBack: () => void;
  onSelect: (initial: AgentInitialDraft) => void;
}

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

export function AgentStart({ builderBridge, active = true, onBack, onSelect }: AgentStartProps): JSX.Element {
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
        {builderBridge !== undefined && <DescribeAgent bridge={builderBridge} active={active} />}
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
                  style={{ backgroundColor: AGENT_COLOR_VARS[template.color] }}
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
            // Новый агент по умолчанию — обычная сессия любого вендора.
            onClick={() => onSelect(modesReady.includes('session') ? { ...BLANK_DRAFT, mode: 'session' } : BLANK_DRAFT)}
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
const MODES: AgentMode[] = ['reads', 'session', 'own'];

/** Kimi и Grok на хосте без общего терминала ведут разговор без PTY: показывать вместо него нечего. */
function hasTerminal(provider: string, features: readonly string[]): boolean {
  if (provider === 'kimi') return features.includes(KIMI_SHARED_TERMINAL_FEATURE) || !features.includes(KIMI_NATIVE_TERMINAL_FEATURE);
  if (provider === 'grok') return features.includes(GROK_SHARED_TERMINAL_FEATURE) || !features.includes(GROK_CHAT_FEATURE);
  return true;
}

function DescribeAgent({ bridge, active }: { bridge: ParleyBridge; active: boolean }): JSX.Element {
  const A = S.parleyAgents.agentStart;
  const descriptionId = useId();
  const [description, setDescription] = useState('');
  const [chosenMode, setMode] = useState<AgentMode>('reads');
  const modesReady = useParleyAgentsStore(s => s.modesReady);
  const builder = useParleyAgentsStore(s => s.builder);
  const hostStatus = useHostStore(s => s.status);
  const target = useRunTarget(bridge, undefined, { kind: 'builder' });
  const { workspace, workspaceField, creating } = useRunWorkspace(bridge, target.project, builder !== null);
  const mode = modesReady.includes(chosenMode) ? chosenMode : modesReady[0] ?? 'reads';
  const words = description.trim();
  const blocked = creating || words === '' || description.length > DESCRIPTION_LIMIT || workspace === null || target.provider === null;

  const start = (): void => {
    if (blocked || workspace === null || target.provider === null) return;
    const features = hostStatus.state === 'connected' ? hostStatus.features ?? [] : [];
    void useParleyAgentsStore.getState().startBuilder(bridge, {
      words, mode, provider: target.provider, terminal: hasTerminal(target.provider, features),
      projectPath: workspace.projectPath, workId: workspace.id,
    });
  };

  /** Форма с тем, что человек уже написал; прежняя сессия становится обычной. */
  const tryAgain = (): void => {
    if (builder === null) return;
    setDescription(builder.words);
    setMode(builder.mode);
    target.setProvider(builder.provider);
    useParleyAgentsStore.getState().clearBuilder();
  };

  return (
    <section className="flex min-w-0 flex-col gap-2 rounded-2xl border border-border bg-card p-3">
      <h3 className="flex items-center gap-1.5 font-heading text-base"><Sparkles aria-hidden size={16} />{A.describe}</h3>
      {builder !== null ? <BuilderPanel bridge={bridge} builder={builder} visible={active} onTryAgain={tryAgain} /> : (
        <>
          <p className="text-sm text-muted-foreground">{A.describeHint}</p>
          <label className="sr-only" htmlFor={descriptionId}>{A.description}</label>
          <Textarea id={descriptionId} className="min-h-[150px]" value={description} maxLength={DESCRIPTION_LIMIT}
            disabled={creating} onChange={event => setDescription(event.target.value)} />
          <div className="grid grid-cols-1 gap-2 min-[600px]:grid-cols-3">
            <RunTargetFields target={target} workspace={workspaceField} busy={creating} />
            {modesReady.length > 1 && (
              <div className="flex min-w-0 flex-col gap-1 min-[600px]:col-span-2">
                <span className="text-xs text-muted-foreground">{S.parleyAgents.form.mode}</span>
                <Select value={mode} disabled={creating} onValueChange={value => setMode(value as AgentMode)}>
                  <SelectTrigger aria-label={S.parleyAgents.form.mode} className="min-w-0 max-w-full"><SelectValue /></SelectTrigger>
                  <SelectContent className={FIT_LIST} collisionPadding={8}>
                    {MODES.filter(item => modesReady.includes(item)).map(item => <SelectItem key={item} value={item}>{S.parleyAgents.modes[item]}</SelectItem>)}
                  </SelectContent>
                </Select>
              </div>
            )}
          </div>
          <div className="flex flex-wrap items-center gap-2">
            <Button type="button" size="sm" disabled={blocked} onClick={start}>{A.write}</Button>
            <span className="text-xs text-muted-foreground">{A.writeHint}</span>
          </div>
        </>
      )}
    </section>
  );
}
