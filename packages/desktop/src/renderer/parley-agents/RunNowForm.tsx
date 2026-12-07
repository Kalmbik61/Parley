/**
 * «Run now»: проект, провайдер, модель и задача для одного запуска агента. Поля цели общие с формой расписания
 * (`RunTargetFields`): что можно выбрать, решает хост, отказ хоста показан его же словами.
 */
import { useState } from 'react';
import type { ParleyBridge } from '../../shared/bridge.js';
import { S } from '../../shared/strings.js';
import { Button } from '../ui/button.js';
import { useParleyAgentsStore } from './agents-store.js';
import { hostSentence } from './run-text.js';
import { RunTargetFields, TaskField, useRunTarget } from './RunTargetFields.js';

export interface RunNowFormProps {
  bridge: ParleyBridge;
  /** Имя файла агента. */
  stem: string;
  /** Форма закрыта: «Back» или принятый хостом запуск. */
  onClose: () => void;
}

export function RunNowForm({ bridge, stem, onClose }: RunNowFormProps): JSX.Element {
  const F = S.parleyAgents.runs.form;
  const agentName = useParleyAgentsStore(s => s.agents.find(a => a.stem === stem)?.name ?? stem);
  const target = useRunTarget(bridge);
  const [task, setTask] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const { project, provider, model } = target;
  const canStart = !busy && project !== null && provider !== null && task.trim() !== '';

  const start = async (): Promise<void> => {
    if (!canStart || project === null || provider === null) return;
    setBusy(true); setError(null);
    try {
      await bridge.call('agents.runNow', {
        stem, projectPath: project, task, provider,
        ...(model === null ? {} : { model }),
      });
      void useParleyAgentsStore.getState().loadRuns(bridge);
      onClose();
    } catch (err: unknown) {
      console.warn('[parley] agents.runNow', err);
      setError(hostSentence(err, F.failed));
      setBusy(false);
    }
  };

  return (
    <div className="flex h-full min-h-0 flex-col gap-3 p-(--space-3)" data-run-now-form={stem}>
      <h2 className="shrink-0 truncate font-heading text-lg" title={F.title(agentName)}>{F.title(agentName)}</h2>
      <div className="scrollbar-sleek flex min-h-0 flex-1 flex-col gap-3 overflow-y-auto pr-1 text-sm">
        <RunTargetFields target={target} busy={busy} />
        <TaskField value={task} disabled={busy} onChange={setTask} />
      </div>
      <div className="flex min-w-0 shrink-0 flex-col gap-2">
        {error !== null && <p role="alert" className="break-words text-xs text-destructive">{error}</p>}
        <div className="flex flex-wrap items-center gap-2">
          <Button type="button" size="sm" disabled={!canStart} onClick={() => void start()}>{busy ? F.starting : F.start}</Button>
          <Button type="button" size="sm" variant="outline" disabled={busy} onClick={onClose}>{F.back}</Button>
        </div>
      </div>
    </div>
  );
}
