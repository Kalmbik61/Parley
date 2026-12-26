/**
 * Полный вид задачи команды (этап 7.7б): схема этапов, помощники агентов, круги и журнал. Решения — в `TaskFlow`, он
 * приходит дочерним узлом. Помощников берём из ленты сессии этапа, круги и журнал — из истории задачи: чего нет в
 * источнике, того здесь не придумываем. Попытки и помощники — только текущего круга.
 */
import { useEffect, useState, type ReactNode } from 'react';
import { refKey, type FeedItem, type SessionRef, type TaskEventView, type TaskFlowView } from '@parley/protocol';
import type { ParleyBridge } from '../../shared/bridge.js';
import { displayLocale } from '../../shared/app-locale.js';
import { S } from '../../shared/strings.js';
import { openAgentCard } from '../chat/open-agent.js';
import { useFeedStore } from '../chat/store.js';
import { Button } from '../ui/button.js';
import { stopText } from './stop-text.js';
import { stageProgress, type TaskFlowAgent } from './TaskFlow.js';
import { eventText } from './TaskHistory.js';
import type { FlowTask } from './task-model.js';

type Helper = Extract<FeedItem, { kind: 'agent' }>;
type Run = NonNullable<TaskFlowView['run']>;
type Attempt = TaskFlowView['attempts'][number];

/** Подписки на ленты сессий этапов круга. Поздно появившийся журнал помощника приезжает сам. */
function useHelpers(projectPath: string, attempts: readonly Attempt[]): { attempt: Attempt; ref: SessionRef; helpers: Helper[] }[] {
  const sessions = attempts.flatMap(attempt => (attempt.workId === null || attempt.sessionId === null ? []
    : [{ attempt, ref: { projectPath, workId: attempt.workId, sessionId: attempt.sessionId } }]));
  // Продолжение берёт ту же сессию: подписка и список — по сессии, а не по попытке.
  const unique = [...new Map(sessions.map(item => [refKey(item.ref), item])).values()];
  const keys = unique.map(item => refKey(item.ref)).join('\n');
  useEffect(() => {
    const { open, close } = useFeedStore.getState();
    for (const { ref } of unique) open(ref, true);
    return () => { for (const { ref } of unique) close(ref, true); };
  }, [keys]);
  const feeds = useFeedStore(state => state.feeds);
  return unique.map(item => ({ ...item, helpers: (feeds[refKey(item.ref)]?.items ?? []).filter((entry): entry is Helper => entry.kind === 'agent') }));
}

/** История задачи целиком: читается заново, когда движок двигает позицию журнала. */
function useJournal(bridge: ParleyBridge, projectId: string, taskId: string, seq: number): { events: TaskEventView[]; failed: boolean } {
  const [state, setState] = useState<{ events: TaskEventView[]; failed: boolean }>({ events: [], failed: false });
  useEffect(() => {
    let stale = false;
    void (async () => {
      const events: TaskEventView[] = [];
      let after: number | undefined;
      do {
        const page = await bridge.call('tasks.history', { projectId, taskId, ...(after === undefined ? {} : { after }) });
        events.push(...page.events);
        after = page.nextAfter ?? undefined;
      } while (after !== undefined && !stale);
      if (!stale) setState({ events, failed: false });
    })().catch(() => { if (!stale) setState(current => ({ ...current, failed: true })); });
    return () => { stale = true; };
  }, [bridge, projectId, taskId, seq]);
  return state;
}

/** Когда шёл круг: от первого начала до последнего конца; идущий — без конца. */
function roundTime(attempts: TaskFlowView['runAttempts']): string {
  const starts = attempts.map(item => Date.parse(item.startedAt ?? item.createdAt));
  if (starts.length === 0) return '';
  const day = (at: number): string => new Date(at).toLocaleString(displayLocale(), { dateStyle: 'short', timeStyle: 'short' });
  const from = day(Math.min(...starts));
  if (attempts.some(item => item.endedAt === null)) return `${from} – …`;
  return `${from} – ${day(Math.max(...attempts.map(item => Date.parse(item.endedAt!))))}`;
}

/** Строка журнала; '' — запись служебная, человеку она ничего не говорит. */
export function journalText(event: TaskEventView): string {
  const words = S.flow.team.full.journal;
  const flow = event.data?.['flow'];
  if (typeof flow !== 'string') return eventText(event);
  if (!(flow in words)) return '';
  const { stage, reason } = event.data as { stage?: unknown; reason?: unknown };
  const detail = typeof stage === 'string' && stage in S.flow.team.stageName ? S.flow.team.stageName[stage as keyof typeof S.flow.team.stageName]
    : typeof reason === 'string' && reason in S.flow.team.reason ? stopText(reason as keyof typeof S.flow.team.reason) : '';
  const text = words[flow as keyof typeof words];
  return detail === '' ? text : `${text}: ${detail}`;
}

const Heading = ({ children }: { children: ReactNode }): JSX.Element => <h4 className="m-0 text-xs font-medium text-muted-foreground">{children}</h4>;
const note = 'm-0 text-xs text-muted-foreground [overflow-wrap:anywhere]';

export function TaskWork({ bridge, projectPath, task, seq, view, run, agents, children }: {
  bridge: ParleyBridge; projectPath: string; task: FlowTask; seq: number; view: TaskFlowView; run: Run;
  agents: readonly TaskFlowAgent[]; children: ReactNode;
}): JSX.Element {
  const W = S.flow.team.full;
  const { work, attemptOf, stageState } = stageProgress(view.attempts);
  /** Участников и реплики анализа показывает `Discussion`: схема повторила бы их. */
  const analysis = run.route === 'analysis';
  const sessions = useHelpers(projectPath, work);
  const { events, failed } = useJournal(bridge, task.projectId, task.id, seq);
  const agentOf = (id: string): TaskFlowAgent | undefined => agents.find(item => item.id === id);
  const helpersOf = (stage: string): number => sessions.filter(item => work.some(attempt => attempt.stage === stage
    && attempt.sessionId === item.ref.sessionId)).reduce((sum, item) => sum + item.helpers.length, 0);
  const silent = [...new Set(run.stages.flatMap(({ stage, agent }) => {
    // Участники анализа делят один этап: попытка не скажет, чья она.
    const found = agentOf((analysis ? undefined : attemptOf(stage)?.agent) ?? agent);
    return found !== undefined && !found.reportsHelpers ? [found.vendor] : [];
  }))];
  const listed = sessions.flatMap(item => item.helpers.map(helper => ({ ...item, helper })));
  const rounds = Array.from({ length: run.round }, (_, at) => at + 1);
  const rows = events.map(event => ({ event, text: journalText(event) })).filter(row => row.text !== '');

  return (
    <div className="flex min-w-0 flex-col gap-3" data-task-work="">
      {!analysis && <section className="flex min-w-0 flex-col gap-1" aria-label={W.scheme}>
        <Heading>{W.scheme}</Heading>
        <ol className="m-0 flex list-none flex-wrap items-stretch gap-2 p-0">
          {run.stages.map(({ stage, agent }) => {
            const state = stageState(stage);
            const attempt = attemptOf(stage);
            const found = agentOf(attempt?.agent ?? agent);
            const returns = view.returns.filter(item => item.stage === stage).length;
            const helpers = helpersOf(stage);
            return (
              <li key={stage} data-stage={stage} data-stage-state={state} {...(state === 'now' ? { 'aria-current': 'step' as const } : {})}
                className={`flex min-w-0 flex-1 basis-40 flex-col gap-0.5 rounded-2xl border p-3 text-sm ${state === 'now' || state === 'problem' ? 'border-primary bg-card' : 'border-border'}`}>
                <span className="font-medium">{S.flow.proposal.stage[stage as keyof typeof S.flow.proposal.stage]}</span>
                <span className="[overflow-wrap:anywhere]">{found?.name ?? agent}</span>
                {found !== undefined && <span className={note}>{found.vendor} · {attempt?.model ?? found.model}</span>}
                <span className={note}>{S.flow.team.stageState[state]}</span>
                {returns > 0 && <span className={note}>{W.returns(returns)}</span>}
                {helpers > 0 && <span className={note}>{W.helperCount(helpers)}</span>}
              </li>
            );
          })}
          <li className="flex min-w-0 flex-1 basis-40 items-center rounded-2xl border border-dashed border-border p-3 text-sm">{W.you}</li>
        </ol>
      </section>}

      {children}

      <section className="flex min-w-0 flex-col gap-1.5" aria-label={W.helpers}>
        <Heading>{W.helpers}</Heading>
        {listed.length === 0 && silent.length === 0 && <p className={note}>{W.noHelpersYet}</p>}
        {silent.length > 0 && <p className={note} data-flow-no-helpers>{S.flow.team.noHelpers(silent.join(', '))}</p>}
        {listed.map(({ attempt, ref, helper }) => (
          <article key={`${refKey(ref)}:${helper.id}`} data-helper={helper.status} className="flex min-w-0 flex-col gap-1 rounded-xl border border-border p-3 text-sm">
            <span className="flex min-w-0 flex-wrap items-baseline gap-x-2">
              <span className="min-w-0 flex-1 font-medium [overflow-wrap:anywhere]">{helper.description ?? helper.agentType ?? W.helpers}</span>
              <span className="text-xs text-muted-foreground">{W.helperStatus[helper.status]}</span>
            </span>
            <span className={note}>{[S.flow.proposal.stage[attempt.stage as keyof typeof S.flow.proposal.stage], helper.agentType, helper.model,
              helper.toolCount > 0 ? W.tools(helper.toolCount) : null].filter(Boolean).join(' · ')}</span>
            {helper.prompt !== null && <details className="text-xs"><summary>{W.brief}</summary><p className="m-0 whitespace-pre-wrap [overflow-wrap:anywhere]">{helper.prompt}</p></details>}
            {helper.result !== undefined
              ? <p className="m-0 line-clamp-4 whitespace-pre-wrap text-xs [overflow-wrap:anywhere]">{helper.result}</p>
              : helper.status !== 'running' && <p className={note}>{W.noResult}</p>}
            {helper.agentId !== null && (
              <Button type="button" size="xs" variant="ghost" className="self-start" onClick={() => openAgentCard(ref, helper.agentId!)}>{W.show}</Button>
            )}
          </article>
        ))}
        {listed.length > 0 && <p className={note}>{W.directOnly}</p>}
      </section>

      <section className="flex min-w-0 flex-col gap-1" aria-label={W.rounds}>
        <Heading>{W.rounds}</Heading>
        {rounds.map(round => {
          // Круги нумеруются по задаче, а не по запуску: Return из Done открывает новый запуск, номер растёт дальше.
          const mine = events.filter(event => event.round === round);
          // Возврат человека начинает следующий круг: замечание записано на нём.
          const returnOf = (at: number): string | undefined => {
            const found = events.findLast(event => event.data?.['decision'] === 'return' && event.round === at);
            return typeof found?.data?.['note'] === 'string' ? found.data['note'] : undefined;
          };
          const got = returnOf(round);
          const back = round < run.round ? returnOf(round + 1) : undefined;
          const spent = roundTime((view.runAttempts ?? []).filter(item => item.round === round));
          const remarks = view.returns.filter(item => item.round === round);
          const gave = mine.filter(event => event.data?.['flow'] === 'stage-finished');
          return (
            <details key={round} open={round === run.round} data-round={round} className="rounded-xl border border-border px-3 py-2 text-sm">
              <summary className="min-w-0 [overflow-wrap:anywhere]">
                <span className="font-medium">{W.round(round)}</span>
                {spent !== '' && <span className="ml-2 text-xs text-muted-foreground" data-round-time="">{spent}</span>}
                {back !== undefined && <span className="ml-2 text-xs" data-round-returned="">{W.returned(back)}</span>}
              </summary>
              <dl className="m-0 grid grid-cols-[90px_minmax(0,1fr)] gap-x-2 gap-y-1 pt-1 [overflow-wrap:anywhere]">
                <dt className="text-muted-foreground">{W.got}</dt>
                <dd className="m-0">{got ?? W.gotTask}</dd>
                {remarks.length > 0 && <>
                  <dt className="text-muted-foreground">{W.remarks}</dt>
                  <dd className="m-0">{remarks.map(item => <p key={item.attemptId} className="m-0 whitespace-pre-wrap">{S.flow.team.stageName[item.stage]}: {item.remarks.join('\n')}</p>)}</dd>
                </>}
                <dt className="text-muted-foreground">{W.gave}</dt>
                <dd className="m-0">{gave.length === 0 ? W.nothing
                  : gave.map(event => S.flow.team.stageName[event.data!['stage'] as keyof typeof S.flow.team.stageName]).join(', ')}</dd>
              </dl>
            </details>
          );
        })}
      </section>

      <section className="flex min-w-0 flex-col gap-1" aria-label={W.log}>
        <Heading>{W.log}</Heading>
        {failed && <p role="status" className="m-0 text-xs text-destructive">{W.logFailed}</p>}
        <ul className="m-0 flex list-none flex-col gap-0.5 p-0 text-xs">
          {rows.map(({ event, text }) => (
            <li key={event.seq} className="[overflow-wrap:anywhere]">
              <span className="mr-2 text-muted-foreground">{new Date(event.at).toLocaleString(displayLocale(), { dateStyle: 'short', timeStyle: 'short' })}</span>{text}
            </li>
          ))}
        </ul>
      </section>
    </div>
  );
}
