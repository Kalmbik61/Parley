import { ArrowLeft, ArrowUpRight } from 'lucide-react';
import { toast } from 'sonner';
import type { AgentActivityItem } from '@parley/protocol';
import { displayLocale } from '../../shared/app-locale.js';
import { S } from '../../shared/strings.js';
import { applyFocusTarget, buildFocusTargetDeps } from '../attention/focus-target.js';
import { useBoardStore } from '../board/board-store.js';
import { useDispatchStore } from '../board/dispatch-store.js';
import { dispatchHistory, isOwnLive } from '../board/dispatch-text.js';
import { isoMs } from '../lib/iso-time.js';
import { useNow } from '../lib/use-now.js';
import { Button } from '../ui/button.js';
import { useParleyAgentsStore } from './agents-store.js';
import { RunStatus } from './RunStatus.js';
import { activityReasonText } from './run-text.js';

interface CardRunDetailsProps {
  item: AgentActivityItem;
  agentName: string;
  sourceLabel: string;
  onClose: () => void;
}

export function CardRunDetails({ item, agentName, sourceLabel, onClose }: CardRunDetailsProps): JSX.Element {
  const R = S.parleyAgents.runs;
  const C = R.activity.card;
  const dispatchRows = useDispatchStore(s => s.rows);
  const boardSlots = useBoardStore(s => s.slots);
  const now = useNow(60_000);
  const rows = [...new Map([...dispatchRows.values()].flat().map(row => [row.id, row])).values()];
  const dispatch = rows.find(row => row.id === item.id);
  const project = dispatch?.cardProjectPath;
  // Идентификатор карточки уникален только в проекте, а идентификатор запуска — на всём хосте.
  const snapshot = project === undefined ? undefined : [...boardSlots.values()].find(slot =>
    slot.snapshot?.sharedProjectPath === project || slot.snapshot?.projectPath === project)?.snapshot;
  const card = snapshot?.items.find(record => record.id === item.cardId);
  const history = project === undefined ? [] : dispatchHistory(
    rows.filter(row => row.cardProjectPath === project && row.cardId === item.cardId),
    now,
  );
  const date = (value: string): string => {
    const ms = isoMs(value);
    return ms === null ? value : new Intl.DateTimeFormat(displayLocale(), { dateStyle: 'medium', timeStyle: 'short' }).format(ms);
  };
  const started = item.notStarted !== true && (item.state !== 'queued' || (dispatch?.attempts ?? 0) > 0);
  const task = item.task ?? card?.details;
  const reason = activityReasonText(item);
  const detail = item.detail && !item.summary?.startsWith(item.detail) ? item.detail : undefined;
  // Живая запись агента `own` сессию не открывает (Р10): ни по записи диспетчера, ни, пока её нет в окне, по режиму агента.
  const ownMode = useParleyAgentsStore(s => s.agents.find(agent => agent.stem === item.agent)?.mode === 'own');
  const ownLive = isOwnLive(dispatch) || (dispatch === undefined && ownMode && item.endedAt === undefined);
  const sessionRef = ownLive ? undefined : item.sessionRef;

  return (
    <article className="flex h-full min-h-0 min-w-0 flex-col gap-2 p-(--space-3)" data-card-run-details={item.id}>
      <div className="flex shrink-0 flex-wrap items-center justify-between gap-2">
        <Button type="button" size="sm" variant="ghost" className="@min-[690px]/runs:hidden" onClick={onClose}><ArrowLeft aria-hidden />{R.details.back}</Button>
        {sessionRef !== undefined && <Button type="button" size="sm" onClick={() => {
          if (!applyFocusTarget({ kind: 'session', ref: sessionRef }, buildFocusTargetDeps())) toast(S.notifications.targetGone);
        }}>{C.openSession}<ArrowUpRight aria-hidden /></Button>}
      </div>
      <div className="scrollbar-sleek min-h-0 flex-1 space-y-3 overflow-y-auto pb-2 text-sm">
        <header className="space-y-1">
          {item.cardId !== undefined && <p className="text-xs text-muted-foreground">{C.id(item.cardId)}</p>}
          <h2 className="whitespace-pre-wrap break-words font-heading text-lg">{item.title}</h2>
          <div className="flex flex-wrap items-center gap-2">
            <RunStatus state={item.state} label={R.states[item.state] ?? item.state} />
            <p className="min-w-0 [overflow-wrap:anywhere] text-xs text-muted-foreground">{agentName} · {sourceLabel}</p>
          </div>
        </header>
        {task && task !== item.title && <section className="space-y-1 border-t border-border pt-3">
          <h3 className="font-medium">{R.details.task}</h3>
          <p className="whitespace-pre-wrap break-words">{task}</p>
        </section>}
        {(reason !== undefined || detail !== undefined) && <section className="space-y-1 border-t border-border pt-3">
          <h3 className="font-medium">{R.details.reason}</h3>
          {reason !== undefined && <p className="break-words">{reason}</p>}
          {detail !== undefined && <p className="whitespace-pre-wrap break-words">{detail}</p>}
        </section>}
        {item.summary && <section className="space-y-1 border-t border-border pt-3">
          <h3 className="font-medium">{R.details.summary}</h3>
          <p className="whitespace-pre-wrap break-words">{item.summary}</p>
        </section>}
        <section className="space-y-1 border-t border-border pt-3">
          <h3 className="font-medium">{C.history}</h3>
          <ol className="space-y-1 break-words text-xs text-muted-foreground">
            <li>{started ? C.started : C.queued}: <time dateTime={item.startedAt}>{date(item.startedAt)}</time></li>
            {history.map((line, index) => <li key={index}>{line}</li>)}
            {item.endedAt !== undefined && <li>{C.ended}: <time dateTime={item.endedAt}>{date(item.endedAt)}</time></li>}
          </ol>
        </section>
      </div>
    </article>
  );
}
