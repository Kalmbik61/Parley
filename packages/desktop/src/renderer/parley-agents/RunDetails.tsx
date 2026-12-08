/**
 * Подробности запуска: состояние и причина словами, итог целиком, длительность, расход (только если CLI его отдал) и
 * вызовы инструментов. Запись читается через `agents.run`; перечитывается, когда строка запуска в списке сменила состояние
 * или число вызовов (список обновляет `AgentsSync` по событию). У ждущего и идущего запуска есть «Cancel run».
 */
import { useEffect, useState } from 'react';
import type { AgentRunDetail } from '@parley/protocol';
import type { ParleyBridge } from '../../shared/bridge.js';
import { S } from '../../shared/strings.js';
import { AgentStateDot } from '../components/AgentStateDot.js';
import { formatTokens } from '../lib/metrics-line.js';
import { projectName } from '../lib/project-name.js';
import { relativeTime } from '../lib/relative-time.js';
import { useNow } from '../lib/use-now.js';
import { useProvidersStore } from '../store/providers.js';
import { Button } from '../ui/button.js';
import { useParleyAgentsStore } from './agents-store.js';
import { runCancellable, runDot, runDurationText, runReasonText, runStateText } from './run-text.js';

export interface RunDetailsProps {
  bridge: ParleyBridge;
  runId: string;
  onClose: () => void;
}

export function RunDetails({ bridge, runId, onClose }: RunDetailsProps): JSX.Element {
  const D = S.parleyAgents.runs.details;
  const row = useParleyAgentsStore(s => s.runs.find(run => run.id === runId));
  const agents = useParleyAgentsStore(s => s.agents);
  const agentName = (stem: string): string => agents.find(a => a.stem === stem)?.name ?? stem;
  const providers = useProvidersStore(s => s.providers);
  const [run, setRun] = useState<AgentRunDetail | null | undefined>(undefined);
  const [failed, setFailed] = useState(false);
  const [cancelling, setCancelling] = useState(false);
  const [cancelError, setCancelError] = useState(false);
  const now = useNow(1000 * 30);

  const signature = row === undefined ? null : `${row.state}:${row.toolCalls}:${row.endedAt ?? ''}`;
  useEffect(() => {
    let alive = true;
    void bridge.call('agents.run', { runId }).then((result) => {
      if (!alive) return;
      setRun(result.run); setFailed(false);
    }).catch((err: unknown) => {
      console.warn('[parley] agents.run', err);
      if (alive) setFailed(true);
    });
    return () => { alive = false; };
  }, [bridge, runId, signature]);

  const back = <div><Button type="button" size="sm" variant="outline" onClick={onClose}>{D.back}</Button></div>;
  if (run === undefined || run === null) {
    return (
      <div className="flex h-full min-h-0 flex-col gap-3 p-(--space-3)">
        <h2 className="shrink-0 font-heading text-lg">{D.title}</h2>
        {run === null ? <p role="alert" className="text-sm text-destructive">{D.gone}</p>
          : failed ? <p role="alert" className="text-sm text-destructive">{D.error}</p>
            : <p className="text-sm text-muted-foreground">{D.loading}</p>}
        {back}
      </div>
    );
  }

  const cancel = async (): Promise<void> => {
    setCancelling(true); setCancelError(false);
    try {
      await bridge.call('agents.cancelRun', { runId });
    } catch (err: unknown) {
      console.warn('[parley] agents.cancelRun', err);
      setCancelError(true);
    } finally {
      setCancelling(false);
    }
  };

  // Название провайдера — из того же списка, что у формы; нет в списке — id.
  const providerLabel = providers.find(p => p.id === run.provider)?.label ?? run.provider;
  const usage = run.usage;
  const field = (label: string, value: string, extra?: string): JSX.Element => (
    <div className="flex min-w-0 flex-col gap-0.5">
      <dt className="text-xs text-muted-foreground">{label}</dt>
      <dd className={extra ?? 'break-words'}>{value}</dd>
    </div>
  );

  return (
    <div className="flex h-full min-h-0 flex-col gap-3 p-(--space-3)" data-run-details={run.id} data-run-state={run.state}>
      <div className="flex min-w-0 shrink-0 items-center gap-2">
        <AgentStateDot state={runDot(run.state)} lifecycle="closed" />
        <h2 className="min-w-0 flex-1 truncate font-heading text-lg" title={agentName(run.agent)}>{agentName(run.agent)}</h2>
        <span className="max-w-[50%] shrink truncate text-sm text-muted-foreground" title={runStateText(run)}>{runStateText(run)}</span>
      </div>
      <dl className="scrollbar-sleek flex min-h-0 flex-1 flex-col gap-3 overflow-y-auto pr-1 pb-6 text-sm [mask-image:linear-gradient(to_bottom,black_calc(100%_-_1.5rem),transparent)]">
        {run.reason !== null && run.reason !== '' && field(D.reason, runReasonText(run.reason))}
        {field(D.summary, run.summary === '' ? D.noSummary : run.summary, run.summary === '' ? 'text-muted-foreground' : 'whitespace-pre-wrap break-words')}
        {field(D.task, run.task, 'whitespace-pre-wrap break-words')}
        {field(D.project, projectName(run.projectPath) + ` — ${run.projectPath}`)}
        {field(D.provider, run.model === null ? providerLabel : `${providerLabel} · ${run.model}`)}
        {field(D.created, relativeTime(run.createdAt, now))}
        {field(D.duration, runDurationText(run, now.getTime()))}
        {usage !== null && (usage.inputTokens !== null || usage.outputTokens !== null)
          && field(D.tokens, D.tokensValue(usage.inputTokens === null ? '?' : formatTokens(usage.inputTokens), usage.outputTokens === null ? '?' : formatTokens(usage.outputTokens)))}
        {usage !== null && usage.costUsd !== null && field(D.cost, D.costValue(usage.costUsd))}
        <div className="flex min-w-0 flex-col gap-0.5">
          <dt className="text-xs text-muted-foreground">{D.tools(run.toolRefs.length)}</dt>
          {run.toolRefs.length === 0 ? <dd className="text-muted-foreground">{D.noTools}</dd> : (
            <dd>
              <ul className="flex flex-col gap-0.5">
                {run.toolRefs.map((ref, index) => (
                  <li key={`${ref.at}:${index}`} className="flex min-w-0 items-center gap-2 text-xs" data-tool={ref.tool}>
                    <span className="min-w-0 flex-1 truncate font-mono" title={ref.tool}>{ref.tool}</span>
                    {!ref.ok && <span className="shrink-0 text-destructive">{D.toolFailed}</span>}
                  </li>
                ))}
              </ul>
            </dd>
          )}
        </div>
      </dl>
      <div className="flex min-w-0 shrink-0 flex-col gap-2">
        {cancelError && <p role="alert" className="text-xs text-destructive">{D.cancelFailed}</p>}
        <div className="flex flex-wrap items-center gap-2">
          {runCancellable(run.state) && (
            <Button type="button" size="sm" variant="outline" disabled={cancelling} onClick={() => void cancel()}>{cancelling ? D.cancelling : D.cancel}</Button>
          )}
          <Button type="button" size="sm" variant="outline" onClick={onClose}>{D.back}</Button>
        </div>
      </div>
    </div>
  );
}
