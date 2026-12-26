/**
 * «Как команда поняла задачу» (этап 7.6а): предложение до Start. Компонент управляемый — правку отдаёт вызывающему
 * (`onChange`), а тот хранит её с версией. Без колбэка правки или кнопки нет.
 */
import { Chevron, SUMMARY } from './disclosure.js';
import { useEffect, useRef, useState } from 'react';
import { X } from 'lucide-react';
import type { FlowChangeStage, FlowPermissionMode, FlowProposalContent, FlowStage, FlowStagePlan } from '@parley/core';
import type { AgentSummary } from '@parley/protocol';
import { S } from '../../shared/strings.js';
import { Button } from '../ui/button.js';

const STAGES: readonly FlowChangeStage[] = ['plan', 'split', 'develop', 'test', 'review', 'report'];
/** Сколько агентов обсуждают вопрос: столько же допускает хост. */
const TALKERS = { min: 2, max: 3 };

export interface ProposalAgent extends Pick<AgentSummary, 'id' | 'name'> {
  model: string;
  vendor: string;
  /** `ask` — спрашивает разрешение, `auto` — нет. */
  permission: FlowPermissionMode;
}

export interface ProposalProps {
  proposal: FlowProposalContent;
  agents: readonly ProposalAgent[];
  /** Предложение изменили в другом окне, пока его правили здесь. */
  conflict?: boolean | undefined;
  onChange?: ((next: FlowProposalContent) => void) | undefined;
  onStart?: (() => void) | undefined;
  onDismiss?: (() => void) | undefined;
  /** Есть остановленный запуск: Start начнёт без сделанного, поэтому он второстепенный и спрашивает. */
  again?: boolean | undefined;
}

export function Proposal({ proposal, agents, conflict = false, onChange, onStart, onDismiss, again = false }: ProposalProps): JSX.Element {
  const P = S.flow.proposal;
  const [added, setAdded] = useState('');
  const [asking, setAsking] = useState(false);
  const editable = onChange !== undefined;
  // Снятый этап помнит прежнего агента: возврат галочки не подменяет его первым из списка.
  const removed = useRef<Partial<Record<FlowChangeStage, FlowStagePlan>>>({});
  // Команда другого маршрута: передумавший человек получает её обратно.
  const other = useRef<Pick<FlowProposalContent, 'route' | 'stages'> | null>(null);
  /** Участники обсуждения, которое человек убрал: вернёт их тем же флажком. */
  const quiet = useRef<FlowStagePlan[] | null>(null);
  // Крестик убранного критерия уносит с собой фокус: переводим на соседний или на поле добавления.
  const root = useRef<HTMLElement>(null);
  const focusAt = useRef<number | null>(null);
  useEffect(() => {
    const index = focusAt.current;
    if (index === null) return;
    focusAt.current = null;
    const buttons = root.current?.querySelectorAll<HTMLElement>('[data-remove-criterion]');
    (buttons?.[Math.min(index, buttons.length - 1)] ?? root.current?.querySelector<HTMLElement>('[data-add-criterion]'))?.focus();
  }, [proposal.criteria]);
  const change = (next: Partial<FlowProposalContent>): void => onChange?.({ ...proposal, ...next });
  const analysis = proposal.route === 'analysis';
  const talkers = proposal.stages.filter(item => item.stage === 'discuss');
  const rest = proposal.stages.filter(item => item.stage !== 'discuss');
  const stageOf = (kind: FlowStage) => proposal.stages.find(item => item.stage === kind);
  const setStage = (kind: FlowChangeStage, next: FlowStagePlan | null): void => change({
    stages: [...talkers, ...STAGES.flatMap(item => (item === kind ? (next === null ? [] : [next]) : stageOf(item) ?? []))],
  });
  const picked = (stage: FlowStage, agent: string): FlowStagePlan => ({ stage, agent, spares: [], why: '', namedByHuman: false });
  const setRoute = (route: 'change' | 'analysis'): void => {
    if ((route === 'analysis') === analysis) return;
    const first = proposal.stages[0]?.agent ?? agents[0]?.id ?? '';
    // Второе мнение лучше брать у другого вендора.
    const vendor = agents.find(agent => agent.id === first)?.vendor;
    const second = proposal.stages.find(item => item.agent !== first)?.agent ?? agents.find(agent => agent.vendor !== vendor)?.id ?? first;
    const next = other.current ?? { route, stages: route === 'analysis' ? (talkers.length > 0 ? talkers : [picked('discuss', first), picked('discuss', second)]) : [picked('develop', first), picked('test', second), picked('review', second)] };
    other.current = { route: proposal.route, stages: proposal.stages };
    change(next);
  };
  const setTalker = (at: number, next: FlowStagePlan | null): void => change({ stages: [...talkers.flatMap((item, index) => (index !== at ? [item] : next === null ? [] : [next])), ...rest] });
  const setDiscussed = (on: boolean): void => {
    if (!on) quiet.current = talkers;
    change(on ? { route: 'analysis-change', stages: [...quiet.current!, ...rest] } : { route: 'change', stages: rest });
  };
  const addCriterion = (): void => {
    const text = added.trim();
    if (text === '') return;
    change({ criteria: [...proposal.criteria, { text, author: 'human' }] });
    setAdded('');
  };
  const checked = stageOf('test') !== undefined || stageOf('review') !== undefined;
  const why = proposal.stages.map(item => item.why).filter(Boolean);
  const blocked = !analysis && proposal.criteria.length === 0 ? P.needsCriteria
    : proposal.stages.some(item => !agents.some(agent => agent.id === item.agent)) ? P.needsAgent
      : null;

  return (
    <section ref={root} aria-label={P.title} className="flex min-w-0 flex-col gap-3 rounded-2xl border border-primary bg-card p-3" data-proposal>
      <h3 className="m-0 flex flex-wrap items-baseline gap-2 text-sm font-semibold">{P.title}<span className="text-xs font-normal text-muted-foreground">{P.idle}</span></h3>
      {conflict && <p role="alert" className="m-0 text-xs text-destructive">{P.conflict}</p>}

      <div className="flex min-w-0 flex-col gap-1">
        <span className="text-xs font-medium text-muted-foreground">{P.route}</span>
        <div className="flex flex-wrap gap-1.5" role="group" aria-label={P.route}>
          {(['change', 'analysis'] as const).map(route => (
            <Button key={route} type="button" size="sm" variant={(route === 'analysis') === analysis ? 'default' : 'outline'} aria-pressed={(route === 'analysis') === analysis} disabled={!editable && (route === 'analysis') !== analysis}
              data-route={route} onClick={() => setRoute(route)}>{P[route]}</Button>
          ))}
        </div>
        <p className="m-0 text-xs text-muted-foreground">{analysis ? P.analysisNote : P.routeNote}</p>
      </div>

      <div className="flex min-w-0 flex-col gap-1">
        <span className="text-xs font-medium text-muted-foreground">{analysis ? P.cover : P.criteria}</span>
        <ul className="m-0 flex min-w-0 list-none flex-col p-0">
          {proposal.criteria.map((criterion, index) => (
            <li key={`${index}:${criterion.text}`} className="flex min-w-0 items-start gap-2 border-t border-border py-1.5 text-sm">
              <span className="min-w-0 flex-1 [overflow-wrap:anywhere]">{criterion.text}</span>
              <span className="shrink-0 text-xs text-muted-foreground">{P.from[criterion.author]}</span>
              {editable && (analysis || proposal.criteria.length > 1) && (
                <button type="button" aria-label={P.remove(criterion.text)} data-remove-criterion className="shrink-0 rounded-full p-0.5 text-muted-foreground hover:bg-accent"
                  onClick={() => { focusAt.current = index; change({ criteria: proposal.criteria.filter((_, i) => i !== index) }); }}><X className="size-3.5" aria-hidden /></button>
              )}
            </li>
          ))}
        </ul>
        {editable && !analysis && proposal.criteria.length === 1 && <p className="m-0 text-xs text-muted-foreground" data-last-criterion="">{P.lastCriterion}</p>}
        {editable && (
          <form className="flex min-w-0 gap-1.5" onSubmit={event => { event.preventDefault(); addCriterion(); }}>
            <input value={added} data-add-criterion aria-label={P.addPlaceholder} placeholder={P.addPlaceholder} onChange={event => setAdded(event.target.value)}
              className="h-8 min-w-0 flex-1 rounded-full border border-input bg-transparent px-3 text-sm" />
            <Button type="submit" size="sm" variant="outline" disabled={added.trim() === ''}>{P.add}</Button>
          </form>
        )}
      </div>

      <div className="flex min-w-0 flex-col gap-1">
        <span className="text-xs font-medium text-muted-foreground">{P.who}</span>
        <ol className="m-0 flex min-w-0 list-none flex-col p-0">
          {!analysis && (talkers.length > 0 || quiet.current !== null) && (
            <li data-stage="discuss" className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1 border-t border-border py-1.5 text-sm">
              <span className="flex w-24 shrink-0 items-center gap-1.5">
                {editable && <input type="checkbox" aria-label={P.include(S.flow.team.stageName.discuss)} checked={talkers.length > 0} onChange={event => setDiscussed(event.target.checked)} />}
                {S.flow.team.stageName.discuss}
              </span>
              <span className="min-w-0 text-muted-foreground">{talkers.length > 0 ? P.beforePlan : P.skipped}</span>
            </li>
          )}
          {talkers.map((stage, at) => {
            const agent = agents.find(item => item.id === stage.agent);
            const label = P.talker(at + 1);
            return (
              <li key={at} data-talker={at + 1} className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1 border-t border-border py-1.5 text-sm">
                <span className="w-24 shrink-0">{label}</span>
                <span className="flex min-w-0 flex-1 flex-wrap items-center gap-x-2">
                  {editable ? (
                    <select aria-label={P.agentOf(label)} value={agent === undefined ? '' : stage.agent}
                      onChange={event => setTalker(at, { ...stage, agent: event.target.value, why: '', namedByHuman: true })}
                      className="h-7 min-w-0 max-w-full rounded-md border border-input bg-background px-1 text-sm">
                      {agent === undefined && <option value="" disabled>{P.pickAgent}</option>}
                      {agents.map(item => <option key={item.id} value={item.id}>{item.name}</option>)}
                    </select>
                  ) : <span className="min-w-0 truncate">{agent?.name ?? stage.agent}</span>}
                  {agent !== undefined && <span className="min-w-0 text-xs text-muted-foreground">{agent.vendor} · {agent.model} · {P.permission[agent.permission]}</span>}
                </span>
                {editable && talkers.length > TALKERS.min && (
                  <button type="button" aria-label={P.remove(label)} className="shrink-0 rounded-full p-0.5 text-muted-foreground hover:bg-accent" onClick={() => setTalker(at, null)}><X className="size-3.5" aria-hidden /></button>
                )}
              </li>
            );
          })}
          {!analysis && STAGES.map(kind => {
            const stage = stageOf(kind);
            const agent = agents.find(item => item.id === stage?.agent);
            return (
              <li key={kind} data-stage={kind} className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1 border-t border-border py-1.5 text-sm">
                <span className="flex w-24 shrink-0 items-center gap-1.5">
                  {editable && kind !== 'develop' && (
                    <input type="checkbox" aria-label={P.include(P.stage[kind])} checked={stage !== undefined}
                      onChange={event => {
                        if (!event.target.checked) { if (stage !== undefined) removed.current[kind] = stage; setStage(kind, null); return; }
                        const before = removed.current[kind];
                        if (before !== undefined && agents.some(item => item.id === before.agent)) setStage(kind, before);
                        else if (agents[0]) setStage(kind, { stage: kind, agent: agents[0].id, spares: [], why: '', namedByHuman: false });
                      }} />
                  )}
                  {P.stage[kind]}
                </span>
                {stage === undefined ? <span className="min-w-0 text-muted-foreground">{P.skipped}</span> : (
                  <span className="flex min-w-0 flex-1 flex-wrap items-center gap-x-2">
                    {editable ? (
                      <select aria-label={P.agentOf(P.stage[kind])} value={agent === undefined ? '' : stage.agent}
                        onChange={event => setStage(kind, { ...stage, agent: event.target.value, why: '', namedByHuman: true })}
                        className="h-7 min-w-0 max-w-full rounded-md border border-input bg-background px-1 text-sm">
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
          <li className="flex min-w-0 gap-2 border-t border-border py-1.5 text-sm"><span className="w-24 shrink-0">{analysis ? P.outcome : P.acceptance}</span><span className="min-w-0 text-muted-foreground">{analysis ? P.youRead : P.youAccept}</span></li>
        </ol>
        {talkers.length > 0 && editable && talkers.length < TALKERS.max && agents[0] !== undefined && (
          <Button type="button" size="sm" variant="outline" className="self-start" data-add-talker
            onClick={() => change({ stages: [...talkers, picked('discuss', (agents.find(agent => !talkers.some(item => item.agent === agent.id)) ?? agents[0]!).id), ...rest] })}>{P.addTalker}</Button>
        )}
        {!analysis && !checked && <p className="m-0 text-xs text-muted-foreground">{P.notChecked}</p>}
      </div>

      {why.length > 0 && (
        <details className="group">
          <summary className={SUMMARY}><Chevron />{P.why}</summary>
          {why.map((line, index) => <p key={index} className="m-0 mt-1 text-xs text-muted-foreground [overflow-wrap:anywhere]">{line}</p>)}
        </details>
      )}

      {onStart !== undefined && blocked !== null && <p className="m-0 text-xs text-destructive" data-start-reason>{blocked}</p>}
      {asking && <p className="m-0 text-sm" data-start-over-note>{P.startOverNote}</p>}
      <div className="flex flex-wrap gap-2">
        {onStart !== undefined && (again && !asking
          ? <Button type="button" size="sm" variant="outline" disabled={blocked !== null || conflict} data-proposal-start onClick={() => setAsking(true)}>{P.startOver}</Button>
          : <Button type="button" size="sm" variant={again ? 'destructive' : 'default'} disabled={blocked !== null || conflict} data-proposal-start onClick={onStart}>{again ? P.startOverConfirm : P.start}</Button>)}
        {asking && <Button type="button" size="sm" variant="ghost" onClick={() => setAsking(false)}>{S.common.cancel}</Button>}
        {onDismiss !== undefined && <Button type="button" size="sm" variant="outline" onClick={onDismiss}>{P.dismiss}</Button>}
      </div>
    </section>
  );
}
