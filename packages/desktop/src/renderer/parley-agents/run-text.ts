/** Слова о запуске агента: состояние, причина по коду и значок состояния. Тексты — из каталога строк. */
import type { AgentRunState, AgentRunView } from '@parley/protocol';
import type { DotState } from '@parley/core/session-state';
import { S } from '../../shared/strings.js';

/** Причина словами; код, которого нет в каталоге, показывается как есть. */
export function runReasonText(reason: string): string {
  return S.parleyAgents.runs.reasons[reason] ?? reason;
}

/** «done», «failed · no result», «skipped · previous run still going». Неизвестное состояние — как есть. */
export function runStateText(run: Pick<AgentRunView, 'state' | 'reason'>): string {
  const word = S.parleyAgents.runs.states[run.state] ?? run.state;
  return run.reason === null || run.reason === '' ? word : `${word} · ${runReasonText(run.reason)}`;
}

/** Значок состояния: идущий — вращающееся кольцо, ждущий — пустое кольцо, итог — точка или значок. */
export function runDot(state: AgentRunState): DotState {
  switch (state) {
    case 'queued': return 'pending';
    case 'running': return 'working';
    case 'done': return 'done';
    case 'needs_human': return 'blocked';
    case 'failed': return 'failed';
    case 'nothing': return 'idle';
    // Прервано или пропущено: запуска как такового не было — тире, как у закрытой сессии (`lifecycle="closed"` в списке).
    case 'interrupted':
    case 'skipped': return 'exited';
  }
}

/** Запуск ещё можно отменить. */
export const runCancellable = (state: AgentRunState): boolean => state === 'queued' || state === 'running';
