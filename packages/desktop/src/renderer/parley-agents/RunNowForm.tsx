/**
 * «Run now»: автономный запуск Reads или немедленный запуск Session и Own через карточку доски.
 * Поля проекта и провайдера общие с формой расписания; отказ хоста показан его же словами.
 */
import { useState } from 'react';
import { toast } from 'sonner';
import type { ParleyBridge } from '../../shared/bridge.js';
import { S } from '../../shared/strings.js';
import { Button } from '../ui/button.js';
import { useParleyAgentsStore } from './agents-store.js';
import { hostSentence } from './run-text.js';
import { RunTargetFields, TaskField, useRunTarget } from './RunTargetFields.js';
import { useRunWorkspace } from './RunWorkspaceField.js';
import { openBoard } from './open-board.js';

export interface RunNowFormProps {
  bridge: ParleyBridge;
  /** Имя файла агента. */
  stem: string;
  /** Форма закрыта: «Back» или принятый хостом запуск. */
  onClose: () => void;
}

export function RunNowForm({ bridge, stem, onClose }: RunNowFormProps): JSX.Element {
  const F = S.parleyAgents.runs.form;
  const agent = useParleyAgentsStore(s => s.agents.find(a => a.stem === stem));
  const agentName = agent?.name ?? stem;
  // Session и Own идут через карточку (Р4); Own — в отдельной копии проекта (Р10), провайдер — по `agentModes.own`.
  const own = agent?.mode === 'own';
  const session = agent?.mode === 'session' || own;
  const target = useRunTarget(bridge, undefined, session ? { preferredProvider: agent?.provider, ...(own ? { kind: 'own' as const } : {}) } : undefined);
  const [task, setTask] = useState('');
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const { project, provider, model } = target;
  const { workspace, workspaceField, creating } = useRunWorkspace(bridge, session ? project : null, pending);
  const busy = pending || creating;
  const canStart = !busy && project !== null && provider !== null && task.trim() !== '' && (!session || workspace !== null);

  const start = async (): Promise<void> => {
    if (!canStart || project === null || provider === null) return;
    setPending(true); setError(null);
    try {
      const result = await bridge.call('agents.runNow', {
        stem, task, provider,
        ...(workspace === null
          ? { projectPath: project, ...(model === null ? {} : { model }) }
          : { projectPath: workspace.projectPath, workId: workspace.id, accept: ['run', 'card'], ...(model === null ? {} : { model }) }),
      });
      if (result.kind === 'card' && workspace !== null) {
        toast(F.cardCreated(result.cardId), { action: { label: F.openBoard, onClick: () => openBoard(workspace) } });
      } else {
        void useParleyAgentsStore.getState().loadRuns(bridge);
      }
      onClose();
    } catch (err: unknown) {
      console.warn('[parley] agents.runNow', err);
      setError(hostSentence(err, F.failed));
      setPending(false);
    }
  };

  return (
    <div className="flex h-full min-h-0 flex-col gap-3 p-(--space-3)" data-run-now-form={stem}>
      <h2 className="shrink-0 truncate font-heading text-lg" title={F.title(agentName)}>{F.title(agentName)}</h2>
      <div className="scrollbar-sleek flex min-h-0 flex-1 flex-col gap-3 overflow-y-auto pr-1 text-sm">
        <RunTargetFields target={target} busy={busy} workspace={workspaceField} agent={agent} />
        <TaskField value={task} disabled={busy} onChange={setTask} hint={session ? F.sessionNote : F.taskHint} />
        {own && <p className="text-xs text-muted-foreground" data-run-own-copy="">{S.board.dispatch.ownCopy}</p>}
      </div>
      <div className="flex min-w-0 shrink-0 flex-col gap-2">
        {error !== null && <p role="alert" className="break-words text-xs text-destructive">{error}</p>}
        <div className="flex flex-wrap items-center gap-2">
          <Button type="button" size="sm" disabled={!canStart} onClick={() => void start()}>{pending ? F.starting : F.start}</Button>
          <Button type="button" size="sm" variant="outline" disabled={busy} onClick={onClose}>{F.back}</Button>
        </div>
      </div>
    </div>
  );
}
