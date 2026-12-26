import { useId, useState } from 'react';
import type { Params } from '@parley/protocol';
import type { ParleyBridge } from '../../shared/bridge.js';
import { S } from '../../shared/strings.js';
import { projectName } from '../lib/project-name.js';
import { useNow } from '../lib/use-now.js';
import { useUiStore } from '../store/ui.js';
import { useWorksStore, listedWorks } from '../store/works.js';
import { Button } from '../ui/button.js';
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '../ui/select.js';
import { Textarea } from '../ui/textarea.js';
import { FIT_LIST } from './RunTargetFields.js';
import { useParleyAgentsStore } from './agents-store.js';
import { hostSentence, runCancellable, runDurationText, runStateText } from './run-text.js';

type TryDraft = Extract<Params<'agents.runNow'>, { draft: unknown }>['draft'];

interface TryPanelProps {
  bridge: ParleyBridge;
  draft: TryDraft;
  provider: string | undefined;
  /** Модель черновика; без неё — по умолчанию провайдера. */
  model?: string | undefined;
  locked: boolean;
  valid: boolean;
  onOpenRun(runId: string): void;
}

export function TryPanel({ bridge, draft, provider, model, locked, valid, onOpenRun }: TryPanelProps): JSX.Element {
  const T = S.parleyAgents.tryPanel;
  const R = S.parleyAgents.runs;
  const id = useId();
  const entries = useWorksStore(s => listedWorks(s.entries));
  const hidden = useUiStore(s => s.ui.hiddenProjects);
  const projects = [...new Set(entries.map(entry => entry.projectPath))].filter(path => !hidden.includes(path)).sort();
  const [selectedProject, setSelectedProject] = useState<string | null>(null);
  const project = selectedProject !== null && projects.includes(selectedProject) ? selectedProject : projects[0] ?? null;
  const [task, setTask] = useState('');
  const [runId, setRunId] = useState<string | null>(null);
  const [starting, setStarting] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const run = useParleyAgentsStore(s => s.runs.find(row => row.id === runId));
  const runsFailed = useParleyAgentsStore(s => s.runsFailed);
  const now = useNow(1000 * 30);
  const busy = starting || (runId !== null && (run === undefined || runCancellable(run.state)));
  const canStart = valid && !locked && !busy && project !== null && provider !== undefined && provider !== '' && task.trim() !== '';

  const start = async (): Promise<void> => {
    if (!canStart || project === null || provider === undefined) return;
    setStarting(true);
    setError(null);
    try {
      const result = await bridge.call('agents.runNow', { draft, projectPath: project, task, provider, ...(model === undefined ? {} : { model }) });
      if (result.kind !== 'run') { setError(R.form.failed); return; }
      setRunId(result.runId);
      // После первого чтения строку обновляет AgentsSync по agents.changed.
      void useParleyAgentsStore.getState().loadRuns(bridge);
    } catch (err: unknown) {
      setError(hostSentence(err, R.form.failed));
    } finally {
      setStarting(false);
    }
  };

  return (
    <aside aria-labelledby={id + '-title'} className="flex min-w-0 flex-col gap-3 rounded-xl border bg-muted/40 p-3">
      <h3 id={id + '-title'} className="font-heading text-base">{T.title}</h3>
      <p className="text-xs text-muted-foreground">{T.hint}</p>
      <div className="flex min-w-0 flex-col gap-1">
        <span className="text-xs text-muted-foreground">{R.form.project}</span>
        {project === null ? <p className="text-xs text-muted-foreground">{R.form.noProjects}</p> : (
          <Select value={project} disabled={busy || locked} onValueChange={setSelectedProject}>
            <SelectTrigger aria-label={R.form.project} className="min-w-0 max-w-full"><SelectValue /></SelectTrigger>
            <SelectContent className={FIT_LIST} collisionPadding={8}>
              {projects.map(path => <SelectItem key={path} value={path} title={path}>{projectName(path)}</SelectItem>)}
            </SelectContent>
          </Select>
        )}
      </div>
      <div className="flex min-w-0 flex-col gap-1">
        <label htmlFor={id + '-task'} className="text-xs text-muted-foreground">{R.form.task}</label>
        <Textarea id={id + '-task'} value={task} disabled={busy || locked} onChange={event => setTask(event.target.value)} />
      </div>
      <Button type="button" size="sm" className="self-start" disabled={!canStart} onClick={() => void start()}>
        {starting ? R.form.starting : T.start}
      </Button>
      {error !== null && <p role="alert" className="break-words text-xs text-destructive">{error}</p>}
      {runId !== null && (
        <div className="flex min-w-0 flex-col gap-2 rounded-lg border bg-card p-3">
          <div role="status" className="space-y-1.5 text-xs">
            {run === undefined ? <p>{runsFailed ? R.details.error : R.details.loading}</p> : (
              <>
                <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
                  <span className="rounded-full bg-muted px-2 py-0.5 font-medium">{runStateText(run)}</span>
                  <span className="text-muted-foreground">{runDurationText(run, now.getTime())}</span>
                  <span className="text-muted-foreground">{R.details.tools(run.toolCalls)}</span>
                </div>
                <p className="whitespace-pre-wrap break-words">{run.summary || R.details.noSummary}</p>
              </>
            )}
          </div>
          <Button type="button" variant="link" size="sm" className="h-auto self-start p-0" onClick={() => onOpenRun(runId)}>
            {T.steps}
          </Button>
        </div>
      )}
    </aside>
  );
}
