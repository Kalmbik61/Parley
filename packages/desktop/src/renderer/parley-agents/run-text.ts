/** Слова о запуске агента: состояние, причина по коду и значок состояния. Тексты — из каталога строк. */
import type { DispatchReason } from '@parley/core';
import type { AgentActivityItem, AgentRunState, AgentRunView } from '@parley/protocol';
import type { DotState } from '@parley/core/session-state';
import { decodeIpcError } from '../../shared/ipc-error.js';
import { S } from '../../shared/strings.js';
import { isoMs } from '../lib/iso-time.js';
import { formatDuration } from '../lib/metrics-line.js';

/** Причина словами; код, которого нет в каталоге, показывается как есть. */
export function runReasonText(reason: string): string {
  return S.parleyAgents.runs.reasons[reason] ?? reason;
}

export function activityReasonText(item: AgentActivityItem): string | undefined {
  if (!item.reason) return undefined;
  return item.kind === 'run' ? runReasonText(item.reason) : S.board.dispatch.reason[item.reason as DispatchReason] ?? item.reason;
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

/**
 * Длительность запуска для подробностей: до минуты — секунды (запуск обычно идёт 10–120 с), с минуты — как у общего
 * `formatDuration` (его не меняем: он нужен другим экранам). Идущий запуск считается от старта до `nowMs`;
 * тире — только если запуск не начинался (в очереди, отменён в очереди, пропущен).
 */
export function runDurationText(run: Pick<AgentRunView, 'startedAt' | 'endedAt'>, nowMs: number): string {
  const D = S.parleyAgents.runs.details;
  const started = run.startedAt === null ? null : isoMs(run.startedAt);
  if (started === null) return D.notStarted;
  const ended = run.endedAt === null ? null : isoMs(run.endedAt);
  const ms = Math.max(0, (ended ?? nowMs) - started);
  return ms < 60_000 ? D.seconds(Math.floor(ms / 1000)) : formatDuration(ms);
}

/**
 * Отказ хоста словами хоста: его сообщение английское и написано для человека. Чужая ошибка (код `failed`: нет метки хоста)
 * несёт технический текст Electron — для неё `fallback` из каталога.
 */
export function hostSentence(err: unknown, fallback: string): string {
  const info = decodeIpcError(err);
  const message = info.code === 'failed' ? '' : info.message.trim();
  return message === '' ? fallback : message;
}
