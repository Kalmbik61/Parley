/**
 * Узкая панель карточки, которую ведёт команда (этап 7.7а): этапы, критерии, причины ожидания с действиями (спецификация
 * движка, §6), результат и приёмка. Компонент управляемый: данные даёт вызывающий, действия — колбэки, без колбэка
 * кнопки нет. Действие возвращает промис: пока он не завершён, панель другого не запускает, отказ показывает у кнопки и не
 * стирает набранное. Из core берутся только типы: значения тянут за собой чтение базы.
 */
import type { TaskFlowView } from '@parley/protocol';
import { useRef, useState, type ComponentProps, type ReactNode } from 'react';
import type {
  FlowAttempt, FlowCheck, FlowCriterion, FlowQuestion, FlowRun, FlowStage, FlowWait, FlowWaitReason,
} from '@parley/core';
import { decodeIpcError } from '../../shared/ipc-error.js';
import { displayLocale } from '../../shared/app-locale.js';
import { S } from '../../shared/strings.js';
import { Button } from '../ui/button.js';
import { waitText } from './stop-text.js';

export interface TaskFlowAgent {
  id: string;
  name: string;
  vendor: string;
  model: string;
  /** Показывает ли вендор помощников агента. */
  reportsHelpers: boolean;
}

/** Отказ записи — отклонённый промис: панель покажет его текст. */
type Outcome = void | Promise<unknown>;
export interface TaskFlowActions {
  onAnswer?: ((questionId: string, answer: string) => Outcome) | undefined;
  onContinue?: ((stop: FlowStop) => Outcome) | undefined;
  onAskAgain?: ((stop: FlowStop) => Outcome) | undefined;
  onStartOver?: ((stop: FlowStop) => Outcome) | undefined;
  /** `criterionId: null` — подсказка по замечаниям ревью. */
  onHint?: ((criterionId: string | null, text: string) => Outcome) | undefined;
  onChangeCriterion?: ((criterionId: string, text: string) => Outcome) | undefined;
  onAllowRework?: ((stop: FlowStop) => Outcome) | undefined;
  onOpenSession?: ((stop: FlowStop) => Outcome) | undefined;
  onStopProcess?: ((stop: FlowStop) => Outcome) | undefined;
  /** Открыть рабочую копию этапа. */
  onOpenCopy?: ((path: string) => Outcome) | undefined;
  /** Принимают ровно то, что показано: другие значения хост считает конфликтом. */
  onAccept?: ((shown: { sha: string; criteriaVersion: number }) => Outcome) | undefined;
  onReturn?: ((remark: string) => Outcome) | undefined;
  onStop?: (() => Outcome) | undefined;
  /** Новое условие прямо в списке. */
  onAddCriterion?: ((text: string) => Outcome) | undefined;
}

/** Остановка, которую видел человек: причина и попытка, когда она есть. */
export interface FlowStop { reason: FlowWaitReason; attemptId: string | null }

export interface TaskFlowProps {
  run: Pick<FlowRun, 'state' | 'waitReason' | 'waits' | 'stages' | 'headSha' | 'branch' | 'branchSha'> & Partial<Pick<FlowRun, 'releasedAt' | 'route'>>;
  criteriaVersion: number;
  /** Попытки текущего круга по времени. */
  attempts: readonly (Pick<FlowAttempt, 'id' | 'stage' | 'state' | 'agent' | 'model' | 'copyPath'> & Partial<Pick<TaskFlowView['attempts'][number], 'part' | 'reason' | 'deliveryUnknown' | 'vendor'>>)[];
  criteria: readonly Pick<FlowCriterion, 'id' | 'text' | 'removedAt'>[];
  /** По времени. */
  checks: readonly Pick<FlowCheck, 'criterionId' | 'verdict' | 'codeSha' | 'criteriaVersion' | 'expected' | 'actual'>[];
  questions: readonly Pick<FlowQuestion, 'id' | 'text' | 'options' | 'approval' | 'state' | 'answer'>[];
  result?: string | null | undefined;
  /** Почему тесты или ревью возвращали работу, по времени. */
  returns?: TaskFlowView['returns'] | undefined;
  agents: readonly TaskFlowAgent[];
  actions?: TaskFlowActions | undefined;
  /** Чьи черновики: ID задачи. */
  scope?: string | undefined;
  /** Полный вид сам рисует этапы схемой, а причины возврата — в кругах. */
  full?: boolean | undefined;
  /** Что показать сразу под решениями, выше всего остального. */
  under?: ReactNode;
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
  draft: ['open-session'],
  unknown: ['open-session', 'stop-process'],
  interrupted: ['continue', 'start-over', 'open-session'],
};

// Не `disabled` на время записи: выключенная кнопка теряет фокус.
const FlowButton = ({ pending, className = '', ...props }: ComponentProps<typeof Button> & { pending: boolean }): JSX.Element =>
  <Button type="button" size="sm" variant="outline" aria-disabled={pending || undefined} className={`aria-disabled:opacity-50 ${className}`} {...props} />;

/** Набранное живёт у задачи, а не у формы: раскрытие панели и Esc форму пересоздают. */
const drafts = new Map<string, string>();
export const hasDraft = (key: string): boolean => drafts.has(key);

/** Поле с отправкой: ответ, подсказка, замечание, условие. Набранное стирается только после удачной записи или отмены. */
export function Send({ label, button, options = [], initial = '', pending, onSend, onCancel, draftKey }: {
  label: string; button: string; options?: readonly string[]; initial?: string; pending: boolean;
  onSend(text: string): Promise<boolean>; onCancel?: (() => void) | undefined; draftKey?: string | undefined;
}): JSX.Element {
  const [text, setValue] = useState(() => (draftKey === undefined ? undefined : drafts.get(draftKey)) ?? initial);
  const setText = (value: string): void => {
    setValue(value);
    if (draftKey !== undefined) drafts.set(draftKey, value);
  };
  const forget = (): void => { if (draftKey !== undefined) drafts.delete(draftKey); };
  const send = async (value: string, typed: boolean): Promise<void> => {
    if (await onSend(value) && typed) { setValue(''); forget(); }
  };
  const cancel = onCancel === undefined ? undefined : (): void => { forget(); onCancel(); };
  return (
    <div className="flex min-w-0 flex-col gap-1.5">
      {options.length > 0 && (
        <div className="flex flex-wrap gap-1.5">
          {options.map(option => <FlowButton key={option} pending={pending} className="h-auto whitespace-normal" onClick={() => { void send(option, false); }}>{option}</FlowButton>)}
        </div>
      )}
      <form className="flex min-w-0 flex-col gap-1.5" onSubmit={event => { event.preventDefault(); if (text.trim() !== '') void send(text.trim(), true); }}
        onKeyDown={event => { if (event.key === 'Escape' && cancel !== undefined) { event.preventDefault(); event.stopPropagation(); cancel(); } }}>
        <textarea rows={2} value={text} readOnly={pending} autoFocus={onCancel !== undefined} aria-label={label} placeholder={label} onChange={event => setText(event.target.value)}
          className="min-w-0 resize-y rounded-xl border border-input bg-transparent px-3 py-2 text-sm placeholder:text-muted-foreground" />
        <div className="flex flex-wrap gap-1.5">
          <FlowButton type="submit" pending={pending} disabled={text.trim() === ''}>{button}</FlowButton>
          {cancel !== undefined && <FlowButton pending={false} variant="ghost" onClick={cancel}>{S.common.cancel}</FlowButton>}
        </div>
      </form>
    </div>
  );
}

/** Enter добавляет; набранное стирается только после удачной записи. */
function AddCriterion({ draftKey, pending, onAdd }: { draftKey: string; pending: boolean; onAdd(text: string): Promise<boolean> }): JSX.Element {
  const [text, setText] = useState(() => drafts.get(draftKey) ?? '');
  const label = S.flow.team.change.criterion;
  return (
    <form className="flex min-w-0 gap-1.5" onSubmit={event => {
      event.preventDefault();
      if (text.trim() !== '') void onAdd(text.trim()).then(done => { if (done) { setText(''); drafts.delete(draftKey); } });
    }}>
      <input value={text} aria-label={label} placeholder={label} data-add-criterion="" onChange={event => { setText(event.target.value); drafts.set(draftKey, event.target.value); }}
        className="h-8 min-w-0 flex-1 rounded-[10px] border border-input bg-transparent px-2 text-sm placeholder:text-muted-foreground" />
      <FlowButton type="submit" pending={pending} disabled={text.trim() === ''}>{S.flow.proposal.add}</FlowButton>
    </form>
  );
}

const Heading = ({ children }: { children: ReactNode }): JSX.Element => <h4 className="m-0 text-xs font-medium text-muted-foreground">{children}</h4>;

/** Как идёт каждый этап круга: последняя его попытка и что она значит. */
export function stageProgress<T extends Pick<FlowAttempt, 'stage' | 'state'>>(attempts: readonly T[]) {
  const work = attempts.filter(item => item.stage !== 'parse');
  // Проверки, начатые до последней разработки, устарели: этап пойдёт заново.
  const developed = work.findLastIndex(item => item.stage === 'develop');
  const attemptOf = (stage: FlowStage): T | undefined => work.slice(['plan', 'split', 'develop'].includes(stage) ? 0 : developed + 1).findLast(item => item.stage === stage);
  const stageState = (stage: FlowStage): keyof typeof S.flow.team.stageState => {
    switch (attemptOf(stage)?.state) {
      case 'finished': return 'done';
      case 'starting': case 'running': case 'submitted': return 'now';
      case 'reserved': return 'queued';
      case 'not-submitted': case 'interrupted': case 'unknown': return 'problem';
      default: return 'todo';
    }
  };
  return { work, attemptOf, stageState };
}

/** Поставщик и модель у названной попытки — её собственные: агента с тех пор могли перенастроить. Без попытки и у прежнего хоста — агента. */
export const ranWith = (agent: Pick<TaskFlowAgent, 'vendor' | 'model'>, attempt?: { vendor?: string | undefined; model?: string | null } | undefined): string =>
  attempt?.vendor === undefined ? `${agent.vendor} · ${attempt?.model ?? agent.model}` : `${attempt.vendor} · ${attempt.model ?? S.flow.team.defaultModel}`;

export function TaskFlow({ run, criteriaVersion, attempts, criteria, checks, questions, result, returns = [], agents, actions = {}, full = false, scope = '', under }: TaskFlowProps): JSX.Element {
  const F = S.flow.team;
  /** Участников, реплики и выводы, у анализа и перед планом, показывает `Discussion`. */
  const analysis = run.route === 'analysis';
  // `back` — форму закрыли отменой: фокус возвращается на кнопку, которая её открыла.
  const [returning, setReturning] = useState<boolean | 'back'>(() => hasDraft(`${scope}:return`));
  const [stopping, setStopping] = useState<boolean | 'back'>(false);
  const [editing, setEditing] = useState<string | null>(null);
  const [pending, setPending] = useState(false);
  const [failed, setFailed] = useState<{ at: string; text: string } | null>(null);
  const busy = useRef(false);

  /** Одна запись за раз; true — удалась. `at` — где показать отказ. */
  const act = async (at: string, call: () => Outcome): Promise<boolean> => {
    if (busy.current) return false;
    busy.current = true;
    setPending(true);
    setFailed(null);
    try {
      await call();
      return true;
    } catch (error) {
      setFailed({ at, text: decodeIpcError(error).message });
      return false;
    } finally {
      busy.current = false;
      setPending(false);
    }
  };
  const failure = (at: string): ReactNode => failed?.at === at
    && <p role="alert" className="m-0 text-xs text-destructive [overflow-wrap:anywhere]">{F.failed} {failed.text}</p>;

  const agentLine = (id: string, attempt?: { vendor?: string | undefined; model?: string | null }): JSX.Element => {
    const agent = agents.find(item => item.id === id);
    return (
      <span className="min-w-0">
        <span className="font-medium">{agent?.name ?? id}</span>
        {agent !== undefined && <span className="text-xs text-muted-foreground"> · {ranWith(agent, attempt)}</span>}
      </span>
    );
  };

  const { work, attemptOf, stageState } = stageProgress(attempts);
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

  const stopOf = (reason: FlowWaitReason, wait: FlowWait | undefined): FlowStop =>
    // У паузы своих ожиданий нет: она относится к последней попытке этапа.
    ({ reason, attemptId: wait === undefined ? work.at(-1)?.id ?? null : 'attemptId' in wait ? wait.attemptId : null });
  const plain = (run_: ((stop: FlowStop) => Outcome) | undefined, label: string, key: string, at: string, stop: FlowStop): JSX.Element | null =>
    run_ === undefined ? null : <FlowButton key={key} pending={pending} data-flow-action={key} onClick={() => { void act(at, () => run_(stop)); }}>{label}</FlowButton>;

  const control = (action: Action, reason: FlowWaitReason, wait: FlowWait | undefined, at: string): ReactNode => {
    switch (action) {
      case 'answer': {
        const { onAnswer } = actions;
        if (wait?.reason !== 'question' || onAnswer === undefined) return null;
        const question = questions.find(item => item.id === wait.questionId);
        return question?.state === 'open'
          ? <div key={action} className="flex w-full min-w-0 flex-col items-start gap-1.5" data-flow-action={action}>
              {question.approval ? (
                <>
                  {/* Ответ «Approve» сверяет хост; всё остальное — замечания к плану. */}
                  <FlowButton pending={pending} data-flow-approve="" onClick={() => { void act(at, () => onAnswer(question.id, 'Approve')); }}>{F.approve}</FlowButton>
                  <div className="w-full"><Send label={F.reworkPlan} button={F.rework} pending={pending} draftKey={`${scope}:answer:${question.id}`} onSend={text => act(at, () => onAnswer(question.id, `Rework: ${text}`))} /></div>
                </>
              ) : <div className="w-full"><Send label={F.answer} button={F.send} options={question.options} pending={pending} draftKey={`${scope}:answer:${question.id}`} onSend={text => act(at, () => onAnswer(question.id, text))} /></div>}
            </div>
          : null;
      }
      case 'hint': {
        const { onHint, onChangeCriterion } = actions;
        if (wait?.reason !== 'criterion') return null;
        const id = wait.criterionId;
        const current_ = criteria.find(item => item.id === id)?.text;
        return (
          <div key={action} className="flex w-full min-w-0 flex-col gap-2" data-flow-action={action}>
            {onHint !== undefined && <Send label={F.hint} button={F.send} pending={pending} draftKey={`${scope}:hint:${id}`} onSend={text => act(at, () => onHint(id, text))} />}
            {onChangeCriterion !== undefined && id !== null && current_ !== undefined && (editing === id
              ? <Send label={F.criterionText} button={F.saveCriterion} initial={current_} pending={pending} onCancel={() => setEditing(null)}
                  onSend={async text => {
                    const saved = await act(at, () => onChangeCriterion(id, text));
                    if (saved) setEditing(null);
                    return saved;
                  }} />
              : <FlowButton pending={pending} className="self-start" data-flow-action="change-criterion" onClick={() => setEditing(id)}>{F.changeCriterion}</FlowButton>)}
          </div>
        );
      }
      case 'continue': return plain(actions.onContinue, F.continue, action, at, stopOf(reason, wait));
      case 'ask-again': return plain(actions.onAskAgain, F.askAgain, action, at, stopOf(reason, wait));
      case 'start-over': return plain(actions.onStartOver, F.startOver, action, at, stopOf(reason, wait));
      case 'allow-rework': return plain(actions.onAllowRework, F.allowRework, action, at, stopOf(reason, wait));
      case 'open-session': return plain(actions.onOpenSession, F.openSession, action, at, stopOf(reason, wait));
      case 'stop-process': return plain(actions.onStopProcess, F.stopProcess, action, at, stopOf(reason, wait));
    }
  };

  const note = 'm-0 text-xs text-muted-foreground [overflow-wrap:anywhere]';
  const stageName = (stage: keyof typeof F.stageName): string => F.stageName[stage];
  const detail = (wait: FlowWait | undefined, at: string): ReactNode => {
    switch (wait?.reason) {
      case 'question': {
        const question = questions.find(item => item.id === wait.questionId);
        return question && <p className="m-0 whitespace-pre-wrap text-sm [overflow-wrap:anywhere]">{question.text}</p>;
      }
      case 'limit': {
        // Участника обсуждения на ходу не меняют, поэтому выход называем словами. Реплика `reply:2` — второго участника, выводы — первого.
        const attempt = attempts.find(item => item.id === wait.attemptId);
        const talks = attempt?.stage === 'discuss' || attempt?.stage === 'findings';
        const talker = talks ? run.stages.filter(({ stage }) => stage === 'discuss')[attempt.stage === 'findings' ? 0 : Number(attempt.part?.split(':')[1]) - 1] : undefined;
        const spare = talker !== undefined && !talker.namedByHuman && [talker.agent, ...talker.spares].some(agent => agent !== attempt?.agent);
        return (
          <>
            <p className={note}>{wait.resetAt === null ? F.resetUnknown : <>{F.resets(new Date(wait.resetAt).toLocaleString(displayLocale(), { dateStyle: 'medium', timeStyle: 'short' }))} {F.resumes}</>}</p>
            {talks && <p className={note} data-limit-choice={spare ? 'spare' : 'anew'}>{spare ? F.limitSpare : F.limitAnew}</p>}
          </>
        );
      }
      case 'not-submitted': return wait.lastReply !== null && <p className={note}>{F.savedReply} {wait.lastReply}</p>;
      case 'criterion': return (
        <>
          <p className="m-0 text-sm [overflow-wrap:anywhere]">{wait.criterionId === null ? F.reviewRemarks : criteria.find(item => item.id === wait.criterionId)?.text}</p>
          {wait.unchanged === true && <p className="m-0 text-sm" data-flow-unchanged>{F.unchanged}</p>}
          {wait.failures.map((failure, index) => <p key={`${failure.attemptId}:${index}`} className={note}>{F.expected(failure.expected ?? '—', failure.actual ?? '—')}</p>)}
        </>
      );
      case 'rework': return <p className={note}>{F.reworks(wait.reworks)}</p>;
      case 'setup': return (
        <>
          <p className="m-0 text-sm [overflow-wrap:anywhere]">{F.stage(stageName(wait.stage))} · {agentLine(wait.agent)}</p>
          <p className={note}>{F.setupFix}</p>
          <p className={note}>{wait.detail}</p>
        </>
      );
      case 'capture': {
        const attempt = attempts.find(item => item.id === wait.attemptId);
        const path = attempt?.copyPath ?? null;
        return (
          <>
            {attempt !== undefined && <p className="m-0 text-sm">{F.stage(stageName(attempt.stage))}</p>}
            <ul className="m-0 flex list-none flex-col p-0">
              {wait.items.map((item, index) => <li key={index} className={note}>{F.contested[item.kind]}{item.path === null ? '' : `: ${item.path}`}. {F.fix[item.kind]}</li>)}
            </ul>
            {path !== null && <p className={note}>{F.copy} <code>{path}</code></p>}
            <p className={note}>{F.thenContinue}</p>
            {path !== null && actions.onOpenCopy !== undefined && (
              <FlowButton pending={pending} className="self-start" data-flow-action="open-copy" onClick={() => { void act(at, () => actions.onOpenCopy?.(path)); }}>{F.openCopy}</FlowButton>
            )}
          </>
        );
      }
      default: return null;
    }
  };

  /** Что ответил вендор: у лимита и у оборванной попытки это объясняет остановку. */
  const said = (reason: FlowWaitReason, wait: FlowWait | undefined): ReactNode => {
    if (reason !== 'limit' && reason !== 'interrupted') return null;
    const stopped = wait !== undefined && 'attemptId' in wait ? attempts.find(item => item.id === wait.attemptId) : work.findLast(item => item.state === 'interrupted');
    if (stopped?.deliveryUnknown === true) return <p className={note}>{F.deliveryUnknown}</p>;
    return stopped?.reason != null && <p className={note}>{F.vendorSaid(stopped.reason)}</p>;
  };

  const live = criteria.filter(item => item.removedAt === null);
  const checkOf = (id: string) => checks.findLast(item => item.criterionId === id && item.codeSha === run.headSha && item.criteriaVersion === criteriaVersion);
  const answered = questions.filter(item => item.state === 'answered');

  return (
    <section aria-label={F.title} className="flex min-w-0 flex-col gap-3" data-task-flow data-state={run.state}>
      <h3 className="m-0 text-sm font-semibold">{F.title}<span className="ml-2 text-xs font-normal text-muted-foreground">{run.releasedAt == null && (analysis && run.state === 'review' ? F.findings.ready : F.state[run.state])}</span></h3>

      {run.state === 'working' && current?.stage !== 'discuss' && current?.stage !== 'findings' && (
        <p className="m-0 text-sm [overflow-wrap:anywhere]" data-flow-now>
          {current === undefined ? F.preparing : <>{current.state === 'reserved' ? F.queued : F.now}: {agentLine(current.agent, current)}</>}
        </p>
      )}

      {reasons.map(({ reason, wait }, index) => {
        const at = `${reason}:${index}`;
        return (
          <div key={at} data-reason={reason} className={`flex min-w-0 flex-col gap-2 rounded-2xl border p-3 ${index === 0 ? 'border-primary bg-card' : 'border-border'}`}>
            <p className="m-0 text-sm font-medium [overflow-wrap:anywhere]">{waitText(reason)}</p>
            {detail(wait, at)}
            {said(reason, wait)}
            {/* Пока исход паузы не разобран, продолжать по прочим причинам нечего. */}
            {(run.state === 'waiting' || index === 0) && <div className="flex min-w-0 flex-wrap gap-1.5">{REASON_ACTIONS[reason].map(action => control(action, reason, wait, at))}</div>}
            {failure(at)}
          </div>
        );
      })}

      {run.state === 'stopping' && (
        <div className="flex min-w-0 flex-col gap-2 rounded-2xl border border-primary bg-card p-3" data-flow-stopping>
          <p className="m-0 text-sm [overflow-wrap:anywhere]">{F.stoppingNote}</p>
          <div className="flex flex-wrap gap-1.5">{plain(actions.onOpenSession, F.openSession, 'open-session', 'stopping', { reason: 'interrupted', attemptId: current?.id ?? null })}</div>
          {failure('stopping')}
        </div>
      )}

      {run.state === 'review' && !analysis && (
        <div className="flex min-w-0 flex-col gap-2 rounded-2xl border border-primary bg-card p-3" data-flow-result>
          <p className="m-0 whitespace-pre-wrap text-sm [overflow-wrap:anywhere]">{result ?? F.noResultText}</p>
          {run.releasedAt == null && <p className={note}>{F.publishes}</p>}
          <div className="flex flex-wrap gap-1.5">
            {actions.onAccept !== undefined && run.headSha !== null && (
              <FlowButton pending={pending} variant="default" data-flow-action="accept"
                onClick={() => { void act('result', () => actions.onAccept?.({ sha: run.headSha!, criteriaVersion })); }}>{F.accept}</FlowButton>
            )}
            {actions.onReturn !== undefined && returning !== true && (
              <FlowButton pending={pending} autoFocus={returning === 'back'} data-flow-action="return" onClick={() => setReturning(true)}>{F.return}</FlowButton>
            )}
          </div>
          {actions.onReturn !== undefined && returning === true && (
            <Send label={F.remark} button={F.sendBack} pending={pending} draftKey={`${scope}:return`} onCancel={() => setReturning('back')}
              onSend={async text => {
                const sent = await act('result', () => actions.onReturn?.(text));
                if (sent) setReturning(false);
                return sent;
              }} />
          )}
          {failure('result')}
        </div>
      )}

      {under}

      {run.branch !== null && <p className={note} data-flow-branch>{F.branch}: <code>{run.branch}</code>{run.branchSha === null ? '' : ` · ${run.branchSha.slice(0, 8)}`}</p>}

      {!full && !analysis && <div className="flex min-w-0 flex-col gap-1">
        <Heading>{F.stages}</Heading>
        <ol className="m-0 flex list-none flex-col p-0">
          {run.stages.filter(({ stage }) => stage !== 'discuss').map(({ stage, agent }) => {
            const state = stageState(stage);
            const attempt = attemptOf(stage);
            return (
              <li key={stage} data-stage={stage} data-stage-state={state} {...(state === 'now' ? { 'aria-current': 'step' as const } : {})}
                className="flex min-w-0 flex-wrap items-baseline gap-x-2 border-t border-border py-1.5 text-sm">
                <span className="w-28 shrink-0 font-medium">{stageName(stage)}</span>
                <span className="min-w-0 flex-1 basis-40 [overflow-wrap:anywhere]">{agentLine(attempt?.agent ?? agent, attempt)}</span>
                <span className="text-xs text-muted-foreground">{F.stageState[state]}</span>
              </li>
            );
          })}
        </ol>
        {silent.length > 0 && <p className={note} data-flow-no-helpers>{F.noHelpers(silent.join(', '))}</p>}
      </div>}

      {(live.length > 0 || actions.onAddCriterion !== undefined) && (
        <div className="flex min-w-0 flex-col gap-1">
          <Heading>{analysis ? S.flow.proposal.cover : S.flow.proposal.criteria}</Heading>
          <ul className="m-0 flex list-none flex-col p-0">
            {live.map(criterion => {
              const check = checkOf(criterion.id);
              const verdict = check?.verdict ?? 'not-checked';
              return (
                <li key={criterion.id} data-verdict={verdict} className="flex min-w-0 flex-col border-t border-border py-1.5 text-sm">
                  <span className="flex min-w-0 items-start gap-2">
                    <span className="min-w-0 flex-1 [overflow-wrap:anywhere]">{criterion.text}</span>
                    {!analysis && <span className={`shrink-0 text-xs ${verdict === 'fail' ? 'text-destructive' : 'text-muted-foreground'}`}>{F.verdict[verdict]}</span>}
                  </span>
                  {verdict === 'fail' && check !== undefined && <p className={note}>{F.expected(check.expected ?? '—', check.actual ?? '—')}</p>}
                </li>
              );
            })}
          </ul>
          {actions.onAddCriterion !== undefined && (
            <AddCriterion draftKey={`${scope}:criterion`} pending={pending} onAdd={text => act('criterion', () => actions.onAddCriterion?.(text))} />
          )}
          {failure('criterion')}
        </div>
      )}

      {!full && returns.length > 0 && (
        <div className="flex min-w-0 flex-col gap-1" data-flow-returns>
          <Heading>{F.returns}</Heading>
          {returns.map((item, at) => (
            <div key={item.attemptId} className={note}>
              {returns.length > 1 && `${F.returnN(at + 1)} · `}{F.round(item.round)} · {F.stageName[item.stage]}
              <ul className="m-0 list-disc pl-4">{item.remarks.map((remark, line) => <li key={line} className="whitespace-pre-wrap [overflow-wrap:anywhere]">{remark}</li>)}</ul>
            </div>
          ))}
        </div>
      )}
      {answered.length > 0 && (
        <div className="flex min-w-0 flex-col gap-1">
          <Heading>{F.answered}</Heading>
          {/* У утверждения плана помним решение и замечание: сам план в каждой версии повторялся бы целиком. */}
          {answered.map(question => <p key={question.id} className={`${note} whitespace-pre-wrap`}>{question.approval
            ? question.answer === 'Approve' ? F.approved : F.reworked(question.answer?.replace(/^Rework: /, '') ?? '')
            : <>{question.text} — {question.answer}</>}</p>)}
        </div>
      )}

      {actions.onStop !== undefined && ['working', 'waiting', 'paused'].includes(run.state) && (
        <div className="flex min-w-0 flex-col gap-1.5">
          {stopping === true ? (
            <>
              <p className={note}>{F.stopNote}</p>
              <div className="flex flex-wrap gap-1.5">
                <FlowButton pending={pending} variant="destructive" data-flow-action="stop-confirm"
                  onClick={() => { void act('stop', () => actions.onStop?.()).then(done => { if (done) setStopping(false); }); }}>{F.stopConfirm}</FlowButton>
                <FlowButton pending={false} variant="ghost" autoFocus onClick={() => setStopping('back')}>{S.common.cancel}</FlowButton>
              </div>
            </>
          ) : <FlowButton pending={pending} className="self-start" autoFocus={stopping === 'back'} data-flow-action="stop" onClick={() => setStopping(true)}>{F.stop}</FlowButton>}
          {failure('stop')}
        </div>
      )}
    </section>
  );
}
