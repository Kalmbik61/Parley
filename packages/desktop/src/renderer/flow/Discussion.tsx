/**
 * Анализ в узкой панели (этап 7.9б): кто говорит, что сказано и выводы. Принимать здесь нечего: человек читает и закрывает
 * задачу или отдаёт один из вариантов команде на изменение. Компонент управляемый, без колбэка кнопки нет.
 */
import type { FlowStagePlan } from '@parley/core';
import type { TaskFlowAttemptView, TaskFlowDiscussion } from '@parley/protocol';
import { S } from '../../shared/strings.js';
import { Button } from '../ui/button.js';
import { Chevron, SUMMARY } from './disclosure.js';
import type { MoveQuestion } from './task-actions.js';
import { ranWith, type TaskFlowAgent } from './TaskFlow.js';

/** Что спросить перед «Implement»: вариант и слова человека. Один вопрос у панели и у переноса карточки. */
export const implementQuestion = (title: string, { options }: { options: readonly { title: string; text: string }[] }): MoveQuestion => ({
  title, text: S.flow.team.findings.implementText, note: false, confirm: S.flow.team.findings.confirm, hint: S.flow.team.findings.note, options,
});

const note = 'm-0 text-xs text-muted-foreground [overflow-wrap:anywhere]';
const words = 'm-0 whitespace-pre-wrap text-sm [overflow-wrap:anywhere]';

export function Discussion({ discussion, stages, attempts, agents, onImplement, onClose }: {
  /** null — обсуждение началось, но никто ещё не говорил. */
  discussion: TaskFlowDiscussion | null;
  /** Участники идущего анализа; у прошлого их уже не показываем. */
  stages?: readonly FlowStagePlan[] | undefined;
  attempts?: readonly Pick<TaskFlowAttemptView, 'stage' | 'part' | 'state' | 'agent' | 'model' | 'vendor'>[] | undefined;
  agents: readonly TaskFlowAgent[];
  onImplement?: (() => void) | undefined;
  onClose?: (() => void) | undefined;
}): JSX.Element {
  const F = S.flow.team;
  const D = F.findings;
  const { findings = null, remarks = [], vendors = [] } = discussion ?? {};
  // Номер участника нужен, только когда один агент говорит за двоих.
  const speakers = stages?.map(({ agent }) => agent) ?? [...new Map(remarks.map(({ part, agent }) => [part.split(':')[1], agent])).values()];
  const same = new Set(speakers).size < speakers.length;
  const name = (id: string): string => agents.find(agent => agent.id === id)?.name ?? id;
  const live = attempts?.findLast(({ state }) => ['reserved', 'starting', 'running', 'submitted'].includes(state));
  const list = (title: string, items: readonly string[]): JSX.Element | false => items.length > 0 && (
    <div><h4 className="m-0 text-xs font-medium text-muted-foreground">{title}</h4><ul className="m-0 list-disc pl-4 text-sm">{items.map((item, at) => <li key={at} className="[overflow-wrap:anywhere]">{item}</li>)}</ul></div>
  );
  return (
    <section aria-label={D.title} className="flex min-w-0 flex-col gap-3" data-discussion={findings === null ? 'talking' : 'findings'}>
      {findings !== null && (
        <div className="flex min-w-0 flex-col gap-2 rounded-2xl border border-primary bg-card p-3" data-findings>
          <h3 className="m-0 text-sm font-semibold">{D.title}</h3>
          <p className={words}>{findings.answer}</p>
          {findings.options.length > 0 && (
            <ol className="m-0 flex list-none flex-col gap-1.5 p-0">
              {findings.options.map((option, at) => (
                <li key={at} className="border-t border-border pt-1.5">
                  <p className="m-0 text-sm font-medium [overflow-wrap:anywhere]">{option.title}{at === 0 && findings.options.length > 1 && <span className="ml-2 text-xs font-normal text-muted-foreground">{D.advised}</span>}</p>
                  <p className={note}>{option.text}</p>
                </li>
              ))}
            </ol>
          )}
          {list(D.disagreements, findings.disagreements)}
          {list(D.unknown, findings.unknown)}
          {vendors.length === 1 && <p className={note} data-one-vendor>{D.oneVendor(vendors[0]!)}</p>}
          {(onImplement !== undefined || onClose !== undefined) && (
            <>
              <div className="flex flex-wrap gap-1.5">
                {onImplement !== undefined && <Button type="button" size="sm" data-flow-action="implement" onClick={onImplement}>{D.implement}</Button>}
                {onClose !== undefined && <Button type="button" size="sm" variant="outline" data-flow-action="close-findings" onClick={onClose}>{S.flow.needs.close}</Button>}
              </div>
              <p className={note}>{S.flow.needs.noAccept}</p>
            </>
          )}
        </div>
      )}
      {findings === null && stages !== undefined && (
        <div className="flex min-w-0 flex-col gap-1">
          <h4 className="m-0 text-xs font-medium text-muted-foreground">{D.participants}</h4>
          <ol className="m-0 flex list-none flex-col p-0">
            {stages.map(({ agent }, at) => {
              const speaks = live !== undefined && (live.stage === 'findings' ? at === 0 : live.part.endsWith(`:${at + 1}`));
              const known = agents.find(one => one.id === (speaks ? live.agent : agent));
              return (
                <li key={at} data-speaks={speaks ? '' : undefined} {...(speaks ? { 'aria-current': 'step' as const } : {})} className="flex min-w-0 flex-wrap items-baseline gap-x-2 border-t border-border py-1.5 text-sm">
                  <span className="min-w-0 flex-1 [overflow-wrap:anywhere]">{known?.name ?? agent}{same ? ` (${at + 1})` : ''}{known !== undefined && <span className="text-xs text-muted-foreground"> · {ranWith(known, speaks ? live : undefined)}</span>}</span>
                  {speaks && <span className="text-xs text-muted-foreground">{live.stage === 'findings' ? D.writes : D.speaks}</span>}
                </li>
              );
            })}
          </ol>
          {discussion !== null && <p className={note} data-remarks-left>{D.left(discussion.total - remarks.length)}</p>}
        </div>
      )}
      {remarks.length > 0 && (
        <details className="group" open={findings === null}>
          <summary className={SUMMARY}><Chevron />{D.discussion(remarks.length)}</summary>
          {remarks.map(({ attemptId, part, agent, text }) => {
            const [kind, number] = part.split(':');
            return (
              <div key={attemptId} data-remark={part} className="mt-2 flex min-w-0 flex-col gap-0.5">
                <span className="text-xs font-medium">{name(agent)}{same ? ` (${number})` : ''} · {kind === 'reply' ? D.reply : D.position}</span>
                <p className={words}>{text}</p>
              </div>
            );
          })}
        </details>
      )}
    </section>
  );
}
