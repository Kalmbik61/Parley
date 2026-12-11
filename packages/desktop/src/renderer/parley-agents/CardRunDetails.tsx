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
  const started = item.state !== 'queued' || (dispatch?.attempts ?? 0) > 0;
  // Живая запись агента `own` сессию не открывает (Р10): ни по записи диспетчера, ни, пока её нет в окне, по режиму агента.
  const ownMode = useParleyAgentsStore(s => s.agents.find(agent => agent.stem === item.agent)?.mode === 'own');
  const ownLive = isOwnLive(dispatch) || (dispatch === undefined && ownMode && item.endedAt === undefined);
  const sessionRef = ownLive ? undefined : item.sessionRef;

  return (
    <article className="flex h-full min-h-0 min-w-0 flex-col gap-3 p-(--space-3)" data-card-run-details={item.id}>
      <header className="min-w-0 shrink-0 space-y-1">
        {item.cardId !== undefined && <p className="text-xs text-muted-foreground">{C.id(item.cardId)}</p>}
        <h2 className="break-words font-heading text-lg">{card?.title ?? item.title}</h2>
        <p className="text-xs text-muted-foreground">{agentName} · {sourceLabel} · {R.states[item.state]}</p>
      </header>
      <div className="scrollbar-sleek min-h-0 flex-1 space-y-3 overflow-y-auto text-sm">
        {card?.details && <p className="whitespace-pre-wrap break-words">{card.details}</p>}
        {sessionRef !== undefined && <Button type="button" size="sm" variant="outline" onClick={() => {
          if (!applyFocusTarget({ kind: 'session', ref: sessionRef }, buildFocusTargetDeps())) toast(S.notifications.targetGone);
        }}>{C.openSession}</Button>}
        <section className="space-y-1">
          <h3 className="font-medium">{C.history}</h3>
          <ol className="space-y-1 text-xs text-muted-foreground">
            <li>{started ? C.started : R.states.queued}: <time dateTime={item.startedAt}>{date(item.startedAt)}</time></li>
            {history.map((line, index) => <li key={index}>{line}</li>)}
            {item.endedAt !== undefined && <li>{C.ended}: <time dateTime={item.endedAt}>{date(item.endedAt)}</time></li>}
          </ol>
        </section>
      </div>
      <Button type="button" size="sm" variant="outline" className="self-start" onClick={onClose}>{R.details.back}</Button>
    </article>
  );
}
