/**
 * Узкая панель карточки, которую ведёт команда (этап 7.7а): этапы, критерии, причины ожидания с действиями (спецификация
 * движка, §6), результат и приёмка. Компонент управляемый: данные даёт вызывающий, действия — колбэки, без колбэка
 * кнопки нет. Из core берутся только типы: значения тянут за собой чтение базы.
 */
import { useState, type ReactNode } from 'react';
import type {
  FlowAttempt, FlowCheck, FlowCriterion, FlowQuestion, FlowRun, FlowStage, FlowWait, FlowWaitReason,
} from '@parley/core';
import { S } from '../../shared/strings.js';
import { Button } from '../ui/button.js';

export interface TaskFlowAgent {
  id: string;
  name: string;
  vendor: string;
  model: string;
  /** Показывает ли вендор помощников агента. */
  reportsHelpers: boolean;
}

export interface TaskFlowActions {
  onAnswer?: ((questionId: string, answer: string) => void) | undefined;
  onContinue?: (() => void) | undefined;
  onAskAgain?: (() => void) | undefined;
  onStartOver?: (() => void) | undefined;
  /** `criterionId: null` — подсказка по замечаниям ревью. */
  onHint?: ((criterionId: string | null, text: string) => void) | undefined;
  onAllowRework?: (() => void) | undefined;
  onOpenSession?: (() => void) | undefined;
  onStopProcess?: (() => void) | undefined;
  /** Принимают ровно то, что показано: другие значения хост считает конфликтом. */
  onAccept?: ((shown: { sha: string; criteriaVersion: number }) => void) | undefined;
  onReturn?: ((remark: string) => void) | undefined;
  onStop?: (() => void) | undefined;
}

export interface TaskFlowProps {
  run: Pick<FlowRun, 'state' | 'waitReason' | 'waits' | 'stages' | 'headSha' | 'branch' | 'branchSha'>;
  criteriaVersion: number;
  /** Попытки текущего круга по времени. */
  attempts: readonly Pick<FlowAttempt, 'stage' | 'state' | 'agent' | 'model'>[];
  criteria: readonly Pick<FlowCriterion, 'id' | 'text' | 'removedAt'>[];
  /** По времени. */
  checks: readonly Pick<FlowCheck, 'criterionId' | 'verdict' | 'codeSha' | 'criteriaVersion' | 'expected' | 'actual'>[];
  questions: readonly Pick<FlowQuestion, 'id' | 'text' | 'options' | 'state' | 'answer'>[];
  result?: string | null | undefined;
  agents: readonly TaskFlowAgent[];
  actions?: TaskFlowActions | undefined;
}

type Action = 'answer' | 'continue' | 'ask-again' | 'start-over' | 'hint' | 'allow-rework' | 'open-session' | 'stop-process';

/** Что можно сделать по каждой причине (§6). Новая причина без строки здесь не соберётся. */
const REASON_ACTIONS: Record<FlowWaitReason, readonly Action[]> = {
  question: ['answer'],
  permission: ['open-session'],
  limit: ['continue'],
  'not-submitted': ['ask-again', 'start-over'],
  criterion: ['hint'],
  rework: ['allow-rework'],
  setup: ['continue'],
  capture: ['continue'],
  unknown: ['open-session', 'stop-process'],
  interrupted: ['continue', 'start-over', 'open-session'],
};

/** Поле с отправкой: ответ, подсказка, замечание. */
function Send({ label, button, options = [], onSend }: { label: string; button: string; options?: readonly string[]; onSend(text: string): void }): JSX.Element {
  const [text, setText] = useState('');
  return (
    <div className="flex min-w-0 flex-col gap-1.5">
      {options.length > 0 && (
        <div className="flex flex-wrap gap-1.5">
          {options.map(option => <Button key={option} type="button" size="sm" variant="outline" className="h-auto whitespace-normal" onClick={() => onSend(option)}>{option}</Button>)}
        </div>
      )}
      <form className="flex min-w-0 flex-col gap-1.5" onSubmit={event => { event.preventDefault(); if (text.trim() !== '') { onSend(text.trim()); setText(''); } }}>
        <textarea rows={2} value={text} aria-label={label} placeholder={label} onChange={event => setText(event.target.value)}
          className="min-w-0 resize-y rounded-xl border border-input bg-transparent px-3 py-2 text-sm placeholder:text-muted-foreground" />
        <Button type="submit" size="sm" variant="outline" className="self-start" disabled={text.trim() === ''}>{button}</Button>
      </form>
    </div>
  );
}

const Heading = ({ children }: { children: ReactNode }): JSX.Element => <h4 className="m-0 text-xs font-medium text-muted-foreground">{children}</h4>;

export function TaskFlow({ run, criteriaVersion, attempts, criteria, checks, questions, result, agents, actions = {} }: TaskFlowProps): JSX.Element {
  const F = S.flow.team;
  const reasonText: Record<FlowWaitReason, string> = F.reason;
  const [returning, setReturning] = useState(false);
  const [stopping, setStopping] = useState(false);

  const agentLine = (id: string, model?: string | null): JSX.Element => {
    const agent = agents.find(item => item.id === id);
    return (
      <span className="min-w-0">
        <span className="font-medium">{agent?.name ?? id}</span>
        {agent !== undefined && <span className="text-xs text-muted-foreground"> · {agent.vendor} · {model ?? agent.model}</span>}
      </span>
    );
  };

  const work = attempts.filter(item => item.stage !== 'parse');
  // Проверки, начатые до последней разработки, устарели: этап пойдёт заново.
  const developed = work.findLastIndex(item => item.stage === 'develop');
  const attemptOf = (stage: FlowStage) => work.slice(stage === 'develop' ? 0 : developed + 1).findLast(item => item.stage === stage);
  const stageState = (stage: FlowStage): keyof typeof F.stageState => {
    switch (attemptOf(stage)?.state) {
      case 'finished': return 'done';
      case 'starting': case 'running': case 'submitted': return 'now';
      case 'reserved': return 'queued';
      case 'not-submitted': case 'interrupted': case 'unknown': return 'problem';
      default: return 'todo';
    }
  };
  // Об отсутствии помощников говорим один раз, а не у каждой строки.
  const silent = [...new Set(run.stages.flatMap(({ stage, agent }) => {
    const found = agents.find(item => item.id === (attemptOf(stage)?.agent ?? agent));
    return found !== undefined && !found.reportsHelpers ? [found.vendor] : [];
  }))];

  const current = work.findLast(item => ['reserved', 'starting', 'running', 'submitted'].includes(item.state));

  // Пауза не закрывает прочие причины: сверху её причина, под ней открытые ожидания.
  const reasons: { reason: FlowWaitReason; wait?: FlowWait }[] = [
    ...(run.state === 'paused' && run.waitReason !== null ? [{ reason: run.waitReason }] : []),
    ...run.waits.map(wait => ({ reason: wait.reason, wait })),
  ];

  const plain = (run_: (() => void) | undefined, label: string, key: string): JSX.Element | null =>
    run_ === undefined ? null : <Button key={key} type="button" size="sm" variant="outline" data-flow-action={key} onClick={run_}>{label}</Button>;

  const control = (action: Action, wait: FlowWait | undefined): ReactNode => {
    switch (action) {
      case 'answer': {
        if (wait?.reason !== 'question' || actions.onAnswer === undefined) return null;
        const question = questions.find(item => item.id === wait.questionId);
        return question?.state === 'open'
          ? <div key={action} className="w-full" data-flow-action={action}><Send label={F.answer} button={F.send} options={question.options} onSend={text => actions.onAnswer?.(question.id, text)} /></div>
          : null;
      }
      case 'hint':
        return wait?.reason !== 'criterion' || actions.onHint === undefined ? null
          : <div key={action} className="w-full" data-flow-action={action}><Send label={F.hint} button={F.send} onSend={text => actions.onHint?.(wait.criterionId, text)} /></div>;
      case 'continue': return plain(actions.onContinue, F.continue, action);
      case 'ask-again': return plain(actions.onAskAgain, F.askAgain, action);
      case 'start-over': return plain(actions.onStartOver, F.startOver, action);
      case 'allow-rework': return plain(actions.onAllowRework, F.allowRework, action);
      case 'open-session': return plain(actions.onOpenSession, F.openSession, action);
      case 'stop-process': return plain(actions.onStopProcess, F.stopProcess, action);
    }
  };

  const note = 'm-0 text-xs text-muted-foreground [overflow-wrap:anywhere]';
  const detail = (wait: FlowWait | undefined): ReactNode => {
    switch (wait?.reason) {
      case 'question': {
        const question = questions.find(item => item.id === wait.questionId);
        return question && <p className="m-0 text-sm [overflow-wrap:anywhere]">{question.text}</p>;
      }
      case 'limit': return wait.resetAt !== null && <p className={note}>{F.resets(new Date(wait.resetAt).toLocaleString())}</p>;
      case 'not-submitted': return wait.lastReply !== null && <p className={note}>{F.savedReply} {wait.lastReply}</p>;
      case 'criterion': return (
        <>
          <p className="m-0 text-sm [overflow-wrap:anywhere]">{wait.criterionId === null ? F.reviewRemarks : criteria.find(item => item.id === wait.criterionId)?.text}</p>
          {wait.failures.map((failure, index) => <p key={`${failure.attemptId}:${index}`} className={note}>{F.expected(failure.expected ?? '—', failure.actual ?? '—')}</p>)}
        </>
      );
      case 'rework': return <p className={note}>{F.reworks(wait.reworks)}</p>;
      case 'setup': return <p className={note}>{agentLine(wait.agent)}: {wait.detail}</p>;
      case 'capture': return <ul className="m-0 flex list-none flex-col p-0">{wait.items.map((item, index) => <li key={index} className={note}>{F.contested[item.kind]}{item.path === null ? '' : `: ${item.path}`}</li>)}</ul>;
      default: return null;
    }
  };

  const live = criteria.filter(item => item.removedAt === null);
  const checkOf = (id: string) => checks.findLast(item => item.criterionId === id && item.codeSha === run.headSha && item.criteriaVersion === criteriaVersion);
  const answered = questions.filter(item => item.state === 'answered');

  return (
    <section aria-label={F.title} className="flex min-w-0 flex-col gap-3" data-task-flow data-state={run.state}>
      <h3 className="m-0 text-sm font-semibold">{F.title}<span className="ml-2 text-xs font-normal text-muted-foreground">{F.state[run.state]}</span></h3>

      {run.state === 'working' && (
        <p className="m-0 text-sm [overflow-wrap:anywhere]" data-flow-now>
          {current === undefined ? F.preparing : <>{current.state === 'reserved' ? F.queued : F.now}: {agentLine(current.agent, current.model)}</>}
        </p>
      )}

      {reasons.map(({ reason, wait }, index) => (
        <div key={`${reason}:${index}`} data-reason={reason} className={`flex min-w-0 flex-col gap-2 rounded-2xl border p-3 ${index === 0 ? 'border-primary bg-card' : 'border-border'}`}>
          <p className="m-0 text-sm font-medium [overflow-wrap:anywhere]">{reasonText[reason]}</p>
          {detail(wait)}
          {/* Пока исход паузы не разобран, продолжать по прочим причинам нечего. */}
          {(run.state === 'waiting' || index === 0) && <div className="flex min-w-0 flex-wrap gap-1.5">{REASON_ACTIONS[reason].map(action => control(action, wait))}</div>}
        </div>
      ))}

      {run.state === 'review' && (
        <div className="flex min-w-0 flex-col gap-2 rounded-2xl border border-primary bg-card p-3" data-flow-result>
          <p className="m-0 whitespace-pre-wrap text-sm [overflow-wrap:anywhere]">{result ?? F.noResultText}</p>
          <p className={note}>{F.publishes}</p>
          <div className="flex flex-wrap gap-1.5">
            {actions.onAccept !== undefined && run.headSha !== null && (
              <Button type="button" size="sm" data-flow-action="accept" onClick={() => actions.onAccept?.({ sha: run.headSha!, criteriaVersion })}>{F.accept}</Button>
            )}
            {actions.onReturn !== undefined && !returning && <Button type="button" size="sm" variant="outline" data-flow-action="return" onClick={() => setReturning(true)}>{F.return}</Button>}
          </div>
          {actions.onReturn !== undefined && returning && (
            <Send label={F.remark} button={F.sendBack} onSend={text => { setReturning(false); actions.onReturn?.(text); }} />
          )}
        </div>
      )}

      {run.branch !== null && <p className={note} data-flow-branch>{F.branch}: <code>{run.branch}</code>{run.branchSha === null ? '' : ` · ${run.branchSha.slice(0, 8)}`}</p>}

      <div className="flex min-w-0 flex-col gap-1">
        <Heading>{F.stages}</Heading>
        <ol className="m-0 flex list-none flex-col p-0">
          {run.stages.map(({ stage, agent }) => {
            const state = stageState(stage);
            const attempt = attemptOf(stage);
            return (
              <li key={stage} data-stage={stage} data-stage-state={state} {...(state === 'now' ? { 'aria-current': 'step' as const } : {})}
                className="flex min-w-0 flex-wrap items-baseline gap-x-2 border-t border-border py-1.5 text-sm">
                <span className="w-24 shrink-0 font-medium">{S.flow.proposal.stage[stage]}</span>
                <span className="min-w-0 flex-1 basis-40 [overflow-wrap:anywhere]">{agentLine(attempt?.agent ?? agent, attempt?.model)}</span>
                <span className="text-xs text-muted-foreground">{F.stageState[state]}</span>
              </li>
            );
          })}
        </ol>
        {silent.length > 0 && <p className={note} data-flow-no-helpers>{F.noHelpers(silent.join(', '))}</p>}
      </div>

      {live.length > 0 && (
        <div className="flex min-w-0 flex-col gap-1">
          <Heading>{S.flow.proposal.criteria}</Heading>
          <ul className="m-0 flex list-none flex-col p-0">
            {live.map(criterion => {
              const check = checkOf(criterion.id);
              const verdict = check?.verdict ?? 'not-checked';
              return (
                <li key={criterion.id} data-verdict={verdict} className="flex min-w-0 flex-col border-t border-border py-1.5 text-sm">
                  <span className="flex min-w-0 items-start gap-2">
                    <span className="min-w-0 flex-1 [overflow-wrap:anywhere]">{criterion.text}</span>
                    <span className={`shrink-0 text-xs ${verdict === 'fail' ? 'text-destructive' : 'text-muted-foreground'}`}>{F.verdict[verdict]}</span>
                  </span>
                  {verdict === 'fail' && check !== undefined && <p className={note}>{F.expected(check.expected ?? '—', check.actual ?? '—')}</p>}
                </li>
              );
            })}
          </ul>
        </div>
      )}

      {answered.length > 0 && (
        <div className="flex min-w-0 flex-col gap-1">
          <Heading>{F.answered}</Heading>
          {answered.map(question => <p key={question.id} className={note}>{question.text} — {question.answer}</p>)}
        </div>
      )}

      {actions.onStop !== undefined && ['working', 'waiting', 'paused', 'review'].includes(run.state) && (
        stopping ? (
          <div className="flex min-w-0 flex-col gap-1.5">
            <p className={note}>{F.stopNote}</p>
            <div className="flex flex-wrap gap-1.5">
              <Button type="button" size="sm" variant="destructive" data-flow-action="stop-confirm" onClick={() => { setStopping(false); actions.onStop?.(); }}>{F.stopConfirm}</Button>
              <Button type="button" size="sm" variant="ghost" onClick={() => setStopping(false)}>{S.common.cancel}</Button>
            </div>
          </div>
        ) : <Button type="button" size="sm" variant="outline" className="self-start" data-flow-action="stop" onClick={() => setStopping(true)}>{F.stop}</Button>
      )}
    </section>
  );
}
