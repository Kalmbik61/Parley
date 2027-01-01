/**
 * Панель плана сессии: стоит в участке `browser/panel/PanelHost.tsx` на месте браузера — обычный React, без слоя
 * поверхностей. Сверху полоска с названием и крестиком (в узком виде — «К чату»), ниже заголовок с ходом и шаги.
 */

import { useEffect, useRef, useState, type ReactNode } from 'react';
import { ArrowLeft, CheckCircle2, Circle, ListChecks, LoaderCircle, X } from 'lucide-react';
import type { WindowWorkEntry, WorkSession } from '@parley/core';
import { latestAgentPlan, planSummary, type AgentPlan, type AgentPlanItem } from '@parley/core/agent-plan';
import { refKey, type SessionRef } from '@parley/protocol';
import { S } from '../../shared/strings.js';
import { sessionWorks } from '../attention/derive.js';
import { RoomMarkdown } from '../components/rooms/RoomMarkdown.js';
import { useKimiControl } from '../chat/kimi-control.js';
import { useChatUiStore } from '../chat/ui-store.js';
import { getHostClient } from '../host-client.js';
import { tabId } from '../layout/ids.js';
import { useLayoutStore } from '../layout/store.js';
import { openTab, updateTab } from '../layout/tree.js';
import { useFeedAvailability } from '../lib/feed-view.js';
import { sessionRowLabel } from '../lib/participant.js';
import { useHostSupports } from '../lib/capabilities.js';
import { openPlanInChat } from './open-plan.js';
import { workKey as workKeyOf } from '../lib/tree-order.js';
import { useActivityStore } from '../store/activity.js';
import { useWorksStore } from '../store/works.js';
import { Button } from '../ui/button.js';
import { roomPlanLinks } from './plan-links.js';
import { TaskBar, taskCounts, TaskSteps } from './TaskSteps.js';
import { usePlanSteps } from './use-plan-steps.js';

export interface PlanPanelProps {
  workKey: string;
  sessionId: string;
  /** Панель поверх вида: вид под ней недоступен. */
  narrow: boolean;
  onClose: () => void;
  /** Просьба о плане дописана в черновик: место под фокус знает вид хозяина. */
  onAsked: () => void;
}

export function PlanPanel(props: PlanPanelProps): JSX.Element | null {
  const entry = useWorksStore((state) => state.entries.find((item) => workKeyOf(item.projectPath, item.map.work.id) === props.workKey));
  const session = entry?.map.sessions.find((item) => item.id === props.sessionId);
  return entry === undefined || session === undefined ? null : <PlanPanelBody {...props} entry={entry} session={session} />;
}

function PlanPanelBody({ workKey, narrow, onClose, onAsked, entry, session }: PlanPanelProps & { entry: WindowWorkEntry; session: WorkSession }): JSX.Element {
  const sessionRef: SessionRef = { projectPath: entry.projectPath, workId: entry.map.work.id, sessionId: session.id };
  const key = refKey(sessionRef);
  const activity = useActivityStore((state) => state.byRef[key]);
  const plan = activity?.metrics?.plan ?? null;
  const live = session.lifecycle === 'active';
  const available = useFeedAvailability()(session.provider) === true;
  // Kimi, которым правит терминал, поля ввода в Chat не показывает.
  const kimi = useKimiControl(getHostClient(), sessionRef, session.provider === 'kimi', session.kimiTerminal !== undefined, live);
  const canAsk = live && available && session.guest === undefined && !kimi.readOnly;
  const working = sessionWorks(session, activity?.activity ?? null);
  const links = roomPlanLinks(entry, session.id);
  const backRef = useRef<HTMLButtonElement>(null);
  const tasks = usePlanSteps(entry, session.id, plan);
  // Старый хост метода не знает — кнопок нет; закрытому хозяину и архиву хост откажет.
  const canLaunch =
    useHostSupports('sessions.launchPlanStep') && session.lifecycle !== 'closed' && session.guest === undefined && entry.map.work.status !== 'archived';
  const bodyRef = useRef<HTMLDivElement>(null);
  const [marked, setMarked] = useState<string | null>(null);
  const unmark = useRef<ReturnType<typeof setTimeout>>();
  useEffect(() => () => clearTimeout(unmark.current), []);

  const mark = (id: string | null): void => {
    clearTimeout(unmark.current);
    setMarked(id);
  };
  const jump = (id: string): void => {
    const row = bodyRef.current?.querySelector<HTMLElement>(`[data-step="${id}"]`);
    if (row == null) return;
    row.scrollIntoView?.({ block: 'nearest' });
    mark(id);
    unmark.current = setTimeout(() => setMarked(null), 1100);
  };

  // Читается при рендере, пока кнопка ещё в документе: в широком виде она исчезнет вместе с фокусом.
  const backHadFocus = backRef.current !== null && document.activeElement === backRef.current;

  // Узкий вид стал `inert`: фокус, бывший в нём, переходит в панель. Обратно — с пропавшей кнопки на тело панели.
  useEffect(() => {
    if (narrow) backRef.current?.focus();
    else if (backHadFocus) bodyRef.current?.focus();
  }, [narrow]);

  const ask = (): void => {
    const ui = useChatUiStore.getState();
    const draft = ui.drafts[key] ?? '';
    // Повторное нажатие просьбу не дописывает.
    if (!draft.includes(S.planPanel.askText)) ui.setDraft(key, draft === '' ? S.planPanel.askText : `${draft}\n${S.planPanel.askText}`);
    useLayoutStore.getState().apply(workKey, (layout) => updateTab(layout, tabId.terminal(session.id), { view: 'chat' }));
    onAsked();
  };
  const openRoom = (roomId: string): void => {
    useLayoutStore.getState().apply(workKey, (layout) => openTab(layout, { kind: 'room', id: tabId.room(roomId), roomId }));
  };

  return (
    <section
      data-testid="plan-panel"
      aria-label={S.planPanel.title}
      className="flex h-full min-h-0 w-full flex-col bg-sheet"
      onKeyDown={(event) => {
        // Escape, закрывший вложенный диалог или меню, панель не трогает: тот уже отменил действие по умолчанию,
        // а его портал всплывает сюда по дереву React, не по DOM.
        if (event.key === 'Escape' && !event.defaultPrevented && event.currentTarget.contains(event.target as Node)) onClose();
      }}
    >
      {/* `tabIndex={-1}` у полоски и тела: щелчок по тексту оставляет фокус в панели, и Escape её закрывает. */}
      <div tabIndex={-1} className="flex h-9 shrink-0 items-center gap-2 border-b border-border px-2 outline-none">
        {narrow ? (
          <Button ref={backRef} type="button" size="xs" variant="ghost" onClick={onClose}>
            <ArrowLeft className="size-3.5" aria-hidden="true" />
            {S.planPanel.back}
          </Button>
        ) : null}
        <ListChecks className="size-3.5 shrink-0" aria-hidden="true" />
        <span className="min-w-0 flex-1 truncate text-sm font-semibold">{S.planPanel.title}</span>
        {narrow ? null : (
          <Button type="button" size="icon-xs" variant="ghost" aria-label={S.planPanel.close} title={S.planPanel.close} onClick={onClose}>
            <X className="size-3.5" aria-hidden="true" />
          </Button>
        )}
      </div>
      <div ref={bodyRef} tabIndex={-1} className="min-h-0 flex-1 overflow-y-auto outline-none">
        <StepOfPlanLink entry={entry} session={session} />
        {plan === null || plan.items.length === 0 ? (
          <div className="flex flex-col items-center gap-2 px-7 py-11 text-center">
            <ListChecks className="size-6 text-muted-foreground" aria-hidden="true" />
            <h2 className="text-sm font-semibold">{S.planPanel.emptyTitle}</h2>
            <p className="text-sm text-muted-foreground">{canAsk ? `${S.planPanel.emptyText} ${S.planPanel.askHint}` : S.planPanel.emptyText}</p>
            {plan?.explanation ? <p className="whitespace-pre-wrap text-sm text-muted-foreground">{plan.explanation}</p> : null}
            {plan?.partial ? <p className="text-xs text-muted-foreground">{S.planPanel.incomplete}</p> : null}
            <PlanRoomLinks links={links} onOpenRoom={openRoom} />
            {canAsk ? (
              <Button type="button" size="sm" onClick={ask}>
                {S.planPanel.ask}
              </Button>
            ) : null}
          </div>
        ) : (
          <>
            <PlanHead
              title={sessionRowLabel(session.id, session.label)}
              plan={plan}
              bar={tasks === null ? <SimpleBar plan={plan} /> : <TaskBar steps={tasks.steps} hostId={session.id} onJump={jump} />}
              counts={tasks === null ? simpleCounts(plan) : taskCounts(tasks.steps)}
              unfinished={!working && session.result === 'done'}
            >
              <PlanRoomLinks links={links} onOpenRoom={openRoom} />
            </PlanHead>
            {tasks === null ? (
              <div className="px-4 py-2">
                <PlanSteps items={plan.items} working={working} />
                {plan.omitted > 0 ? <p className="text-xs text-muted-foreground">{S.planPanel.more(plan.omitted)}</p> : null}
              </div>
            ) : (
              <div className="px-2.5 pb-5 pt-2">
                <TaskSteps
                  // Новый план той же сессии нумеруется с 1: раскрытое прежнего ему не достаётся.
                  key={`${key}:${plan.startedAt}`}
                  {...tasks}
                  hostRef={sessionRef}
                  host={session}
                  planAt={plan.startedAt!}
                  canLaunch={canLaunch}
                  hostWorking={working}
                  marked={marked}
                  onMark={mark}
                  onJump={jump}
                />
              </div>
            )}
          </>
        )}
      </div>
    </section>
  );
}

/** «Это шаг 5 в плане S01»: пока хозяин жив и его план тот же. */
function StepOfPlanLink({ entry, session }: { entry: WindowWorkEntry; session: WorkSession }): JSX.Element | null {
  const link = session.planStep;
  const host = link === undefined ? undefined : entry.map.sessions.find((item) => item.id === session.createdBy && item.lifecycle !== 'closed');
  const ref = { projectPath: entry.projectPath, workId: entry.map.work.id, sessionId: host?.id ?? '' };
  const native = useActivityStore((state) => (host === undefined ? null : state.byRef[refKey(ref)]?.metrics?.plan));
  if (link === undefined || host === undefined || latestAgentPlan(host.agentPlan, native)?.startedAt !== link.plan) return null;
  return (
    <button
      type="button"
      onClick={() => openPlanInChat(ref)}
      className="flex w-full items-center gap-1.5 border-b border-border px-4 py-2 text-left text-xs text-primary [overflow-wrap:anywhere] hover:underline"
    >
      <ArrowLeft className="size-3.5 shrink-0" aria-hidden="true" />
      <span className="min-w-0">{S.planPanel.stepOf(link.step, sessionRowLabel(host.id, host.label))}</span>
    </button>
  );
}

type Counts = readonly (readonly [name: string, count: number, alarm: boolean])[];

function simpleCounts(plan: AgentPlan): Counts {
  const { done, total } = planSummary(plan);
  const running = plan.items.filter((item) => item.status === 'in_progress').length;
  return [
    [S.planPanel.done, done, false],
    [S.planPanel.running, running, false],
    [S.planPanel.ahead, total - done - running, false],
  ];
}

function SimpleBar({ plan }: { plan: AgentPlan }): JSX.Element {
  return (
    <div className="flex gap-[3px]" aria-hidden="true">
      {plan.items.map((item, index) => (
        <span
          key={item.id ?? index}
          data-step-state={item.status}
          className={`h-1.5 min-w-0 flex-1 rounded-sm ${item.status === 'completed' ? 'bg-status-success' : item.status === 'in_progress' ? 'bg-accent-500' : 'bg-foreground/15'}`}
        />
      ))}
    </div>
  );
}

/** Заголовок плана: название, полоса по шагам и счётчики. У неполного плана точных чисел нет — их не показываем. */
function PlanHead({ title, plan, bar, counts, unfinished, children }: { title: string; plan: AgentPlan; bar: ReactNode; counts: Counts; unfinished: boolean; children: ReactNode }): JSX.Element {
  const { done, total } = planSummary(plan);
  return (
    <div className="flex flex-col gap-2 border-b border-border px-4 py-3">
      <h2 className="break-words text-base font-semibold leading-snug">{title}</h2>
      {plan.partial ? (
        <p className="text-xs text-muted-foreground">{S.planPanel.incomplete}</p>
      ) : (
        <>
          {bar}
          <div className="flex flex-wrap gap-x-3.5 text-xs tabular-nums text-muted-foreground">
            {counts.map(([name, count, alarm], index) =>
              index > 0 && count === 0 ? null : (
                <span key={name} className={alarm ? 'text-accent-700' : undefined}>
                  {name} <b className={`font-semibold${alarm ? '' : ' text-foreground'}`}>{count}</b>
                </span>
              ),
            )}
          </div>
        </>
      )}
      {unfinished && done < total ? <p className="text-xs text-muted-foreground">{S.planPanel.unfinished}</p> : null}
      {plan.explanation ? <p className="whitespace-pre-wrap text-sm text-muted-foreground">{plan.explanation}</p> : null}
      {children}
    </div>
  );
}

function PlanRoomLinks({ links, onOpenRoom }: { links: ReturnType<typeof roomPlanLinks>; onOpenRoom: (roomId: string) => void }): JSX.Element {
  return (
    <>
      {links.map((link) => (
        <button
          key={`${link.planId}:${link.itemId}`}
          type="button"
          title={link.scope}
          onClick={() => onOpenRoom(link.roomId)}
          className="text-left text-xs text-primary hover:underline"
        >{`${link.planId} · item ${link.itemId}: ${link.title}`}</button>
      ))}
    </>
  );
}

function PlanSteps({ items, working }: { items: readonly AgentPlanItem[]; working: boolean }): JSX.Element {
  return (
    <ol className="flex min-w-0 flex-col">
      {items.map((item, index) => (
        <PlanStep key={item.id ?? index} item={item} working={working} />
      ))}
    </ol>
  );
}

/** Шаг на общей вертикальной нитке: отрезки до и после значка, у первого и последнего — только один. */
function PlanStep({ item, working }: { item: AgentPlanItem; working: boolean }): JSX.Element {
  const [open, setOpen] = useState(item.status === 'in_progress');
  useEffect(() => {
    if (item.status === 'in_progress') setOpen(true);
  }, [item.status]);
  const spins = working && item.status === 'in_progress';
  const Icon = item.status === 'completed' ? CheckCircle2 : spins ? LoaderCircle : Circle;
  const tone = item.status === 'completed' ? 'text-status-success-text' : item.status === 'in_progress' ? 'text-accent-600' : 'text-muted-foreground';
  const word = item.status === 'completed' ? S.planPanel.stepDone : item.status === 'in_progress' ? S.planPanel.stepRunning : S.planPanel.stepAhead;
  const title = <span className={`min-w-0 break-words${item.status === 'in_progress' ? ' font-semibold' : ''}`}>{item.subject}</span>;
  return (
    <li className="relative min-w-0 py-1 pl-6 text-sm before:absolute before:left-[7px] before:top-0 before:h-1.5 before:border-l before:border-border after:absolute after:bottom-0 after:left-[7px] after:top-[22px] after:border-l after:border-border first:before:hidden last:after:hidden">
      <Icon className={`absolute left-0 top-1.5 size-3.5 ${tone}${spins ? ' animate-spin motion-reduce:animate-none' : ''}`} aria-hidden="true" />
      {item.description ? (
        <button type="button" aria-expanded={open} onClick={() => setOpen(!open)} className="flex w-full text-left">
          {title}
        </button>
      ) : (
        <div className="flex">{title}</div>
      )}
      <span className="sr-only">{word}</span>
      {item.description && open ? (
        <div className="mt-1 min-w-0 break-words text-muted-foreground">
          <RoomMarkdown text={item.description} labelOf={() => null} onOpenExternal={(url) => void getHostClient().app.openExternal(url)} />
        </div>
      ) : null}
    </li>
  );
}
