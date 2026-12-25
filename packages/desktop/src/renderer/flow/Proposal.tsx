/**
 * «Как команда поняла задачу» (этап 7.6а): предложение до Start. Компонент управляемый — правку отдаёт вызывающему
 * (`onChange`), а тот хранит её с версией. Без колбэка правки или кнопки нет.
 */
import { useState } from 'react';
import { X } from 'lucide-react';
import type { AgentSummary } from '@parley/protocol';
import { S } from '../../shared/strings.js';
import { Button } from '../ui/button.js';

export type ProposalStageKind = 'develop' | 'test' | 'review';
const STAGES: readonly ProposalStageKind[] = ['develop', 'test', 'review'];

export interface ProposalStage {
  stage: ProposalStageKind;
  /** ID агента. */
  agent: string;
  namedByHuman: boolean;
}

export interface ProposalView {
  route: 'change' | 'analysis';
  criteria: { text: string; author: 'human' | 'team' }[];
  stages: ProposalStage[];
  /** «Why this way». */
  why: string[];
}

export interface ProposalAgent extends Pick<AgentSummary, 'id' | 'name'> {
  model: string;
  vendor: string;
  /** `ask` — спрашивает разрешение, `auto` — нет. */
  permission: 'ask' | 'auto';
}

export interface ProposalProps {
  proposal: ProposalView;
  agents: readonly ProposalAgent[];
  /** Предложение изменили в другом окне, пока его правили здесь. */
  conflict?: boolean | undefined;
  onChange?: ((next: ProposalView) => void) | undefined;
  onStart?: (() => void) | undefined;
  onDismiss?: (() => void) | undefined;
}

export function Proposal({ proposal, agents, conflict = false, onChange, onStart, onDismiss }: ProposalProps): JSX.Element {
  const P = S.flow.proposal;
  const [added, setAdded] = useState('');
  const editable = onChange !== undefined;
  const change = (next: Partial<ProposalView>): void => onChange?.({ ...proposal, ...next });
  const stageOf = (kind: ProposalStageKind) => proposal.stages.find(item => item.stage === kind);
  const setStage = (kind: ProposalStageKind, next: ProposalStage | null): void => change({
    stages: STAGES.flatMap(item => (item === kind ? (next === null ? [] : [next]) : stageOf(item) ?? [])),
  });
  const addCriterion = (): void => {
    const text = added.trim();
    if (text === '') return;
    change({ criteria: [...proposal.criteria, { text, author: 'human' }] });
    setAdded('');
  };
  const checked = stageOf('test') !== undefined || stageOf('review') !== undefined;
  const blocked = proposal.criteria.length === 0 ? P.needsCriteria
    : proposal.stages.some(item => !agents.some(agent => agent.id === item.agent)) ? P.needsAgent
      : null;

  return (
    <section aria-label={P.title} className="flex min-w-0 flex-col gap-3 rounded-2xl border border-primary bg-card p-3" data-proposal>
      <h3 className="m-0 flex flex-wrap items-baseline gap-2 text-sm font-semibold">{P.title}<span className="text-xs font-normal text-muted-foreground">{P.idle}</span></h3>
      {conflict && <p role="alert" className="m-0 text-xs text-destructive">{P.conflict}</p>}

      <div className="flex min-w-0 flex-col gap-1">
        <span className="text-xs font-medium text-muted-foreground">{P.route}</span>
        <div className="flex flex-wrap gap-1.5" role="group" aria-label={P.route}>
          <Button type="button" size="sm" variant="default" aria-pressed>{P.change}</Button>
          <Button type="button" size="sm" variant="outline" aria-pressed={false} disabled>{P.analysis}</Button>
        </div>
        <p className="m-0 text-xs text-muted-foreground">{P.routeNote}</p>
      </div>

      <div className="flex min-w-0 flex-col gap-1">
        <span className="text-xs font-medium text-muted-foreground">{P.criteria}</span>
        <ul className="m-0 flex min-w-0 list-none flex-col p-0">
          {proposal.criteria.map((criterion, index) => (
            <li key={`${index}:${criterion.text}`} className="flex min-w-0 items-start gap-2 border-t border-border py-1.5 text-sm">
              <span className="min-w-0 flex-1 [overflow-wrap:anywhere]">{criterion.text}</span>
              <span className="shrink-0 text-xs text-muted-foreground">{P.from[criterion.author]}</span>
              {editable && (
                <button type="button" aria-label={P.remove(criterion.text)} className="shrink-0 rounded-full p-0.5 text-muted-foreground hover:bg-accent"
                  onClick={() => change({ criteria: proposal.criteria.filter((_, i) => i !== index) })}><X className="size-3.5" aria-hidden /></button>
              )}
            </li>
          ))}
        </ul>
        {editable && (
          <form className="flex min-w-0 gap-1.5" onSubmit={event => { event.preventDefault(); addCriterion(); }}>
            <input value={added} aria-label={P.addPlaceholder} placeholder={P.addPlaceholder} onChange={event => setAdded(event.target.value)}
              className="h-8 min-w-0 flex-1 rounded-full border border-input bg-transparent px-3 text-sm" />
            <Button type="submit" size="sm" variant="outline" disabled={added.trim() === ''}>{P.add}</Button>
          </form>
        )}
      </div>

      <div className="flex min-w-0 flex-col gap-1">
        <span className="text-xs font-medium text-muted-foreground">{P.who}</span>
        <ol className="m-0 flex min-w-0 list-none flex-col p-0">
          {STAGES.map(kind => {
            const stage = stageOf(kind);
            const agent = agents.find(item => item.id === stage?.agent);
            return (
              <li key={kind} data-stage={kind} className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1 border-t border-border py-1.5 text-sm">
                <span className="flex w-24 shrink-0 items-center gap-1.5">
                  {editable && kind !== 'develop' && (
                    <input type="checkbox" aria-label={P.include(P.stage[kind])} checked={stage !== undefined}
                      onChange={event => setStage(kind, event.target.checked && agents[0] ? { stage: kind, agent: agents[0].id, namedByHuman: false } : null)} />
                  )}
                  {P.stage[kind]}
                </span>
                {stage === undefined ? <span className="min-w-0 text-muted-foreground">{P.skipped}</span> : (
                  <span className="flex min-w-0 flex-1 flex-wrap items-center gap-x-2">
                    {editable ? (
                      <select aria-label={P.agentOf(P.stage[kind])} value={agent === undefined ? '' : stage.agent}
                        onChange={event => setStage(kind, { stage: kind, agent: event.target.value, namedByHuman: true })}
                        className="h-7 min-w-0 max-w-full rounded-md border bg-background px-1 text-sm">
                        {agent === undefined && <option value="" disabled>{P.pickAgent}</option>}
                        {agents.map(item => <option key={item.id} value={item.id}>{item.name}</option>)}
                      </select>
                    ) : <span className="min-w-0 truncate">{agent?.name ?? stage.agent}</span>}
                    {agent !== undefined && <span className="min-w-0 text-xs text-muted-foreground">{agent.vendor} · {agent.model} · {P.permission[agent.permission]}</span>}
                  </span>
                )}
              </li>
            );
          })}
          <li className="flex min-w-0 gap-2 border-t border-border py-1.5 text-sm"><span className="w-24 shrink-0">{P.acceptance}</span><span className="min-w-0 text-muted-foreground">{P.youAccept}</span></li>
        </ol>
        {!checked && <p className="m-0 text-xs text-muted-foreground">{P.notChecked}</p>}
      </div>

      {proposal.why.length > 0 && (
        <details>
          <summary className="cursor-pointer text-sm">{P.why}</summary>
          {proposal.why.map(line => <p key={line} className="m-0 mt-1 text-xs text-muted-foreground [overflow-wrap:anywhere]">{line}</p>)}
        </details>
      )}

      {onStart !== undefined && blocked !== null && <p className="m-0 text-xs text-destructive" data-start-reason>{blocked}</p>}
      <div className="flex flex-wrap gap-2">
        {onStart !== undefined && <Button type="button" size="sm" disabled={blocked !== null || conflict} data-proposal-start onClick={onStart}>{P.start}</Button>}
        {onDismiss !== undefined && <Button type="button" size="sm" variant="outline" onClick={onDismiss}>{P.dismiss}</Button>}
      </div>
    </section>
  );
}
