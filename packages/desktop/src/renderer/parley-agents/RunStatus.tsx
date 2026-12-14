import type { DotState } from '@parley/core/session-state';
import type { AgentActivityState, AgentRunState } from '@parley/protocol';
import { AgentStateDot } from '../components/AgentStateDot.js';
import { runDot } from './run-text.js';

const tones: Partial<Record<DotState, string>> = {
  working: 'bg-ai-action-accent/15 text-foreground',
  blocked: 'bg-status-warning-background text-status-warning-text',
  done: 'bg-status-success-background text-status-success-text',
  failed: 'bg-destructive/15 text-destructive',
};

export function RunStatus({ state, label }: { state: AgentActivityState | AgentRunState; label: string }): JSX.Element {
  const dot = state === 'waits' ? 'blocked' : state === 'cancelled' ? 'exited' : runDot(state);
  return (
    <span className={`inline-flex min-w-0 items-center gap-1 rounded-full px-1.5 py-0.5 text-xs font-medium ${tones[dot] ?? 'bg-muted text-muted-foreground'}`}>
      <span className="inline-flex" aria-hidden="true"><AgentStateDot state={dot} lifecycle="closed" /></span>
      <span className="min-w-0 [overflow-wrap:anywhere]">{label}</span>
    </span>
  );
}
