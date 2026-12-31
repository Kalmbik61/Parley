/**
 * Шаги плана с заданиями: состояние каждого, исполнитель, ветка «можно вести одновременно», переходы к шагам, которых
 * ждут. Список плоский и по номерам шагов: обновление плана не пересоздаёт строки, раскрытое и фокус остаются.
 */

import { useEffect, useRef, useState } from 'react';
import { flushSync } from 'react-dom';
import { CheckCircle2, ChevronRight, Circle, CircleHelp, Clock, Eye, LoaderCircle, Play, Square, TriangleAlert, type LucideIcon } from 'lucide-react';
import type { WorkSession } from '@parley/core';
import { planStepLaunchRefusal, type PlanStepState } from '@parley/core/agent-plan';
import { refKey, type SessionRef } from '@parley/protocol';
import { S } from '../../shared/strings.js';
import { AgentIcon } from '../components/AgentIcon.js';
import { ConfirmDialog } from '../components/dialogs/ConfirmDialog.js';
import { getHostClient } from '../host-client.js';
import { modelName } from '../lib/participant-tag.js';
import { sessionRowLabel, sessionTag } from '../lib/participant.js';
import { useNow } from '../lib/use-now.js';
import type { ActivityEntry } from '../store/activity.js';
import { useProvidersStore } from '../store/providers.js';
import { Button } from '../ui/button.js';
import { closeForm, formsOf, openForm, useLaunchStore } from './launch-store.js';
import { LaunchForm } from './LaunchForm.js';
import { openSession } from './open-plan.js';
import type { PlanSteps } from './use-plan-steps.js';

/** Шаг идёт прямо сейчас у кого-то: значок крутится, название жирное. */
const RUNNING: ReadonlySet<PlanStepState> = new Set(['working', 'launching']);
/** Шаг, который ещё можно вести рядом с соседними: подпись ветки держится, пока таких больше одного. */
const OPEN: ReadonlySet<PlanStepState> = new Set(['blocked', 'ready', 'planned', 'launching', 'queued', 'waiting', 'working', 'own']);
export const NEEDS_YOU: ReadonlySet<PlanStepState> = new Set(['waiting', 'failed']);

const ICONS: Record<PlanStepState, LucideIcon> = {
  done: CheckCircle2,
  working: LoaderCircle,
  launching: LoaderCircle,
  own: LoaderCircle,
  queued: Clock,
  blocked: Clock,
  waiting: CircleHelp,
  submitted: Eye,
  failed: TriangleAlert,
  stopped: Square,
  ready: Circle,
  planned: Circle,
};

const TONE: Record<PlanStepState, string> = {
  done: 'text-status-success-text',
  submitted: 'text-status-success-text',
  working: 'text-accent-600',
  launching: 'text-accent-600',
  own: 'text-accent-600',
  waiting: 'text-accent-700',
  failed: 'text-accent-700',
  stopped: 'text-accent-700',
  queued: 'text-muted-foreground',
  blocked: 'text-muted-foreground',
  ready: 'text-muted-foreground',
  planned: 'text-muted-foreground',
};

const SEGMENT: Record<PlanStepState, string> = {
  done: 'before:bg-status-success',
  submitted: 'before:bg-[repeating-linear-gradient(115deg,var(--status-success)_0_4px,transparent_4px_7px)]',
  working: 'before:bg-accent-500',
  launching: 'before:bg-accent-500',
  own: 'before:bg-accent-500',
  queued: 'before:bg-accent-500',
  waiting: 'before:ring-2 before:ring-inset before:ring-accent-600',
  failed: 'before:ring-2 before:ring-inset before:ring-accent-600',
  stopped: 'before:ring-2 before:ring-inset before:ring-accent-600',
  blocked: 'before:bg-foreground/15',
  ready: 'before:bg-foreground/15',
  planned: 'before:bg-foreground/15',
};

/** Начертание названия: идущее жирнее, сделанное и ждущее других — легче остальных. */
function titleLook(state: PlanStepState): string {
  if (state === 'done') return 'font-normal';
  if (state === 'blocked') return 'font-normal text-muted-foreground';
  return RUNNING.has(state) || state === 'own' || state === 'waiting' || state === 'submitted' ? 'font-semibold' : 'font-medium';
}

/** Слово состояния — для чтения вслух и подписей полосы; у сданного называет, кто проверяет. */
export const stateWord = (state: PlanStepState, hostId: string): string =>
  state === 'submitted' ? S.planPanel.state.submitted(sessionTag(hostId)) : S.planPanel.state[state];

export function taskCounts(steps: PlanSteps['steps']): readonly (readonly [string, number, boolean])[] {
  const count = (states: readonly PlanStepState[]): number => steps.filter((step) => states.includes(step.state)).length;
  const done = count(['done']);
  const running = count(['working', 'launching', 'queued', 'submitted', 'own']);
  const you = count([...NEEDS_YOU]);
  return [
    [S.planPanel.done, done, false],
    [S.planPanel.running, running, false],
    [S.planPanel.you, you, true],
    [S.planPanel.ahead, steps.length - done - running - you, false],
  ];
}

export function TaskBar({ steps, hostId, onJump }: { steps: PlanSteps['steps']; hostId: string; onJump: (id: string) => void }): JSX.Element {
  return (
    <div className="flex gap-[3px]">
      {steps.map(({ item, state }) => {
        const label = S.planPanel.stepLabel(item.id!, stateWord(state, hostId));
        return (
          <button
            key={item.id}
            type="button"
            data-step-state={state}
            aria-label={label}
            title={`${item.id}. ${item.subject}: ${stateWord(state, hostId)}`}
            onClick={() => onJump(item.id!)}
            className={`h-3.5 min-w-0 flex-1 py-1 before:block before:h-1.5 before:rounded-sm focus-visible:outline-2 focus-visible:outline-ring ${SEGMENT[state]}`}
          />
        );
      })}
    </div>
  );
}

/** Соседние шаги, которые не ждут друг друга ни прямо, ни через другие, — одна ветка. */
export function parallelRuns(steps: PlanSteps['steps']): PlanSteps['steps'][] {
  // Ссылаются только вверх по списку, поэтому предки каждого шага собираются за один проход: обход по цепочкам
  // удваивал бы время с каждым шагом.
  const ancestors = new Map<string | null, Set<string>>();
  for (const { item } of steps) {
    ancestors.set(item.id, new Set((item.after ?? []).flatMap((dep) => [dep, ...(ancestors.get(dep) ?? [])])));
  }
  const runs: PlanSteps['steps'][] = [];
  for (const step of steps) {
    const last = runs[runs.length - 1];
    if (last !== undefined && last.every((other) => !ancestors.get(step.item.id)!.has(other.item.id!))) last.push(step);
    else runs.push([step]);
  }
  return runs;
}

export interface TaskStepsProps extends PlanSteps {
  hostRef: SessionRef;
  host: WorkSession;
  /** `startedAt` плана. */
  planAt: string;
  /** Хост умеет запускать шаги, и хозяин с работой это допускают. */
  canLaunch: boolean;
  /** Хозяин ведёт ход: только тогда крутится значок его собственного шага. */
  hostWorking: boolean;
  /** Шаг, подсвеченный переходом или наведением на номер. */
  marked: string | null;
  onMark: (id: string | null) => void;
  onJump: (id: string) => void;
}

export function TaskSteps({ steps, live, hostRef, host, planAt, canLaunch, hostWorking, marked, onMark, onJump }: TaskStepsProps): JSX.Element {
  // Открыта одна форма; какая и что в неё введено, помнит окно.
  const session = refKey(hostRef);
  const formFor = useLaunchStore((state) => formsOf(state, session, planAt)?.open ?? null);
  const justOpened = useRef<string | null>(null);
  // Запущенные отсюда: id прежнего исполнителя. Пока карта его и показывает, шаг уже «Запускается…».
  const [sent, setSent] = useState<Readonly<Record<string, string | null>>>({});
  // Карта показала другого исполнителя — запись своё отслужила: вернись прежний (нового удалили), шаг не «запускается».
  useEffect(() => {
    setSent((current) => {
      const kept = Object.entries(current).filter(([id, previous]) => steps.some((step) => step.item.id === id && (step.executor?.id ?? null) === previous));
      return kept.length === Object.keys(current).length ? current : Object.fromEntries(kept);
    });
  }, [steps, sent]);
  const [stopping, setStopping] = useState<{ step: string; session: WorkSession } | null>(null);
  // Откуда спросили «Остановить»: у диалога нет триггера, и Radix оставил бы фокус на body.
  const asked = useRef<{ step: string; confirmed: boolean } | null>(null);
  const listRef = useRef<HTMLOListElement>(null);
  const returnFocus = (event: Event): void => {
    const row = listRef.current?.querySelector<HTMLElement>(`[data-step="${asked.current?.step}"]`);
    if (row == null) return;
    event.preventDefault();
    // После подтверждения кнопка вот-вот исчезнет вместе с ходом шага, поэтому фокус сразу на строке.
    (asked.current!.confirmed ? row : (row.querySelector<HTMLElement>('[data-stop]') ?? row)).focus();
  };
  const now = useNow(30_000);
  const runs = parallelRuns(steps);
  const lastId = steps[steps.length - 1]?.item.id;
  return (
    <>
      <ol ref={listRef} className="flex min-w-0 flex-col">
        {runs.flatMap((run, runIndex) => {
          const branch = run.length > 1;
          const rows = run.map((step) => (
            <TaskStep
              key={step.item.id}
              step={sent[step.item.id!] === (step.executor?.id ?? null) ? { ...step, state: 'launching', executor: null, reason: null } : step}
              form={
                formFor === step.item.id ? (
                  <LaunchForm
                    hostRef={hostRef}
                    host={host}
                    step={step}
                    steps={steps}
                    planAt={planAt}
                    autoFocus={justOpened.current === step.item.id}
                    onCancel={() => closeForm(session, planAt, step.item.id!)}
                    onLaunched={() => {
                      // Отдельным рендером и раньше закрытия формы: иначе на миг появилась бы «Запустить…», забрала фокус и исчезла.
                      flushSync(() => setSent((current) => ({ ...current, [step.item.id!]: step.executor?.id ?? null })));
                      closeForm(session, planAt, step.item.id!);
                    }}
                  />
                ) : null
              }
              canLaunch={canLaunch && planStepLaunchRefusal(step) === null && sent[step.item.id!] !== (step.executor?.id ?? null)}
              onLaunch={() => {
                justOpened.current = step.item.id;
                openForm(session, planAt, step.item.id!);
              }}
              all={steps}
              live={step.executor === null ? undefined : live.get(step.executor.id)}
              hostRef={hostRef}
              hostWorking={hostWorking}
              branch={branch}
              first={step.item.id === steps[0]?.item.id}
              last={step.item.id === lastId}
              marked={marked === step.item.id}
              now={now}
              onMark={onMark}
              onJump={onJump}
              onStop={(target) => {
                asked.current = { step: step.item.id!, confirmed: false };
                setStopping({ step: step.item.id!, session: target });
              }}
            />
          ));
          return branch && run.filter((step) => OPEN.has(step.state)).length > 1
            ? [
                <li key={`run-${runIndex}`} className={`relative pb-0.5 pl-12 pt-2 text-[11.5px] text-muted-foreground${runIndex === 0 ? '' : ' before:absolute before:inset-y-0 before:left-[9px] before:border-l before:border-border'}`}>
                  {S.planPanel.parallel}
                </li>,
                ...rows,
              ]
            : rows;
        })}
      </ol>
      <ConfirmDialog
        open={stopping !== null}
        title={stopping === null ? '' : S.sidebar.sessionMenu.stopConfirmTitle(sessionRowLabel(stopping.session.id, stopping.session.label))}
        confirmLabel={S.sidebar.sessionMenu.stop}
        onConfirm={() => {
          if (stopping === null) return;
          asked.current = { step: stopping.step, confirmed: true };
          getHostClient().call('sessions.stop', { ref: { ...hostRef, sessionId: stopping.session.id } }).catch((error: unknown) => console.warn('[parley] sessions.stop', error));
        }}
        onOpenChange={(next) => {
          if (!next) setStopping(null);
        }}
        onCloseAutoFocus={returnFocus}
      />
    </>
  );
}

interface TaskStepProps {
  step: PlanSteps['steps'][number];
  all: PlanSteps['steps'];
  live: ActivityEntry | undefined;
  hostRef: SessionRef;
  hostWorking: boolean;
  branch: boolean;
  first: boolean;
  last: boolean;
  marked: boolean;
  now: Date;
  onMark: (id: string | null) => void;
  onJump: (id: string) => void;
  onStop: (session: WorkSession) => void;
  /** Открытая форма запуска этого шага. */
  form: JSX.Element | null;
  canLaunch: boolean;
  onLaunch: () => void;
}

function TaskStep({ step, all, live, hostRef, hostWorking, branch, first, last, marked, now, onMark, onJump, onStop, form, canLaunch, onLaunch }: TaskStepProps): JSX.Element {
  const { item, state, executor, pendingAfter, reason } = step;
  const [open, setOpen] = useState(false);
  const id = item.id!;
  const rowRef = useRef<HTMLLIElement>(null);
  const hadForm = useRef(false);
  // Форма ушла вместе с фокусом: он возвращается на кнопку запуска, а после запуска — на строку шага. Фокус, который
  // человек уже перенёс в другое место, не отбирается.
  useEffect(() => {
    if (form !== null) {
      hadForm.current = true;
      return;
    }
    const row = rowRef.current;
    if (!hadForm.current || row === null) return;
    hadForm.current = false;
    if (document.activeElement !== document.body && !row.contains(document.activeElement)) return;
    (row.querySelector<HTMLElement>('[data-launch]') ?? row).focus();
  }, [form]);
  const copy = executor !== null && executor.worktree != null;
  // Открытая форма заменяет причину, исполнителя и кнопки неудавшегося или остановленного шага.
  const replaced = form !== null && (state === 'failed' || state === 'stopped');
  const again = state === 'failed' || state === 'stopped';
  const launchable = form === null && canLaunch && (state === 'ready' || again);
  // Исполнитель, чью сессию есть смысл открывать прямо из строки.
  const acting = !replaced && state !== 'done' && state !== 'launching' && state !== 'queued' ? executor : null;
  const result = state !== 'done' ? null : executor === null ? item.description : (executor.summary?.split('\n').find((line) => line.trim() !== '')?.trim() ?? null);
  const note = state === 'done' || item.task !== undefined ? null : item.description;
  const expandable = Boolean(result || note || item.task);
  const spins = RUNNING.has(state) || (state === 'own' && hostWorking);
  const Icon = state === 'own' && !hostWorking ? Circle : ICONS[state];
  const alarm = NEEDS_YOU.has(state);
  const openExecutor = (): void => {
    openSession({ ...hostRef, sessionId: executor!.id });
  };
  const action = (label: string, onClick: () => void, variant: 'outline' | 'ghost' | 'default' = 'outline'): JSX.Element => (
    <Button type="button" size="xs" variant={variant} onClick={onClick}>
      {label}
    </Button>
  );
  const stoppable = executor !== null && executor.lifecycle === 'active' && executor.guest === undefined;
  const doing = live?.metrics?.plan?.summary.current?.subject;

  const title = (
    <>
      <span className={`min-w-0 flex-1 [overflow-wrap:anywhere] ${titleLook(state)}`}>
        <span className="tabular-nums text-muted-foreground">{id}. </span>
        {item.subject}
        <span className="sr-only">, {stateWord(state, hostRef.sessionId)}</span>
      </span>
      {state === 'done' ? (
        <span className="mt-0.5 flex shrink-0 items-center gap-1 text-[11.5px] text-muted-foreground">
          {executor === null ? null : <AgentIcon provider={executor.provider} size={12} />}
          {sessionTag(executor?.id ?? hostRef.sessionId)}
        </span>
      ) : null}
    </>
  );

  return (
    <li
      ref={rowRef}
      data-step={id}
      data-state={state}
      data-marked={marked || undefined}
      tabIndex={-1}
      className={`relative min-w-0 py-0.5 text-sm outline-none focus-visible:outline-2 focus-visible:outline-ring before:absolute before:left-[9px] before:top-0 before:border-l before:border-border ${last ? 'before:h-4' : 'before:bottom-0'}${first ? (last ? ' before:hidden' : ' before:top-4') : ''}`}
    >
      {branch ? <span aria-hidden="true" className="absolute left-[10px] top-4 w-3.5 border-t border-border" /> : null}
      <div className={`relative min-w-0 rounded-xl py-1 pl-8 pr-2 transition-colors motion-reduce:transition-none ${branch ? 'ml-5' : ''} ${marked ? 'bg-accent-200' : form !== null ? 'bg-foreground/[0.06]' : alarm ? 'bg-accent-100' : ''}`}>
        <span className={`absolute left-0 top-1.5 grid size-5 place-items-center rounded-full ${marked ? 'bg-accent-200' : alarm ? 'bg-accent-100' : 'bg-sheet'} ${TONE[state]}`}>
          <Icon className={`size-4${spins ? ' animate-spin motion-reduce:animate-none' : ''}`} aria-hidden="true" />
        </span>
        {expandable ? (
          <button type="button" aria-expanded={open} onClick={() => setOpen(!open)} className="flex w-full items-start gap-1.5 rounded-md text-left focus-visible:outline-2 focus-visible:outline-ring">
            {title}
            <ChevronRight className={`mt-1 size-3.5 shrink-0 text-muted-foreground${open ? ' rotate-90' : ''}`} aria-hidden="true" />
          </button>
        ) : (
          <div className="flex items-start gap-1.5">{title}</div>
        )}

        <div className="flex min-w-0 flex-col gap-0.5 text-xs text-muted-foreground [overflow-wrap:anywhere] empty:hidden">
          {state === 'own' ? <p className="text-foreground">{S.planPanel.state.ownLine}</p> : null}
          {state === 'queued' ? <p>{S.planPanel.state.queuedLine}</p> : null}
          {state === 'launching' ? <p>{S.planPanel.state.launchingLine}</p> : null}
          {state === 'waiting' ? <p className="text-accent-800">{S.planPanel.state.waitingLine}</p> : null}
          {!replaced && state === 'failed' && reason !== null ? <p className="text-accent-800">{reason}</p> : null}
          {!replaced && state === 'stopped' ? <p className="text-accent-800">{S.planPanel.stoppedLine(copy)}</p> : null}
          {state === 'submitted' ? <p className="text-foreground">{S.planPanel.submittedLine(sessionTag(hostRef.sessionId))}</p> : null}
          {state === 'working' && doing !== undefined ? <p className="text-foreground">{doing}</p> : null}
          {state === 'blocked' ? (
            <p className="flex flex-wrap items-center gap-1">
              {item.task === undefined ? <span>{S.planPanel.ownLater}.</span> : null}
              <span>{S.planPanel.waitsFor}</span>
              {pendingAfter.map((dep) => (
                <button
                  key={dep}
                  type="button"
                  aria-label={S.planPanel.stepName(dep)}
                  onClick={() => onJump(dep)}
                  onMouseEnter={() => onMark(dep)}
                  onMouseLeave={() => onMark(null)}
                  onFocus={() => onMark(dep)}
                  onBlur={() => onMark(null)}
                  className="h-[18px] min-w-5 rounded-full border border-border px-1 text-center text-[11.5px] tabular-nums hover:bg-accent-200"
                >
                  {dep}
                </button>
              ))}
            </p>
          ) : null}
          {state === 'planned' ? <p>{S.planPanel.ownLater}</p> : null}
          {!replaced && executor !== null && state !== 'done' ? <Who session={executor} model={live?.metrics?.model ?? executor.model ?? null} now={state === 'working' ? now : null} copy={copy && (state === 'working' || state === 'submitted')} /> : null}
        </div>

        {again && pendingAfter.length > 0 && form === null ? (
          <p className="text-xs text-muted-foreground">{`${S.planPanel.waitsFor} ${pendingAfter.join(', ')}`}</p>
        ) : null}

        {launchable || acting !== null ? (
          <div className="mb-0.5 mt-1.5 flex flex-wrap gap-1.5">
            {launchable ? (
              <Button type="button" size="xs" variant={again ? 'default' : 'outline'} data-launch="" onClick={onLaunch}>
                {again ? null : <Play className="size-3" aria-hidden="true" />}
                {again ? S.planPanel.launch.again : S.planPanel.launch.open}
              </Button>
            ) : null}
            {acting !== null ? (
              <>
                {state === 'waiting' ? action(S.planPanel.answer, openExecutor, 'default') : action(S.planPanel.openSession, openExecutor)}
                {state === 'working' && stoppable ? (
                  <Button type="button" size="xs" variant="ghost" data-stop="" onClick={() => onStop(acting)}>
                    {S.planPanel.stop}
                  </Button>
                ) : null}
              </>
            ) : null}
          </div>
        ) : null}

        {form}

        {open && expandable && form === null ? (
          <div className="mt-1.5 flex min-w-0 flex-col gap-2 whitespace-pre-wrap border-t border-border pt-1.5 text-xs [overflow-wrap:anywhere]">
            {result ? <Detail heading={S.planPanel.result}>{result}</Detail> : null}
            {note ? <p>{note}</p> : null}
            {item.task !== undefined ? <Detail heading={S.planPanel.task}>{item.task}</Detail> : null}
            {(item.after ?? []).length > 0 ? (
              <Detail heading={S.planPanel.after}>
                {(item.after ?? []).map((dep) => `${dep}. ${all.find((other) => other.item.id === dep)?.item.subject ?? ''}`).join('\n')}
              </Detail>
            ) : null}
            {state === 'done' && executor !== null ? <div>{action(S.planPanel.openTag(sessionTag(executor.id)), openExecutor)}</div> : null}
          </div>
        ) : null}
      </div>
    </li>
  );
}

function Detail({ heading, children }: { heading: string; children: string }): JSX.Element {
  return (
    <div>
      <h4 className="text-[11.5px] font-medium text-muted-foreground">{heading}</h4>
      <p>{children}</p>
    </div>
  );
}

/** Кто делает шаг: значок и имя провайдера, модель; у работающего — сколько идёт, и своя ли копия. */
function Who({ session, model, now, copy }: { session: WorkSession; model: string | null; now: Date | null; copy: boolean }): JSX.Element {
  const provider = useProvidersStore((state) => state.providers.find((entry) => entry.id === session.provider)?.label ?? session.provider);
  const name = modelName(model);
  const minutes = now === null || session.startedAt === null ? null : Math.max(0, Math.floor((now.getTime() - Date.parse(session.startedAt)) / 60_000));
  return (
    <p className="flex flex-wrap items-center gap-x-1.5">
      <AgentIcon provider={session.provider} size={12} />
      <span>{[sessionTag(session.id), provider, ...(name === null || name === provider ? [] : [name])].join(' · ')}</span>
      {minutes === null ? null : <span className="tabular-nums">· {minutes === 0 ? S.planPanel.justNow : S.planPanel.minutes(minutes)}</span>}
      {copy ? <span>· {S.planPanel.ownCopy}</span> : null}
    </p>
  );
}
