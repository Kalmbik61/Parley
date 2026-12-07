/**
 * Список запусков агентов: строка — значок состояния (у идущего вращающееся кольцо), агент, слово состояния, время и
 * одна строка проекта, задачи и итога; длинное режется, полный текст — в `title` и в подробностях. Список берётся из
 * стора, который обновляет `AgentsSync` по `agents.changed`; здесь только вид. Время — относительное, раз в минуту.
 */
import type { AgentRunView } from '@parley/protocol';
import { S } from '../../shared/strings.js';
import { AgentStateDot } from '../components/AgentStateDot.js';
import { useNow } from '../lib/use-now.js';
import { projectName } from '../lib/project-name.js';
import { relativeTime } from '../lib/relative-time.js';
import { BLOCK, BLOCK_BODY, BLOCK_HEADING } from './block-style.js';
import { runDot, runStateText } from './run-text.js';

export interface RunsListProps {
  runs: readonly AgentRunView[];
  /** Имя агента по имени файла; нет — показывается само имя файла. */
  agentName: (stem: string) => string;
  onOpen: (runId: string) => void;
  /** Последнее чтение запусков не удалось. */
  readFailed?: boolean;
}

export function RunsList({ runs, agentName, onOpen, readFailed = false }: RunsListProps): JSX.Element {
  const R = S.parleyAgents.runs;
  const now = useNow(60_000);
  return (
    <section aria-label={R.title} className={BLOCK}>
      <h3 className={BLOCK_HEADING}>{R.title}</h3>
      <div className={BLOCK_BODY}>
      {readFailed && <p role="alert" className="text-xs text-destructive">{R.readFailed}</p>}
      {runs.length === 0 ? <p className="text-sm text-muted-foreground">{R.empty}</p> : (
        <ul className="flex flex-col gap-1">
          {runs.map((run) => {
            const name = agentName(run.agent);
            const state = runStateText(run);
            const second = `${projectName(run.projectPath)} · ${run.task}`;
            return (
              <li key={run.id} className="min-w-0" data-run={run.id} data-run-state={run.state}>
                <button type="button" aria-label={`${R.open}: ${name}, ${state}`}
                  className="flex w-full min-w-0 flex-col gap-0.5 rounded-lg bg-card px-2.5 py-1.5 text-left text-sm hover:bg-accent"
                  onClick={() => onOpen(run.id)}>
                  <span className="flex min-w-0 items-center gap-2">
                    <AgentStateDot state={runDot(run.state)} lifecycle="closed" />
                    <span className="min-w-0 flex-1 truncate font-medium" title={name}>{name}</span>
                    <span className="max-w-[55%] shrink truncate text-xs text-muted-foreground" title={state} data-run-state-text>{state}</span>
                    <span className="shrink-0 text-xs text-muted-foreground">{relativeTime(run.createdAt, now)}</span>
                  </span>
                  <span className="block truncate text-xs text-muted-foreground" title={`${run.projectPath} · ${run.task}`}>{second}</span>
                  {run.summary !== '' && <span className="block truncate text-xs" title={run.summary} data-run-summary>{run.summary.replace(/\s+/g, ' ')}</span>}
                </button>
              </li>
            );
          })}
        </ul>
      )}
      </div>
    </section>
  );
}
