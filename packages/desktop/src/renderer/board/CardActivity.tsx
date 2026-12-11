import { FEED_PROGRESS_RECENT_LIMIT, type ProgressResult } from '@parley/protocol';
import { displayLocale } from '../../shared/app-locale.js';
import { S } from '../../shared/strings.js';

interface CardActivityProps {
  history: readonly string[];
  progress: ProgressResult | null;
  hasSession: boolean;
  needDetail: string | null;
}

export function CardActivity({ history, progress, hasSession, needDetail }: CardActivityProps): JSX.Element | null {
  if (history.length === 0 && !hasSession) return null;

  const steps = progress?.availability === 'available'
    ? progress.recent.filter(step => step.status !== 'running').slice(-FEED_PROGRESS_RECENT_LIMIT)
    : [];
  const labels = S.island.progress;
  return (
    <div className="flex shrink-0 flex-col gap-2">
      <h3 className="text-xs font-medium uppercase text-muted-foreground">{S.board.activity}</h3>
      {history.length > 0 && (
        <ul className="flex flex-col gap-0.5 text-sm">
          {history.map((line, index) => <li key={index} className="[overflow-wrap:anywhere]">{line}</li>)}
        </ul>
      )}
      {hasSession && (steps.length === 0
        ? <p className="text-sm text-muted-foreground">{S.board.noStepsYet}</p>
        : <ol className="flex flex-col gap-0.5 text-sm">
            {steps.map(step => {
              const at = step.endedAt ?? step.at;
              return (
                <li key={step.id} className="flex flex-wrap gap-x-2">
                  <span>{labels.category[step.category]}</span>
                  <span className="text-muted-foreground">{labels.status[step.status]}</span>
                  <time className="text-muted-foreground" dateTime={at}>
                    {new Date(at).toLocaleTimeString(displayLocale(), { hour: '2-digit', minute: '2-digit', second: '2-digit' })}
                  </time>
                </li>
              );
            })}
          </ol>)}
      {needDetail !== null && <p className="text-sm [overflow-wrap:anywhere]">{S.board.dispatch.waitsFor(needDetail)}</p>}
    </div>
  );
}
