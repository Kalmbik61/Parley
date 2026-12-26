/**
 * Полный вид задачи команды (этап 7.7б): схема этапов, помощники агентов, круги и журнал. Решения — в `TaskFlow`, он
 * приходит дочерним узлом. Помощников берём из ленты сессии этапа, круги и журнал — из истории задачи: чего нет в
 * источнике, того здесь не придумываем. Попытки и помощники — только текущего круга.
 */
import { Fragment, useEffect, useRef, useState, type ReactNode } from 'react';
import { refKey, type FeedItem, type SessionRef, type TaskEventView, type TaskFlowView } from '@parley/protocol';
import type { FlowStage } from '@parley/core';
import type { ParleyBridge } from '../../shared/bridge.js';
import { displayLocale } from '../../shared/app-locale.js';
import { S } from '../../shared/strings.js';
import { openAgentCard } from '../chat/open-agent.js';
import { useFeedStore } from '../chat/store.js';
import { Button } from '../ui/button.js';
import { stageProgress, type TaskFlowAgent } from './TaskFlow.js';
import { eventText, readable } from './TaskHistory.js';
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
  // Открываем и закрываем только разницу: у ленты, закрытой хотя бы на миг, хост выгружает помощников законченного этапа.
  const held = useRef(new Map<string, SessionRef>());
  useEffect(() => {
    const { open, close } = useFeedStore.getState();
    const next = new Map(unique.map(item => [refKey(item.ref), item.ref]));
    for (const [key, ref] of next) if (!held.current.has(key)) open(ref, true);
    for (const [key, ref] of held.current) if (!next.has(key)) close(ref, true);
    held.current = next;
  }, [keys]);
  useEffect(() => () => {
    for (const ref of held.current.values()) useFeedStore.getState().close(ref, true);
    held.current = new Map();
  }, []);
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

const Heading = ({ children }: { children: ReactNode }): JSX.Element => <h4 className="m-0 text-xs font-medium text-muted-foreground">{children}</h4>;
const note = 'm-0 text-xs text-muted-foreground [overflow-wrap:anywhere]';

/** Ширина колонки этапа и стрелки передачи, px: по ним же тянутся линии возврата. */
const NODE = 180;
const ARROW = 28;

function HelperCard({ helper, sessionRef }: { helper: Helper; sessionRef: SessionRef }): JSX.Element {
  const W = S.flow.team.full;
  return (
    <article data-helper={helper.status} className="flex min-w-0 flex-col gap-1 rounded-xl border border-border p-2 text-xs">
      <span className="font-medium [overflow-wrap:anywhere]">{helper.description ?? helper.agentType ?? W.helpers}</span>
      <span className={note}>{[W.helperStatus[helper.status], helper.agentType, helper.model, helper.toolCount > 0 ? W.tools(helper.toolCount) : null].filter(Boolean).join(' · ')}</span>
      {helper.prompt !== null && <details><summary>{W.brief}</summary><p className="m-0 whitespace-pre-wrap [overflow-wrap:anywhere]">{helper.prompt}</p></details>}
      {helper.result !== undefined
        ? <p className="m-0 line-clamp-4 whitespace-pre-wrap [overflow-wrap:anywhere]">{helper.result}</p>
        : helper.status !== 'running' && <p className={note}>{W.noResult}</p>}
      {helper.agentId !== null && (
        <Button type="button" size="xs" variant="ghost" className="self-start" onClick={() => openAgentCard(sessionRef, helper.agentId!)}>{W.show}</Button>
      )}
    </article>
  );
}

export function TaskWork({ bridge, projectPath, task, seq, view, run, agents, change, first = false, children }: {
  bridge: ParleyBridge; projectPath: string; task: FlowTask; seq: number; view: TaskFlowView; run: Run;
  agents: readonly TaskFlowAgent[];
  /** «Change the team» — в шапке схемы. */
  change?: ReactNode;
  /** От человека чего-то ждут: дочерний узел с решением — выше схемы. */
  first?: boolean | undefined; children: ReactNode;
}): JSX.Element {
  const W = S.flow.team.full;
  const { work, attemptOf, stageState } = stageProgress(view.attempts);
  /** Участников и реплики обсуждения показывает `Discussion`: схема повторила бы их. */
  const analysis = run.route === 'analysis';
  const stages = run.stages.filter(({ stage }) => stage !== 'discuss');
  const sessions = useHelpers(projectPath, work);
  const talks = sessions.filter(({ attempt: { stage } }) => stage === 'discuss' || stage === 'findings');
  const { events, failed } = useJournal(bridge, task.projectId, task.id, seq);
  const agentOf = (id: string): TaskFlowAgent | undefined => agents.find(item => item.id === id);
  const silent = [...new Set(run.stages.flatMap(({ stage, agent }) => {
    // Участники анализа делят один этап: попытка не скажет, чья она.
    const found = agentOf((stage === 'discuss' ? undefined : attemptOf(stage)?.agent) ?? agent);
    return found !== undefined && !found.reportsHelpers ? [found.vendor] : [];
  }))];
  const rounds = Array.from({ length: run.round }, (_, at) => at + 1);
  const rows = readable(events).map(event => ({ event, text: eventText(event) })).filter(row => row.text !== '');
  const [tab, setTab] = useState<'rounds' | 'log'>('rounds');
  // Идущий этап может стоять за краем схемы: подводим к нему прокрутку, не трогая прокрутку панели.
  const scroll = useRef<HTMLDivElement>(null);
  const current = stages.find(({ stage }) => ['now', 'problem'].includes(stageState(stage)))?.stage ?? (run.state === 'review' ? 'you' : null);
  useEffect(() => {
    const box = scroll.current;
    const node = box?.querySelector<HTMLElement>(`[data-stage="${current}"]`);
    if (box && node) box.scrollLeft = node.offsetLeft - (box.clientWidth - node.offsetWidth) / 2;
  }, [current]);

  // Возвраты в разработку: от тестов и ревью — из проверок, от человека — из записей о Return.
  const builder = stages.findIndex(({ stage }) => stage === 'develop');
  const nameOf = (stage: FlowStage): string => agentOf(attemptOf(stage)?.agent ?? run.stages.find(item => item.stage === stage)!.agent)?.name ?? S.flow.proposal.stage[stage as keyof typeof S.flow.proposal.stage];
  const human = events.filter(event => event.data?.['decision'] === 'return');
  const backs = [
    ...stages.flatMap(({ stage }, at) => {
      // Назад в разработку работу отправляют только проверки.
      if (stage !== 'test' && stage !== 'review') return [];
      const own = view.returns.filter(item => item.stage === stage);
      return [{ key: stage as string, at, from: nameOf(stage), count: own.length, why: own.at(-1)?.remarks[0] ?? '' }];
    }),
    { key: 'you', at: stages.length, from: W.youName, count: human.length, why: String(human.at(-1)?.data?.['note'] ?? '') },
  ];
  const columns = `${stages.map(() => `${NODE}px ${ARROW}px`).join(' ')} ${NODE}px`;

  return (
    <div className="flex min-w-0 flex-col gap-3" data-task-work="">
      {first && children}
      {!analysis && <section className="flex min-w-0 flex-col gap-2 rounded-2xl border border-border p-3" aria-label={W.scheme} data-pipeline="">
        <div className="flex min-w-0 flex-wrap items-center gap-2">
          <Heading>{W.who}</Heading>
          {change}
        </div>
        <div ref={scroll} className="relative overflow-x-auto" data-pipeline-scroll="" tabIndex={0} role="group" aria-label={W.who}>
          <div className="grid w-max items-start gap-y-1" style={{ gridTemplateColumns: columns }}>
            {stages.map(({ stage, agent }, at) => {
              const state = stageState(stage);
              const attempt = attemptOf(stage);
              const found = agentOf(attempt?.agent ?? agent);
              const mine = sessions.filter(item => work.some(other => other.stage === stage && other.sessionId === item.ref.sessionId))
                .flatMap(item => item.helpers.map(helper => ({ ref: item.ref, helper })));
              return (
                <Fragment key={stage}>
                  <div data-stage={stage} data-stage-state={state} {...(state === 'now' ? { 'aria-current': 'step' as const } : {})} style={{ gridColumn: 2 * at + 1, gridRow: 1 }}
                    className={`flex h-full min-w-0 flex-col gap-0.5 rounded-2xl border p-3 text-sm ${state === 'now' || state === 'problem' ? 'border-primary bg-card' : 'border-border'}`}>
                    <span className="font-medium">{S.flow.proposal.stage[stage as keyof typeof S.flow.proposal.stage]}</span>
                    <span className="[overflow-wrap:anywhere]">{found?.name ?? agent}</span>
                    {found !== undefined && <span className={note}>{found.vendor} · {attempt?.model ?? found.model}</span>}
                    <span className={note}>{S.flow.team.stageState[state]}</span>
                  </div>
                  <span style={{ gridColumn: 2 * at + 2, gridRow: 1 }} title={W.handsOver(S.flow.proposal.stage[stage as keyof typeof S.flow.proposal.stage])} aria-label={W.handsOver(S.flow.proposal.stage[stage as keyof typeof S.flow.proposal.stage])}
                    role="img" data-arrow="" className="self-center text-center text-muted-foreground">→</span>
                  {mine.length > 0 && (
                    <details style={{ gridColumn: 2 * at + 1, gridRow: 3 }} open={mine.some(item => item.helper.status === 'running')} data-stage-helpers={stage} className="min-w-0 text-xs">
                      <summary>{W.helpersDone(mine.length, mine.filter(item => item.helper.status === 'done').length)}</summary>
                      <div className="flex flex-col gap-1.5 border-l-2 border-border pl-2 pt-1">
                        {mine.map(item => <HelperCard key={`${refKey(item.ref)}:${item.helper.id}`} helper={item.helper} sessionRef={item.ref} />)}
                      </div>
                    </details>
                  )}
                </Fragment>
              );
            })}
            <div data-stage="you" style={{ gridColumn: 2 * stages.length + 1, gridRow: 1 }} className="flex h-full min-w-0 items-center rounded-2xl border border-dashed border-border p-3 text-sm">{W.you}</div>
            {/* Линии возврата: от этапа под разработку, пунктиром, пока возвратов не было. */}
            {builder >= 0 && (
              <div className="relative" style={{ gridColumn: '1 / -1', gridRow: 2, height: 10 + backs.length * 16 }} aria-hidden="true">
                {backs.map((back, line) => (
                  <span key={back.key} data-back={back.key} data-back-count={back.count}
                    className={`absolute top-0 rounded-b-lg border-x border-b ${back.count > 0 ? 'border-primary' : 'border-dashed border-border'}`}
                    style={{ left: builder * (NODE + ARROW) + NODE / 2 + line * 6, width: (back.at - builder) * (NODE + ARROW) - line * 12, height: 12 + line * 16 }}>
                    {back.count > 0 && <span className="absolute right-2 bottom-0 bg-background px-1 text-xs">↺{back.count}</span>}
                  </span>
                ))}
              </div>
            )}
          </div>
        </div>
        {backs.filter(back => back.count > 0).map(back => (
          <p key={back.key} className="m-0 text-xs [overflow-wrap:anywhere]" data-back-line={back.key}>↺ {W.backLine(back.from, nameOf('develop'), back.count, back.why)}</p>
        ))}
        {builder >= 0 && backs.every(back => back.count === 0) && <p className={note} data-no-returns>{W.noReturns}</p>}
        {silent.length > 0 && <p className={note} data-flow-no-helpers>{S.flow.team.noHelpers(silent.join(', '))}</p>}
        {sessions.some(item => item.helpers.length > 0) && <p className={note}>{W.directOnly}</p>}
      </section>}
      {/* В схеме обсуждения нет (участников показывает `Discussion`), а их помощников больше показать негде. */}
      {talks.some(item => item.helpers.length > 0) && (
        <section className="flex min-w-0 flex-col gap-1.5" aria-label={W.helpers} data-analysis-helpers="">
          <Heading>{W.helpers}</Heading>
          {talks.flatMap(item => item.helpers.map(helper => <HelperCard key={`${refKey(item.ref)}:${helper.id}`} helper={helper} sessionRef={item.ref} />))}
        </section>
      )}

      {!first && children}

      <div role="tablist" className="flex gap-1">
        {(['rounds', 'log'] as const).map(item => (
          <Button key={item} type="button" role="tab" size="xs" variant={tab === item ? 'secondary' : 'ghost'} aria-selected={tab === item} data-work-tab={item}
            onClick={() => setTab(item)}>{item === 'rounds' ? W.rounds : `${W.log} ${rows.length}`}</Button>
        ))}
      </div>

      {tab === 'rounds' && <section className="flex min-w-0 flex-col gap-1" aria-label={W.rounds}>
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
              <summary className="min-w-0 truncate">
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
      </section>}

      {tab === 'log' && <section className="flex min-w-0 flex-col gap-1" aria-label={W.log}>
        {failed && <p role="status" className="m-0 text-xs text-destructive">{W.logFailed}</p>}
        <ul className="m-0 flex list-none flex-col gap-0.5 p-0 text-xs">
          {rows.map(({ event, text }) => (
            <li key={event.seq} className="[overflow-wrap:anywhere]">
              <span className="mr-2 text-muted-foreground">{new Date(event.at).toLocaleString(displayLocale(), { dateStyle: 'short', timeStyle: 'short' })}</span>{text}
            </li>
          ))}
        </ul>
      </section>}
    </div>
  );
}
