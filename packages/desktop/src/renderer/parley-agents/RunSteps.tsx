import { useId, useState } from 'react';
import { ChevronDown, ChevronRight } from 'lucide-react';
import type { Result } from '@parley/protocol';
import { S } from '../../shared/strings.js';

export type RunStep = Result<'agents.runSteps'>['steps'][number];

interface RunStepsProps {
  steps: readonly RunStep[];
  startedAt: number | null;
  elapsedMs: number;
  live: boolean;
  loading: boolean;
  failed: boolean;
}

const seconds = (ms: number): string => (ms / 1000).toFixed(1);

export function RunSteps({ steps, startedAt, elapsedMs, live, loading, failed }: RunStepsProps): JSX.Element {
  const D = S.parleyAgents.runs.details;
  const J = D.journal;
  const origin = startedAt ?? steps[0]?.startedAt ?? 0;
  const span = Math.max(1, elapsedMs, ...steps.map(step => step.startedAt - origin + (step.durationMs ?? 0)));
  const tools = steps.filter(step => step.kind === 'tool');
  return (
    <div className="space-y-2 text-sm">
      {failed && <p role="alert" className="text-destructive">{J.failed}</p>}
      {steps.length === 0 ? (
        !failed && <p className="text-muted-foreground">{loading ? J.loading : J.empty}</p>
      ) : (
        <>
          <p className="flex flex-wrap gap-x-3 text-xs text-muted-foreground">
            <span>{D.tools(tools.length)}</span>
            <span>{J.toolTime(seconds(tools.reduce((sum, step) => sum + (step.durationMs ?? 0), 0)))}</span>
            <span>{J.errors(tools.filter(step => step.ok === false).length)}</span>
            {live && <span className="font-medium">{J.live}</span>}
          </p>
          <ol className="space-y-1">
            {steps.map(step => <StepRow key={step.seq} step={step} origin={origin} span={span} />)}
          </ol>
        </>
      )}
    </div>
  );
}

function StepRow({ step, origin, span }: { step: RunStep; origin: number; span: number }): JSX.Element {
  const D = S.parleyAgents.runs.details;
  const J = D.journal;
  const id = useId();
  const [expanded, setExpanded] = useState(false);
  const Chevron = expanded ? ChevronDown : ChevronRight;
  const offset = Math.max(0, step.startedAt - origin);
  const duration = step.durationMs === null ? D.notStarted : D.seconds(Number(seconds(step.durationMs)));
  const barStart = Math.min(100, offset / span * 100);
  const barWidth = Math.min(100 - barStart, (step.durationMs ?? 0) / span * 100);
  return (
    <li className="min-w-0" data-step={step.seq}>
      <button type="button" aria-expanded={expanded} aria-controls={id} onClick={() => setExpanded(!expanded)}
        className="flex w-full min-w-0 items-center gap-2 rounded-md px-2 py-1.5 text-left hover:bg-accent aria-expanded:bg-accent">
        <span className="w-14 shrink-0 text-xs tabular-nums text-muted-foreground">+{D.seconds(Number(seconds(offset)))}</span>
        <Chevron size={12} className="shrink-0" aria-hidden />
        <span className="min-w-0 flex-1 truncate font-mono text-xs" title={step.tool ?? undefined}>{step.tool ?? J.note}</span>
        {step.ok === false && <span className="shrink-0 text-xs text-destructive">{D.toolFailed}</span>}
        <span className="relative hidden h-1.5 w-1/4 overflow-hidden rounded-full bg-muted sm:block" aria-hidden>
          <span className="absolute h-full min-w-1 rounded-full bg-current" style={{ left: `min(${barStart}%, calc(100% - .25rem))`, width: `${barWidth}%` }} />
        </span>
        <span className="w-12 shrink-0 text-right text-xs tabular-nums text-muted-foreground">{duration}</span>
      </button>
      <dl id={id} hidden={!expanded} className="grid gap-2 p-2 sm:grid-cols-2">
        {step.kind === 'tool' && <StepField label={J.input} value={step.input ?? D.notStarted} />}
        <StepField label={J.output} value={step.output ?? (step.ok === null && step.durationMs === null ? J.inProgress : D.notStarted)} />
      </dl>
    </li>
  );
}

function StepField({ label, value }: { label: string; value: string }): JSX.Element {
  return (
    <div className="min-w-0">
      <dt className="mb-1 text-xs font-medium text-muted-foreground">{label}</dt>
      <dd><pre className="max-h-56 overflow-auto whitespace-pre-wrap break-words rounded-lg bg-muted p-2 text-xs">{value}</pre></dd>
    </div>
  );
}
