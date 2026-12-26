/**
 * «Change» идущей команды и «Continue» остановленной (этап 7.8б). Меняются этапы, которые ещё не идут: кто их ведёт и есть ли
 * они вовсе. Человек видит разобранную правку и только потом подтверждает; `was` — агент, которого
 * он видел, когда открыл форму. Правки словами нет: разбирать их пока нечем.
 */
import { useState } from 'react';
import type { TaskFlowView } from '@parley/protocol';
import type { FlowChangeStage, FlowStage } from '@parley/core';
import { decodeIpcError } from '../../shared/ipc-error.js';
import { S } from '../../shared/strings.js';
import { Button } from '../ui/button.js';
import type { TaskFlowAgent } from './TaskFlow.js';

const STAGES: readonly FlowChangeStage[] = ['plan', 'split', 'develop', 'test', 'review', 'report'];
type Run = NonNullable<TaskFlowView['run']>;
type Hold = Run['held'][number];
type Change = { stage: FlowChangeStage; was: string | null; agent: string | null };
const control = 'h-8 min-w-0 rounded-[10px] border border-input bg-background px-2 text-sm';

export function ChangeTeam({ run, attempts, agents, onStages, onResume }: {
  run: Run; attempts: TaskFlowView['attempts']; agents: readonly TaskFlowAgent[];
  onStages(stages: Change[], attemptId: string | null): Promise<unknown>;
  onResume(): Promise<unknown>;
}): JSX.Element | null {
  const C = S.flow.team.change;
  /** null — форма закрыта. `was` берём при открытии: за это время состав могли поменять в другом окне. */
  const [form, setForm] = useState<{ was: Record<FlowChangeStage, string | null>; pick: Record<FlowChangeStage, string | null> } | null>(null);
  // Форму закрыли: фокус возвращается на кнопку, иначе он уходит в никуда и следующий Esc ничего не делает.
  const [closed, setClosed] = useState(false);
  const close = (): void => { setForm(null); setConfirming(false); setClosed(true); };
  const [confirming, setConfirming] = useState(false);
  const [pending, setPending] = useState(false);
  const [failed, setFailed] = useState<string | null>(null);

  const send = async (call: () => Promise<unknown>): Promise<void> => {
    if (pending) return;
    setPending(true);
    setFailed(null);
    try {
      await call();
      close();
    } catch (error) {
      setFailed(decodeIpcError(error).message);
    } finally {
      setPending(false);
    }
  };
  const failure = failed !== null && <p role="alert" className="m-0 text-xs text-destructive [overflow-wrap:anywhere]">{S.flow.team.failed} {failed}</p>;

  if (run.canResume) {
    return (
      <div className="flex min-w-0 flex-col gap-1.5" data-flow-change="">
        <p className="m-0 text-xs text-muted-foreground">{C.stopped}</p>
        <Button type="button" size="sm" className="self-start" disabled={pending} data-flow-action="resume" onClick={() => { void send(onResume); }}>{C.resume}</Button>
        {failure}
      </div>
    );
  }
  // Участников анализа меняют до Start: идущему разговору новый собеседник не поможет.
  if (run.route === 'analysis' || run.releasedAt !== null || !['working', 'waiting', 'paused'].includes(run.state)) return null;

  const open = (): void => {
    const of = (stage: FlowStage): string | null => run.stages.find(item => item.stage === stage)?.agent ?? null;
    const was = Object.fromEntries(STAGES.map(stage => [stage, of(stage)])) as Record<FlowChangeStage, string | null>;
    setForm({ was, pick: was });
    setFailed(null);
  };
  if (form === null) return <Button type="button" size="sm" variant="outline" className="self-start" autoFocus={closed} data-flow-action="change" onClick={open}>{C.open}</Button>;

  const nameOf = (id: string | null): string => (id === null ? C.none : agents.find(agent => agent.id === id)?.name ?? id);
  // Занятых частей бывает несколько: `held` — одна попытка или список, по пункту на каждую.
  const holds = ([] as Hold[]).concat(run.held ?? []);
  // Этап закрыт, только когда ни одну его занятую часть отдать нельзя: идущие соседние доделает прежний агент.
  const locked = (stage: FlowStage): boolean => {
    const busy = holds.filter(hold => hold.stages.includes(stage));
    return busy.length > 0 && busy.every(hold => !hold.droppable);
  };
  const changes: Change[] = STAGES.filter(stage => form.pick[stage] !== form.was[stage] && !locked(stage))
    .map(stage => ({ stage, was: form.was[stage], agent: form.pick[stage] }));
  const drops = holds.filter(hold => hold.droppable && changes.some(change => hold.stages.includes(change.stage)));
  const partOf = (attemptId: string): string => {
    const part = (attempts.find(item => item.id === attemptId) as { part?: string } | undefined)?.part;
    return run.parts?.find(item => item.id === part)?.title ?? '';
  };
  // После начатой разработки план и деление уже не понадобятся: движок их пропустит.
  const offered = STAGES.filter(stage => (stage !== 'plan' && stage !== 'split') || !attempts.some(item => item.stage === 'develop'));

  return (
    <div className="flex w-full min-w-0 flex-col gap-2 rounded-2xl border border-border p-3" data-flow-change=""
      onKeyDown={event => { if (event.key === 'Escape') { event.preventDefault(); event.stopPropagation(); close(); } }}>
      {!confirming ? (
        <>
          <p className="m-0 text-xs text-muted-foreground">{C.hint}</p>
          {offered.map(stage => (
            <label key={stage} className="flex min-w-0 flex-wrap items-center gap-2 text-sm">
              <span className="w-28 shrink-0 font-medium">{S.flow.proposal.stage[stage]}</span>
              <select className={`${control} flex-1`} value={form.pick[stage] ?? ''} disabled={locked(stage)} data-change-stage={stage}
                onChange={event => setForm({ ...form, pick: { ...form.pick, [stage]: event.target.value === '' ? null : event.target.value } })}>
                {/* Без разработки команды нет. */}
                {stage !== 'develop' && <option value="">{C.none}</option>}
                {agents.map(agent => <option key={agent.id} value={agent.id}>{agent.name} · {agent.vendor} · {agent.model}</option>)}
              </select>
              {locked(stage) && <span className="w-full text-xs text-muted-foreground">{C.locked}</span>}
            </label>
          ))}
          <div className="flex flex-wrap gap-1.5">
            <Button type="button" size="sm" disabled={changes.length === 0} data-flow-action="change-review" onClick={() => setConfirming(true)}>{C.review}</Button>
            <Button type="button" size="sm" variant="ghost" onClick={close}>{S.common.cancel}</Button>
          </div>
        </>
      ) : (
        <>
          <ul className="m-0 list-disc pl-4 text-sm [overflow-wrap:anywhere]" data-change-summary="">
            {changes.map(change => <li key={change.stage}>{S.flow.proposal.stage[change.stage]}: {nameOf(change.was)} → {nameOf(change.agent)}</li>)}
          </ul>
          {drops.length > 0 && <p className="m-0 text-sm" data-change-drop="">{C.drop}</p>}
          {drops.length > 0 && (run.parts?.length ?? 0) > 0 && <p className="m-0 text-xs text-muted-foreground">{C.parts}</p>}
          <div className="flex flex-wrap gap-1.5">
            {(drops.length === 0 ? [null] : drops.map(hold => hold.attemptId)).map(attemptId => {
              const part = attemptId === null || drops.length < 2 ? '' : partOf(attemptId);
              return (
                <Button key={attemptId ?? ''} type="button" size="sm" disabled={pending} data-flow-action="change-apply" className="h-auto whitespace-normal"
                  onClick={() => { void send(() => onStages(changes, attemptId)); }}>{part === '' ? C.apply : C.applyPart(part)}</Button>
              );
            })}
            <Button type="button" size="sm" variant="ghost" onClick={() => setConfirming(false)}>{C.back}</Button>
          </div>
        </>
      )}
      {failure}
    </div>
  );
}
