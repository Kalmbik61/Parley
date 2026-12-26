/**
 * Копии, оставшиеся после этапов: в них есть то, что не вошло в результат. Убирает копию только человек: первый вызов
 * ничего не удаляет и отдаёт список, второй подтверждает именно его (`seen`).
 */
import { useState } from 'react';
import type { TaskFlowCopyRemoval, TaskFlowView } from '@parley/protocol';
import type { ParleyBridge } from '../../shared/bridge.js';
import { decodeIpcError } from '../../shared/ipc-error.js';
import { S } from '../../shared/strings.js';
import { Button } from '../ui/button.js';

type Copy = TaskFlowView['copies'][number];
type Removal = Extract<TaskFlowCopyRemoval, { removed: false }>;

const size = (bytes: number): string => (bytes >= 1e9 ? `${(bytes / 1e9).toFixed(1)} GB` : `${Math.max(1, Math.round(bytes / 1e6))} MB`);

function Files({ files, total }: { files: string[]; total: number }): JSX.Element {
  return (
    <ul className="m-0 max-h-40 list-disc overflow-y-auto pl-4">
      {files.map(file => <li key={file} className="[overflow-wrap:anywhere]">{file}</li>)}
      {total > files.length && <li className="list-none">{S.flow.team.copies.more(total - files.length)}</li>}
    </ul>
  );
}

function KeptCopy({ bridge, projectId, taskId, copy, onRemoved }: {
  bridge: ParleyBridge; projectId: string; taskId: string; copy: Copy; onRemoved(): void;
}): JSX.Element {
  const words = S.flow.team.copies;
  const [confirm, setConfirm] = useState<Removal | null>(null);
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const act = async (call: () => Promise<void>): Promise<void> => {
    setPending(true);
    setError(null);
    try {
      await call();
    } catch (failure) {
      setError(decodeIpcError(failure).message);
    }
    setPending(false);
  };
  const at = { projectId, taskId, attemptId: copy.attemptId };
  const remove = (seen?: string): Promise<void> => act(async () => {
    const answer = await bridge.call('tasks.flow.removeCopy', { ...at, ...(seen === undefined ? {} : { seen }) });
    if (answer.removed) onRemoved();
    else setConfirm(answer);
  });

  return (
    <div className="flex min-w-0 flex-col gap-1.5 text-xs" data-flow-copy={copy.why}>
      <p className="m-0 [overflow-wrap:anywhere]">
        {copy.total > 0 ? words.left(copy.total) : words.kept} {S.flow.team.stageName[copy.stage]}, {S.flow.team.round(copy.round)}
        {copy.bytes !== null && ` · ${size(copy.bytes)}`}
      </p>
      {copy.why !== 'excluded' && <p className="m-0 text-muted-foreground">{words.why[copy.why as keyof typeof words.why] ?? copy.why}</p>}
      {confirm === null ? (
        copy.files.length > 0 && <details><summary>{words.files}</summary><Files files={copy.files} total={copy.total} /></details>
      ) : (
        <>
          <p className="m-0 [overflow-wrap:anywhere]">{words.confirm(confirm.path)}</p>
          <Files files={confirm.files} total={confirm.files.length} />
        </>
      )}
      {error !== null && <p role="alert" className="m-0 text-destructive [overflow-wrap:anywhere]">{error}</p>}
      <div className="flex flex-wrap gap-1.5">
        {copy.why !== 'missing' && (
          <Button type="button" size="xs" variant="secondary" disabled={pending} data-flow-action="open-kept-copy"
            onClick={() => { void act(async () => { await bridge.app.openPath((await bridge.call('tasks.flow.copy', at)).path); }); }}>{S.flow.team.openCopy}</Button>
        )}
        {/* Подменённую папку хост не удаляет никогда — кнопки нет. */}
        {copy.why !== 'replaced' && (confirm === null ? (
          <Button type="button" size="xs" variant="ghost" disabled={pending} data-flow-action="remove-copy" onClick={() => { void remove(); }}>{words.remove}</Button>
        ) : (
          <>
            <Button type="button" size="xs" variant="destructive" disabled={pending} data-flow-action="confirm-remove-copy" onClick={() => { void remove(confirm.seen); }}>{words.confirmRemove}</Button>
            <Button type="button" size="xs" variant="ghost" disabled={pending} onClick={() => setConfirm(null)}>{words.cancel}</Button>
          </>
        ))}
      </div>
    </div>
  );
}

export function FlowCopies({ bridge, projectId, taskId, copies, onRemoved }: {
  bridge: ParleyBridge; projectId: string; taskId: string; copies: Copy[]; onRemoved(): void;
}): JSX.Element | null {
  if (copies.length === 0) return null;
  return (
    <div className="flex min-w-0 flex-col gap-3 rounded-lg border border-border p-3" data-flow-copies="">
      {copies.map(copy => <KeptCopy key={copy.attemptId} bridge={bridge} projectId={projectId} taskId={taskId} copy={copy} onRemoved={onRemoved} />)}
    </div>
  );
}
