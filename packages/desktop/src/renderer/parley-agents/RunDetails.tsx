import { useEffect, useState } from 'react';
import { ArrowLeft } from 'lucide-react';
import type { AgentRunDetail } from '@parley/protocol';
import type { ParleyBridge } from '../../shared/bridge.js';
import { S } from '../../shared/strings.js';
import { AgentStateDot } from '../components/AgentStateDot.js';
import { isoMs } from '../lib/iso-time.js';
import { formatTokens } from '../lib/metrics-line.js';
import { projectName } from '../lib/project-name.js';
import { relativeTime } from '../lib/relative-time.js';
import { useNow } from '../lib/use-now.js';
import { useHostStore } from '../store/host.js';
import { useProvidersStore } from '../store/providers.js';
import { Button } from '../ui/button.js';
import { Tabs, TabsContent, TabsList, TabsTrigger } from '../ui/tabs.js';
import { AgentAvatar } from './AgentAvatar.js';
import { useParleyAgentsStore } from './agents-store.js';
import { RunSteps, type RunStep } from './RunSteps.js';
import { runCancellable, runDot, runDurationText, runReasonText, runStateText } from './run-text.js';

export interface RunDetailsProps {
  bridge: ParleyBridge;
  runId: string;
  onClose: () => void;
  initialTab?: 'result' | 'steps';
  stepsAvailable?: boolean;
  sourceLabel?: string | undefined;
}

export function RunDetails(props: RunDetailsProps): JSX.Element {
  return <ReadRunDetails key={props.runId} {...props} />;
}

function ReadRunDetails({ bridge, runId, onClose, initialTab = 'result', stepsAvailable = false, sourceLabel }: RunDetailsProps): JSX.Element {
  const R = S.parleyAgents.runs;
  const D = R.details;
  const row = useParleyAgentsStore(s => stepsAvailable ? undefined : s.runs.find(run => run.id === runId));
  const agents = useParleyAgentsStore(s => s.agents);
  const providers = useProvidersStore(s => s.providers);
  const connections = useHostStore(s => s.connections);
  const [run, setRun] = useState<AgentRunDetail | null | undefined>(undefined);
  const [failed, setFailed] = useState(false);
  const [stopping, setStopping] = useState(false);
  const [stopError, setStopError] = useState(false);
  const [steps, setSteps] = useState<RunStep[]>();
  const [stepsFailed, setStepsFailed] = useState(false);
  const now = useNow(1_000);

  const signature = row === undefined ? null : `${row.state}:${row.toolCalls}:${row.endedAt ?? ''}`;
  useEffect(() => {
    let ticket = 0;
    const read = (): void => {
      const request = ++ticket;
      void bridge.call('agents.run', { runId }).then(
        ({ run: next }) => { if (request === ticket) { setRun(next); setFailed(false); } },
        () => { if (request === ticket) setFailed(true); },
      );
    };
    const unsubscribe = stepsAvailable ? bridge.on('agents.changed', event => {
      if (event.what === 'runs') read();
    }) : undefined;
    read();
    return () => { ticket++; unsubscribe?.(); };
  }, [bridge, runId, signature, connections, stepsAvailable]);

  useEffect(() => {
    if (!stepsAvailable) return;
    let ticket = 0;
    const read = (): void => {
      const request = ++ticket;
      // Уже видимый шаг может дописаться тем же seq, поэтому курсор последней строки здесь не годится.
      void bridge.call('agents.runSteps', { runId }).then(
        result => { if (request === ticket) { setSteps(result.steps); setStepsFailed(false); } },
        () => { if (request === ticket) setStepsFailed(true); },
      );
    };
    const unsubscribe = bridge.on('agents.changed', event => {
      if (event.what === 'run-steps' && event.runId === runId) read();
    });
    read();
    return () => { ticket++; unsubscribe(); };
  }, [bridge, runId, connections, stepsAvailable]);

  const back = <Button type="button" size="sm" variant="ghost" className="self-start shrink-0" onClick={onClose}><ArrowLeft aria-hidden />{D.back}</Button>;
  if (run === undefined || run === null) {
    return (
      <div className="flex h-full min-h-0 flex-col gap-3 p-(--space-3)">
        {back}
        <h2 className="shrink-0 font-heading text-lg">{D.title}</h2>
        {run === null ? <p role="alert" className="text-sm text-destructive">{D.gone}</p>
          : failed ? <p role="alert" className="text-sm text-destructive">{D.error}</p>
            : <p role="status" className="text-sm text-muted-foreground">{D.loading}</p>}
      </div>
    );
  }

  const stop = async (): Promise<void> => {
    setStopping(true); setStopError(false);
    try {
      if (!(await bridge.call('agents.cancelRun', { runId })).ok) setStopError(true);
    } catch {
      setStopError(true);
    } finally {
      setStopping(false);
    }
  };

  const agent = agents.find(entry => entry.stem === run.agent) ?? { name: run.agent, color: 'slate' as const };
  const providerLabel = providers.find(p => p.id === run.provider)?.label ?? run.provider;
  const provider = run.model === null ? providerLabel : `${providerLabel} · ${run.model}`;
  const usage = run.usage;
  const active = runCancellable(run.state);
  const startedAt = run.startedAt === null ? null : isoMs(run.startedAt);
  const endedAt = run.endedAt === null ? null : isoMs(run.endedAt);
  const elapsedMs = startedAt === null ? 0 : Math.max(0, (endedAt ?? (active ? now.getTime() : startedAt)) - startedAt);
  const stepCount = Math.max(run.toolCalls, steps?.filter(step => step.kind === 'tool').length ?? 0);
  // Старые записи хранят только итог вызова, без входа, выхода и длительности.
  const stepsLoading = stepsAvailable && steps === undefined && !stepsFailed;
  const displayedSteps = stepsLoading ? [] : steps?.length ? steps : run.toolRefs.map((ref, seq): RunStep => ({
    seq, kind: 'tool', tool: ref.tool, ok: ref.ok, startedAt: ref.at, durationMs: null, input: null, output: null,
  }));
  const duration = runDurationText(run, now.getTime());
  const scroll = 'scrollbar-sleek flex min-h-0 flex-1 flex-col gap-3 overflow-y-auto pr-1 pb-6 text-sm [mask-image:linear-gradient(to_bottom,black_calc(100%_-_1.5rem),transparent)]';

  return (
    <div className="flex h-full min-h-0 min-w-0 flex-col gap-3 p-(--space-3)" data-run-details={run.id} data-run-state={run.state}>
      {back}
      <div className="flex min-w-0 shrink-0 items-start gap-2">
        <AgentAvatar agent={agent} size="sm" />
        <div className="min-w-0 flex-1">
          <h2 className="break-words font-heading text-lg">{agent.name}</h2>
          <div className="flex flex-wrap items-center gap-x-2 gap-y-1 text-xs text-muted-foreground">
            <span className="inline-flex items-center gap-1 rounded-full bg-muted px-2 py-0.5">
              <AgentStateDot state={runDot(run.state)} lifecycle="closed" />
              {runStateText(run)}
              {startedAt !== null && <span>· {duration}</span>}
            </span>
            <span>{D.progress(stepCount, Math.floor(elapsedMs / 60_000), run.maxMinutes)}</span>
          </div>
        </div>
        {active && <Button type="button" size="sm" variant="outline" disabled={stopping} onClick={() => void stop()}>
          {stopping ? D.stopping : D.stop}
        </Button>}
      </div>
      {stopError && <p role="alert" className="text-xs text-destructive">{D.stopFailed}</p>}
      <p className="flex flex-wrap gap-x-3 gap-y-1 text-xs text-muted-foreground">
        <span>{sourceLabel ?? R.activity.sources[run.trigger === 'schedule' ? 'schedule' : 'run']}</span>
        <span title={run.projectPath}>{projectName(run.projectPath)}</span>
        <span>{provider}</span>
      </p>
      <Tabs defaultValue={initialTab} className="flex min-h-0 flex-1 flex-col">
        <TabsList aria-label={D.title} className="shrink-0 justify-start">
          <TabsTrigger value="result">{D.tabs.result}</TabsTrigger>
          <TabsTrigger value="steps">{D.tabs.steps}</TabsTrigger>
          <TabsTrigger value="task">{D.tabs.task}</TabsTrigger>
        </TabsList>
        <TabsContent value="result" className={scroll}>
          <dl className="space-y-3">
            {run.reason !== null && run.reason !== '' && <Field label={D.reason} value={runReasonText(run.reason)} />}
            <Field label={D.summary} value={run.summary || D.noSummary} />
            <Field label={D.duration} value={duration} />
            {usage !== null && (usage.inputTokens !== null || usage.outputTokens !== null)
              && <Field label={D.tokens} value={D.tokensValue(usage.inputTokens === null ? '?' : formatTokens(usage.inputTokens), usage.outputTokens === null ? '?' : formatTokens(usage.outputTokens))} />}
            {usage !== null && usage.costUsd !== null && <Field label={D.cost} value={D.costValue(usage.costUsd)} />}
          </dl>
        </TabsContent>
        <TabsContent value="steps" className={scroll}>
          <RunSteps steps={displayedSteps} startedAt={startedAt} elapsedMs={elapsedMs}
            live={run.state === 'running'} loading={stepsLoading} failed={stepsAvailable && stepsFailed} />
        </TabsContent>
        <TabsContent value="task" className={scroll}>
          <dl className="space-y-3">
            <Field label={D.task} value={run.task} />
            <Field label={D.project} value={run.projectPath} />
            <Field label={D.provider} value={provider} />
            <Field label={D.created} value={relativeTime(run.createdAt, now)} />
          </dl>
        </TabsContent>
      </Tabs>
      {failed && <p role="alert" className="text-xs text-destructive">{D.error}</p>}
    </div>
  );
}

function Field({ label, value }: { label: string; value: string }): JSX.Element {
  return (
    <div className="min-w-0 space-y-0.5">
      <dt className="text-xs text-muted-foreground">{label}</dt>
      <dd className="whitespace-pre-wrap break-words">{value}</dd>
    </div>
  );
}
