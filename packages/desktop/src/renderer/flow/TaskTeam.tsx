/**
 * Команда агентов на карточке (этап 7): предложение до Start и ход работы после. Состояние читает `tasks.flow.get`,
 * любое действие отвечает свежим — его и показываем. Что делать по каждой остановке, рисуют `Proposal` и `TaskFlow`.
 */
import { useEffect, useRef, useState } from 'react';
import { toast } from 'sonner';
import type { TaskFlowView } from '@parley/protocol';
import type { FlowProposalContent } from '@parley/core';
import type { ParleyBridge } from '../../shared/bridge.js';
import { decodeIpcError } from '../../shared/ipc-error.js';
import { S } from '../../shared/strings.js';
import { applyFocusTarget, buildFocusTargetDeps } from '../attention/focus-target.js';
import { Button } from '../ui/button.js';
import { ChangeTeam } from './ChangeTeam.js';
import { Discussion, implementQuestion } from './Discussion.js';
import { FlowCopies } from './FlowCopies.js';
import { MoveDialog } from './MoveDialog.js';
import { Proposal } from './Proposal.js';
import { waitText, waitsOnScreen } from './stop-text.js';
import { Send, TaskFlow, type FlowStop, type TaskFlowActions } from './TaskFlow.js';
import { TaskWork } from './TaskWork.js';
import { offerAcceptUndo, type MoveAnswer, type MoveQuestion } from './task-actions.js';
import type { FlowTask } from './task-model.js';

type Answer = MoveAnswer | null;
type Command = { projectId: string; commandId: string; taskId: string };

export function TaskTeam({ bridge, projectPath, task, seq, wide = false }: {
  bridge: ParleyBridge; projectPath: string; task: FlowTask;
  /** Позиция журнала проекта: движок двигает её, и состояние читается заново. */
  seq: number;
  /** Панель раскрыта на всю область: схема этапов, помощники, круги и журнал. */
  wide?: boolean | undefined;
}): JSX.Element | null {
  const [view, setView] = useState<TaskFlowView | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [question, setQuestion] = useState<(MoveQuestion & { answer(value: Answer): void }) | null>(null);
  const latest = useRef(view);
  latest.current = view;
  const taskRef = useRef(task);
  taskRef.current = task;
  /** Правки предложения идут по одной: каждая берёт версию из ответа прежней. */
  const chain = useRef<Promise<void>>(Promise.resolve());
  const [sending, setSending] = useState(false);
  const starting = useRef(false);
  const [draft, setDraft] = useState<FlowProposalContent | null>(null);
  const projectId = task.projectId;
  const taskId = task.id;

  useEffect(() => {
    let stale = false;
    // Отказ чтения оставляет прежнее: хост без команды просто не показывает раздел.
    void bridge.call('tasks.flow.get', { projectId, taskId }).then(next => { if (!stale && typeof next === 'object' && next !== null) setView(next); }, () => {});
    return () => { stale = true; };
  }, [bridge, projectId, taskId, seq]);

  const command = (): Command => ({ projectId, taskId, commandId: crypto.randomUUID() });
  const apply = async (call: Promise<TaskFlowView>): Promise<void> => {
    const next = await call;
    latest.current = next;
    setView(next);
  };
  /** Кнопки `Proposal` причину отказа не показывают сами — она строкой над ними. */
  /** Второй щелчок по той же кнопке дал бы конфликт версий поверх уже сделанного. */
  const once = (call: () => Promise<void>): void => {
    if (starting.current) return;
    starting.current = true;
    void guarded(call).finally(() => { starting.current = false; });
  };
  const guarded = (call: () => Promise<void>): Promise<void> => {
    chain.current = chain.current.then(async () => {
      setError(null);
      try {
        await call();
      } catch (failure) {
        setError(decodeIpcError(failure).message);
      }
    });
    return chain.current;
  };
  const ask = (asked: MoveQuestion): Promise<Answer> =>
    new Promise(resolve => setQuestion({ ...asked, answer: value => { setQuestion(null); resolve(value); } }));

  const proposal = view?.proposal ?? null;
  const run = view?.run ?? null;
  if (view === null || (proposal === null && run === null)) return null;
  // Предложение после Start остаётся у хоста: показываем его, только пока по нему можно что-то сделать.
  const open = (run === null || run.releasedAt !== null) && proposal?.state !== 'dismissed' && task.column === 'backlog';
  const agents = view.agents.map(agent => ({ ...agent, model: agent.model ?? S.flow.team.defaultModel }));

  const content = draft ?? proposal?.content ?? null;
  // Команда спросила ещё при разборе: вопрос и ответ нужны до предложения.
  const asked = view.questions.find(item => item.state === 'open' && (run === null || item.attemptId === proposal?.attempt?.id));
  const change = (next: FlowProposalContent): void => {
    setDraft(next);
    // «Изменить проект» без единого критерия хост не примет: правка ждёт здесь, пока человек его не допишет.
    if (next.route !== 'analysis' && next.criteria.length === 0) return;
    void guarded(async () => {
      const { version } = latest.current!.proposal!;
      await apply(bridge.call('tasks.flow.edit', { ...command(), version, content: next }));
    }).finally(() => setDraft(current => (current === next ? null : current)));
  };

  const resume = (kind: 'continue' | 'ask-again' | 'start-over' | 'hint' | 'allow-rework', stop: FlowStop, note?: string): Promise<void> =>
    apply(bridge.call('tasks.flow.continue', { ...command(), kind, reason: stop.reason, attemptId: stop.attemptId, ...(note === undefined ? {} : { note }) }));
  const attemptOf = (stop: FlowStop) => view.attempts.find(item => item.id === stop.attemptId)
    ?? view.attempts.findLast(item => ['starting', 'running', 'submitted', 'unknown'].includes(item.state));
  const openSession = (attempt: Pick<TaskFlowView['attempts'][number], 'workId' | 'sessionId'> | undefined, reason: string | null): void => {
    // Нечего открыть (прежний хост скрытых рабочих пространств не отдаёт) — причина строкой.
    if (attempt?.workId == null || attempt.sessionId == null
      || !applyFocusTarget({ kind: 'session', ref: { projectPath, workId: attempt.workId, sessionId: attempt.sessionId }, ...(waitsOnScreen(reason) ? { view: 'terminal' } : {}) }, buildFocusTargetDeps())) {
      throw new Error(S.flow.team.noSession);
    }
  };
  const result = (): { projectId: string; commandId: string; taskId: string; runId: string; codeSha: string; criteriaVersion: number } => {
    const shown = latest.current!;
    return { ...command(), runId: shown.run!.id, codeSha: shown.run!.headSha!, criteriaVersion: shown.criteriaVersion };
  };
  const accept = async (shown: ReturnType<typeof result> & { branchSha?: string | null }): Promise<void> => {
    await apply(bridge.call('tasks.flow.accept', shown));
    offerAcceptUndo(() => {
      void bridge.call('tasks.undoMove', { projectId, commandId: crypto.randomUUID(), moveCommandId: shown.commandId }).catch(() => toast(S.flow.panel.conflict));
    });
  };
  /** Ветку сдвинули после проверки: без слова человека ничего не принимаем и не продолжаем. */
  const moved = (failure: unknown): { branchSha: string | null } | null => {
    const { data } = decodeIpcError(failure);
    return data?.['code'] === 'flow-branch-moved' ? { branchSha: (data['branchSha'] as string | null | undefined) ?? null } : null;
  };

  const actions: TaskFlowActions = {
    onAnswer: (questionId, answer) => apply(bridge.call('tasks.flow.answer', { ...command(), questionId, answer })),
    onContinue: stop => resume('continue', stop),
    onAskAgain: stop => resume('ask-again', stop),
    onStartOver: stop => resume('start-over', stop),
    onHint: (_criterionId, note) => resume('hint', { reason: 'criterion', attemptId: null }, note),
    onAllowRework: stop => resume('allow-rework', stop),
    onChangeCriterion: (criterionId, text) => apply(bridge.call('tasks.flow.criteria', {
      ...command(), version: taskRef.current.version,
      criteria: latest.current!.criteria.filter(item => item.removedAt === null).map(item => ({ id: item.id, text: item.id === criterionId ? text : item.text })),
    })),
    onOpenSession: stop => openSession(attemptOf(stop), stop.reason),
    onStopProcess: stop => apply(bridge.call('tasks.flow.stopProcess', { projectId, taskId, attemptId: attemptOf(stop)?.id ?? '' })),
    onOpenCopy: async path => {
      const attemptId = view.attempts.find(item => item.copyPath === path)?.id ?? '';
      const copy = await bridge.call('tasks.flow.copy', { projectId, taskId, attemptId });
      await bridge.app.openPath(copy.path);
    },
    onAddCriterion: run?.releasedAt === null && ['working', 'waiting', 'paused'].includes(run.state) ? text => apply(bridge.call('tasks.flow.criteria', {
      ...command(), version: taskRef.current.version,
      criteria: [...latest.current!.criteria.filter(item => item.removedAt === null).map(({ id, text }) => ({ id, text })), { text }],
    })) : undefined,
    onStop: () => apply(bridge.call('tasks.flow.stop', { ...command(), runId: latest.current!.run!.id, to: 'backlog' })),
    onAccept: async ({ sha, criteriaVersion }) => {
      const shown = { ...result(), codeSha: sha, criteriaVersion };
      try {
        await accept(shown);
      } catch (failure) {
        const branch = moved(failure);
        if (branch === null) throw failure;
        if (await ask({ title: S.flow.team.branchMoved, text: decodeIpcError(failure).message, note: false, confirm: S.flow.team.acceptChecked }) === null) return;
        await accept({ ...shown, commandId: crypto.randomUUID(), branchSha: branch.branchSha });
      }
    },
    onReturn: async remark => {
      const column = taskRef.current.column === 'done' ? 'done' as const : 'review' as const;
      const shown = { ...result(), version: taskRef.current.version, column, remark };
      try {
        await apply(bridge.call('tasks.flow.return', shown));
      } catch (failure) {
        const branch = moved(failure);
        if (branch === null) throw failure;
        const answer = await ask({
          title: S.flow.team.branchMoved, text: decodeIpcError(failure).message, note: false, confirm: S.flow.team.fromChecked,
          ...(branch.branchSha === null ? {} : { alternative: S.flow.team.fromBranch }),
        });
        if (answer === null) throw failure;
        await apply(bridge.call('tasks.flow.return', {
          ...shown, commandId: crypto.randomUUID(), branchSha: branch.branchSha, from: answer.alternative === true ? 'branch' : 'checked',
        }));
      }
    },
  };

  const change_ = run === null ? null : (
    <ChangeTeam key={run.id} run={run} attempts={view.attempts} agents={agents}
      onStages={(stages, attemptId) => apply(bridge.call('tasks.flow.change', { ...command(), runId: run.id, attemptId, stages }))}
      onResume={() => apply(bridge.call('tasks.flow.resume', { ...command(), version: taskRef.current.version, runId: run.id }))} />
  );

  const { discussion } = view;
  const analysis = run?.route === 'analysis';
  const findings = discussion?.findings ?? null;
  // Выводы ждут человека или уже прочитаны; после «Implement» они остаются только для чтения.
  const decides = analysis && findings !== null && (task.column === 'done' || (task.column === 'review' && run.releasedAt === null));
  // Изменение обсуждают до плана: пока его не начали делать, разговор и выводы стоят над командой, и план утверждают, видя их.
  const discusses = run?.route === 'analysis-change' && run.round === 1 && !view.attempts.some(({ stage }) => stage === 'split' || stage === 'develop');
  const talking = run !== null && run.releasedAt === null && (analysis || discusses);
  const talk = (discussion !== null || talking) && (
    <Discussion discussion={discussion} agents={agents} {...(talking ? { stages: run.stages.filter(({ stage }) => stage === 'discuss'), attempts: view.attempts } : {})}
      {...(decides ? {
        onImplement: () => { void guarded(async () => {
          const answer = await ask(implementQuestion(`${task.number} ${task.title}`, findings));
          if (answer === null) return;
          await apply(bridge.call('tasks.flow.implement', {
            ...command(), version: taskRef.current.version, runId: run.id, column: taskRef.current.column === 'done' ? 'done' : 'review',
            attemptId: findings.attemptId, option: answer.option ?? null, ...(answer.note === '' ? {} : { note: answer.note }),
          }));
        }); },
        ...(task.column === 'review' ? { onClose: () => once(() => apply(bridge.call('tasks.flow.closeFindings', { ...command(), version: taskRef.current.version, runId: run.id }))) } : {}),
      } : {})} />
  );

  // Пока идёт новый разбор, прежнее предложение не показываем: его «Start» хост отклонит.
  const parsing = proposal?.state === 'parsing';
  // Агент разбора ещё жив: заново начинают только после остановки, иначе хост откажет.
  const live = ['running', 'submitted', 'unknown'].includes(proposal?.attempt?.state ?? '');
  const halted = proposal?.reason != null && proposal.reason !== 'question';

  // Чего ждут от человека — вопрос, запрос, план, результат на приёмке, — в полном виде стоит первым, выводы сразу под ним.
  const demands = run !== null && run.releasedAt === null && (run.waits.length > 0 || run.state === 'paused' || (run.state === 'review' && !analysis));
  const first = wide && demands;

  return (
    <div className="flex min-w-0 flex-col gap-2" data-task-team="">
      {/* Остановленную команду прежде всего продолжают. */}
      {run?.canResume === true && change_}
      {error !== null && <p role="alert" className="text-xs text-destructive [overflow-wrap:anywhere]">{error}</p>}
      {open && proposal !== null && (content === null || parsing || proposal.reason !== null) && (
        <div className="flex flex-col gap-1.5 rounded-lg border border-border p-3 text-sm" data-team-parsing={proposal.state}>
          <span>{proposal.reason === null ? S.flow.team.parsing : waitText(proposal.reason)}</span>
          {(proposal.reason === 'limit' || proposal.reason === 'interrupted') && proposal.attempt?.reason != null && (
            <p className="m-0 text-xs text-muted-foreground [overflow-wrap:anywhere]">{S.flow.team.vendorSaid(proposal.attempt.reason)}</p>
          )}
          {proposal.reason === 'interrupted' && proposal.attempt?.deliveryUnknown === true && <p className="m-0 text-xs text-muted-foreground">{S.flow.team.deliveryUnknown}</p>}
          {proposal.reason === 'limit' && proposal.attempt?.resetUnknown === true && <p className="m-0 text-xs text-muted-foreground">{S.flow.team.resetUnknown}</p>}
          {asked !== undefined && (
            <div className="flex min-w-0 flex-col gap-1.5" data-flow-action="answer">
              <p className="m-0 [overflow-wrap:anywhere]">{asked.text}</p>
              <Send key={asked.id} draftKey={`${taskId}:answer:${asked.id}`} label={S.flow.team.answer} button={S.flow.team.send} options={asked.options} pending={sending} onSend={async text => {
                let sent = false;
                setSending(true);
                await guarded(async () => { await apply(bridge.call('tasks.flow.answer', { ...command(), questionId: asked.id, answer: text })); sent = true; });
                setSending(false);
                return sent;
              }} />
            </div>
          )}
          <div className="flex flex-wrap gap-1.5">
            {/* Агент жив и ждёт в своём терминале: разрешения, доверия к папке, пустой строки ввода или сброса лимита. */}
            {proposal.attempt !== null && proposal.action !== 'stop-process'
              && (proposal.reason === 'permission' || proposal.reason === 'draft' || (proposal.reason === 'limit' && live)) && (
              <Button type="button" size="sm" data-flow-action="open-session"
                onClick={() => { void guarded(async () => { openSession(proposal.attempt!, proposal.reason); }); }}>{S.flow.team.openSession}</Button>
            )}
            {/* Процесс разбора жив или неизвестен: сначала остановить его, заново — после этого. */}
            {proposal.attempt !== null && (proposal.action === 'stop-process' || (proposal.reason === 'limit' && live)) && (
              <Button type="button" size="sm" variant={proposal.action === 'stop-process' ? 'default' : 'outline'} data-flow-action="stop-process"
                onClick={() => once(() => apply(bridge.call('tasks.flow.stopProcess', { projectId, taskId, attemptId: proposal.attempt!.id })))}>{S.flow.team.stopProcess}</Button>
            )}
            {halted && proposal.action !== 'stop-process' && proposal.reason !== 'permission' && proposal.reason !== 'draft' && !(proposal.reason === 'limit' && live)
              && (content === null || parsing) && (
              <Button type="button" size="sm"
                onClick={() => once(() => apply(bridge.call('tasks.flow.request', { ...command(), version: taskRef.current.version })))}>{S.flow.team.startOver}</Button>
            )}
            {/* Отказаться от команды можно всегда; у готового предложения эта кнопка стоит под ним. */}
            {(content === null || parsing) && (
              <Button type="button" size="sm" variant="ghost" data-flow-action="dismiss"
                onClick={() => once(() => apply(bridge.call('tasks.flow.dismiss', { ...command(), version: latest.current!.proposal!.version })))}>{S.flow.proposal.dismiss}</Button>
            )}
          </div>
        </div>
      )}
      {open && proposal !== null && content !== null && !parsing && (
        <Proposal proposal={content} agents={agents} onChange={change} again={run?.canResume === true}
          onStart={() => once(() => apply(bridge.call('tasks.flow.start', { ...command(), version: taskRef.current.version, proposalVersion: latest.current!.proposal!.version })))}
          onDismiss={() => { void guarded(() => apply(bridge.call('tasks.flow.dismiss', { ...command(), version: latest.current!.proposal!.version }))); }} />
      )}
      {/* Отпущенный после Stop или отказа запуск ничего не держит и ни о чём не говорит. */}
      {(analysis || discusses) && !first && talk}
      {run !== null && (wide || !(run.releasedAt !== null && run.state === 'stopping')) && (() => {
        // Остановленный запуск решений не ждёт: в узкой панели его нет, в полном виде остаётся ход работы.
        // Остановленный или прочитанный анализ целиком показывает `talk`.
        const flow = (analysis ? run.releasedAt !== null : run.releasedAt !== null && run.state === 'stopping') ? null : (
          <TaskFlow run={run} criteriaVersion={view.criteriaVersion} attempts={view.attempts.filter(item => item.stage !== 'parse')} criteria={view.criteria}
            checks={view.checks} questions={view.questions} result={view.result} returns={view.returns} agents={agents} actions={run.releasedAt === null ? actions : {}}
            scope={taskId} full={wide} under={first && (analysis || discusses) ? talk : null} />
        );
        return wide ? <TaskWork bridge={bridge} projectPath={projectPath} task={taskRef.current} seq={seq} view={view} run={run} agents={agents} change={run.canResume === true ? null : change_} first={first}>{flow}</TaskWork>
          : <>{flow}{run.canResume !== true && change_}</>;
      })()}
      {!analysis && !discusses && talk}
      <FlowCopies bridge={bridge} projectId={projectId} taskId={taskId} copies={view.copies ?? []}
        onRemoved={() => { void guarded(() => apply(bridge.call('tasks.flow.get', { projectId, taskId }))); }} />
      {question !== null && <MoveDialog question={question} onAnswer={question.answer} />}
    </div>
  );
}
