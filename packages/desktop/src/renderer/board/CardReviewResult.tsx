import { useState } from 'react';
import type { WindowWorkEntry, WorkSession } from '@parley/core';
import { HOST_ERROR_REASONS, type DispatchView, type SessionRef } from '@parley/protocol';
import { displayLocale } from '../../shared/app-locale.js';
import { decodeIpcError } from '../../shared/ipc-error.js';
import { S } from '../../shared/strings.js';
import { workKey } from '../../shared/work-keys.js';
import { tabId } from '../layout/ids.js';
import { useLayoutStore } from '../layout/store.js';
import { openTab } from '../layout/tree.js';
import { hostMethods, useHostSupports } from '../lib/capabilities.js';
import { useHostStore } from '../store/host.js';
import { Button } from '../ui/button.js';
import { cardReviewResult, missingReviewReport, reviewReportLabel } from './board-model.js';
import type { BoardCard, ReviewChangesSource } from './board-model.js';
import type { BoardBridge } from './board-store.js';
import { useDispatchStore } from './dispatch-store.js';

const C = S.board.reviewResult;

function Report({ session, kind }: { session: WorkSession; kind: 'session' | 'room' | 'reviewer' }): JSX.Element {
  const at = session.resultAt;
  return (
    <div className="flex min-w-0 flex-col gap-1.5">
      <h4 className="text-sm font-medium [overflow-wrap:anywhere]">{reviewReportLabel(session, kind)}</h4>
      {at !== null && Number.isFinite(Date.parse(at)) && (
        <p className="text-xs text-muted-foreground">{C.outcomeTime}{' · '}
          <time dateTime={at}>{new Date(at).toLocaleString(displayLocale(), { dateStyle: 'medium', timeStyle: 'short' })}</time>
        </p>
      )}
      {session.summary?.trim() && <p className="whitespace-pre-wrap text-sm [overflow-wrap:anywhere]">{session.summary}</p>}
      {session.artifacts.length > 0 && (
        <div className="text-xs">
          <p className="font-medium">{C.artifacts}</p>
          <ul className="mt-1 space-y-1">
            {session.artifacts.map(({ path, kind: artifactKind }, index) => (
              <li key={index} className="[overflow-wrap:anywhere]">{artifactKind}{' · '}<code>{path}</code></li>
            ))}
          </ul>
        </div>
      )}
    </div>
  );
}

type DiffData = { files: string[]; patch: string; truncated: boolean };
type DiffState = { kind: 'idle' | 'loading' | 'unavailable' | 'failed' } | { kind: 'ready'; diff: DiffData };

async function readDiff(bridge: BoardBridge, source: ReviewChangesSource): Promise<DiffData | null> {
  if (source.kind === 'capture') return bridge.call('board.dispatch.resultDiff', { rowId: source.rowId });
  const params = { ref: source.ref, patch: true };
  const result = source.kind === 'worktree'
    ? await bridge.call('worktrees.diff', params) : await bridge.call('changes.project', params);
  if ('branchDeleted' in result && result.branchDeleted) return null;
  return {
    files: result.files.map(file => file.path),
    patch: result.patch,
    truncated: (result.uncountedUntracked ?? 0) > 0 || result.patch.includes('\n# parley: patch omitted, too large to show ('),
  };
}

function openWorktreeDiff(ref: SessionRef, close: () => void): void {
  const key = workKey(ref.projectPath, ref.workId);
  const layout = useLayoutStore.getState();
  layout.setActiveWork(key);
  layout.apply(key, tree => openTab(tree, { kind: 'diff', id: tabId.diff(ref.sessionId, null), sessionId: ref.sessionId, commit: null }));
  close();
}

function Changes({ bridge, source, onClose }: { bridge: BoardBridge; source: ReviewChangesSource; onClose(): void }): JSX.Element {
  const method = source.kind === 'capture' ? 'board.dispatch.resultDiff' : source.kind === 'worktree' ? 'worktrees.diff' : 'changes.project';
  const supported = useHostSupports(method);
  const supportsDiffTab = useHostSupports('worktrees.mergeCheck');
  const [state, setState] = useState<DiffState>({ kind: 'idle' });
  const load = async (): Promise<void> => {
    if (state.kind === 'loading' || !hostMethods(useHostStore.getState().status).has(method)) return;
    setState({ kind: 'loading' });
    try {
      const diff = await readDiff(bridge, source);
      setState(diff === null ? { kind: 'unavailable' } : { kind: 'ready', diff });
    } catch (error: unknown) {
      const { code, data } = decodeIpcError(error);
      const reason = data?.['reason'];
      const unavailable = code === 'not_found' || code === 'unknown_method' || code === 'conflict'
        || reason === HOST_ERROR_REASONS.worktreeMissing || reason === HOST_ERROR_REASONS.notARepo || reason === HOST_ERROR_REASONS.gitMissing;
      setState({ kind: unavailable ? 'unavailable' : 'failed' });
    }
  };

  return (
    <div className="flex min-w-0 flex-col items-start gap-1.5 border-t border-border pt-2 text-xs">
      <h4 className="font-medium">{C.changes}</h4>
      <p className="text-muted-foreground">{C.sources[source.kind]}</p>
      {state.kind === 'ready' ? (
        <>
          {state.diff.truncated && <p role="status" className="text-status-warning-text">{C.truncated}</p>}
          {state.diff.files.length > 0 && (
            <ul className="max-h-36 w-full overflow-auto rounded bg-muted p-2 font-mono [overflow-wrap:anywhere]">
              {state.diff.files.map(path => <li key={path}>{path}</li>)}
            </ul>
          )}
          {state.diff.files.length === 0 && state.diff.patch === '' && !state.diff.truncated && <p role="status">{C.empty}</p>}
          {state.diff.patch !== '' && (
            <details className="w-full" open>
              <summary className="cursor-pointer font-medium">{C.diff}</summary>
              <pre className="mt-1 max-h-60 overflow-auto rounded bg-muted p-2 focus-visible:outline-offset-[-2px]" tabIndex={0} aria-label={C.diff}>{state.diff.patch}</pre>
            </details>
          )}
          {source.kind === 'worktree' && supportsDiffTab && state.diff.files.length > 0 && (
            <Button type="button" size="sm" variant="secondary" onClick={() => openWorktreeDiff(source.ref, onClose)}>{C.openDiff}</Button>
          )}
        </>
      ) : (
        <>
          {(!supported || state.kind === 'unavailable') && <p role="status" className="text-muted-foreground">{C.unavailable}</p>}
          {state.kind === 'failed' && <p role="status" className="text-destructive">{C.failed}</p>}
          {state.kind === 'loading' && <p role="status" className="text-muted-foreground">{C.loading}</p>}
          {supported && state.kind !== 'loading' && (
            <Button type="button" size="sm" variant="secondary" onClick={() => { void load(); }}>{C.loadChanges}</Button>
          )}
        </>
      )}
    </div>
  );
}

export function CardReviewResult({ bridge, card, entries, rows, onClose }: {
  bridge: BoardBridge; card: BoardCard; entries: readonly WindowWorkEntry[]; rows: readonly DispatchView[]; onClose(): void;
}): JSX.Element {
  const waitingForRows = useDispatchStore(state => state.supported && !state.rows.has(card.project.projectPath));
  const { target, author, reviewer, source } = cardReviewResult(card, entries, waitingForRows ? undefined : rows);
  return (
    <section className="flex min-w-0 flex-col gap-2.5 rounded-md border border-border bg-card p-3" data-board-review-result="">
      <h3 className="text-sm font-semibold">{C.title}</h3>
      {author === null ? <p className="text-sm text-muted-foreground">{missingReviewReport(target)}</p>
        : <Report session={author} kind={target?.kind ?? 'session'} />}
      {reviewer !== null && <div className="border-t border-border pt-2"><Report session={reviewer} kind="reviewer" /></div>}
      {source === null ? <p className="border-t border-border pt-2 text-xs text-muted-foreground">{C.unavailable}</p>
        : <Changes key={JSON.stringify([card.item.review, card.item.taken, source])} bridge={bridge} source={source} onClose={onClose} />}
    </section>
  );
}
