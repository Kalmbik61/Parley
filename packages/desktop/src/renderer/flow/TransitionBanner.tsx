/**
 * Что человеку нужно знать о переводе задач проекта: прежний перевод оборвался или файлы проекта в базе правили мимо
 * Parley. Сама ничего не меняет; увиденные правки окно помнит по отпечатку файла.
 */
import { useEffect, useState } from 'react';
import type { TaskExternalChange, TaskTransitionState } from '@parley/protocol';
import type { ParleyBridge } from '../../shared/bridge.js';
import { S } from '../../shared/strings.js';
import { Button } from '../ui/button.js';

const SEEN_KEY = 'parley.flow.seen-external';
const LISTED = 5;

const changeKey = (change: TaskExternalChange): string => `${change.path} ${change.digest} ${change.kind} ${change.number ?? ''}`;
const seenChanges = (): string[] => {
  try { return JSON.parse(localStorage.getItem(SEEN_KEY) ?? '[]') as string[]; } catch { return []; }
};

export function TransitionBanner({ bridge, projectPath, onReview }: {
  bridge: Pick<ParleyBridge, 'call' | 'on'>; projectPath: string; onReview(to: TaskTransitionState['mode']): void;
}): JSX.Element | null {
  const [state, setState] = useState<TaskTransitionState | null>(null);
  const [seen, setSeen] = useState(seenChanges);
  useEffect(() => {
    let closed = false;
    let id: string | null = null;
    const read = (): void => {
      void bridge.call('tasks.transition.get', { projectPath }).then(next => {
        if (closed) return;
        id = next.projectId;
        setState(next);
      }).catch(() => {});
    };
    read();
    const off = bridge.on('tasks.changed', event => { if (event.projectId === id) read(); });
    return () => { closed = true; off(); };
  }, [bridge, projectPath]);

  if (state === null) return null;
  const T = S.board.transition;
  const external = state.external.filter(change => !seen.includes(changeKey(change)));
  const { interrupted } = state;
  if (interrupted === null && external.length === 0) return null;
  const dismiss = (): void => {
    const next = [...seen, ...external.map(changeKey)].slice(-500);
    localStorage.setItem(SEEN_KEY, JSON.stringify(next));
    setSeen(next);
  };
  return (
    <div role="status" data-transition-banner="" className="mx-(--space-3) mt-(--space-3) flex flex-col gap-1 rounded-lg border border-primary/30 bg-primary/10 p-2.5 text-xs">
      {interrupted !== null && (
        <>
          <p className="font-medium">{T.interruptedTitle}</p>
          <p>{T.interrupted[interrupted.to]}</p>
          <div><Button type="button" size="sm" data-transition-action="review" onClick={() => onReview(interrupted.to)}>{T.review}</Button></div>
        </>
      )}
      {external.length > 0 && (
        <>
          <p className="font-medium">{T.externalTitle}</p>
          <ul>
            {external.slice(0, LISTED).map(change => (
              <li key={changeKey(change)} className="[overflow-wrap:anywhere]">
                {[T.external[change.kind], change.number, change.title, change.path].filter(Boolean).join(' ')}
              </li>
            ))}
            {external.length > LISTED && <li>{T.more(external.length - LISTED)}</li>}
          </ul>
          <div><Button type="button" size="sm" variant="secondary" data-transition-action="seen" onClick={dismiss}>{T.seen}</Button></div>
        </>
      )}
    </div>
  );
}
