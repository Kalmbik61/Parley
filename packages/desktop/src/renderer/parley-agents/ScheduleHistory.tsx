import { useEffect, useState } from 'react';
import type { ParleyAgentsMethodResults } from '@parley/protocol';
import type { ParleyBridge } from '../../shared/bridge.js';
import { displayLocale } from '../../shared/app-locale.js';
import { S } from '../../shared/strings.js';
import { Dialog, DialogContent, DialogTitle } from '../ui/dialog.js';
import { hostSentence } from './run-text.js';
import { scheduleResultEntries } from './schedule-text.js';

interface ScheduleHistoryProps {
  bridge: ParleyBridge;
  scheduleId: string;
  name: string;
  onClose: () => void;
}

export function ScheduleHistory({ bridge, scheduleId, name, onClose }: ScheduleHistoryProps): JSX.Element {
  const L = S.parleyAgents.schedules;
  const [history, setHistory] = useState<ParleyAgentsMethodResults['agents.scheduleHistory'] | null>(null);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => {
    let alive = true;
    void bridge.call('agents.scheduleHistory', { scheduleId }).then(result => {
      if (alive) setHistory(result);
    }).catch((err: unknown) => {
      if (alive) setError(hostSentence(err, L.historyFailed));
    });
    return () => { alive = false; };
  }, [bridge, scheduleId, L.historyFailed]);

  const entries = history === null ? null : scheduleResultEntries(history);
  return (
    <Dialog open onOpenChange={open => { if (!open) onClose(); }}>
      <DialogContent aria-describedby={undefined}>
        <DialogTitle>{L.historyTitle(name)}</DialogTitle>
        <div className="scrollbar-sleek text-sm">
          {error !== null ? <p role="alert" className="text-destructive">{error}</p>
            : entries === null ? <p role="status">{L.historyLoading}</p>
              : entries.length === 0 ? <p>{L.historyEmpty}</p>
                : <ol className="divide-y divide-border">
                  {entries.map(entry => (
                    <li className="py-2" key={entry.key}>
                      <p>{entry.source} · {entry.state}</p>
                      <time className="text-xs text-muted-foreground" dateTime={entry.at}>{new Date(entry.at).toLocaleString(displayLocale())}</time>
                      {entry.detail !== '' && <p className="whitespace-pre-wrap break-words text-xs">{entry.detail}</p>}
                    </li>
                  ))}
                </ol>}
        </div>
      </DialogContent>
    </Dialog>
  );
}
