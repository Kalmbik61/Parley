/** Чего ждёт сессия записи `running` по живому состоянию окна — тем же, что рисует сайдбар (`sessionAttention`, карточки согласия). */
import type { WindowWorkEntry } from '@parley/core';
import type { ConsentCard, DispatchView } from '@parley/protocol';
import { roomAwaitsDecision, sessionAttention } from '../attention/derive.js';
import { activityFor } from '../store/activity.js';
import type { ActivityByRef } from './target-info.js';
import { trustCardFor } from '../store/consents.js';
import type { RunWait } from './dispatch-text.js';

export function runWait(row: DispatchView | null, entries: readonly WindowWorkEntry[], activity: ActivityByRef, consents: readonly ConsentCard[]): RunWait {
  if (row === null || row.state !== 'running' || row.runRef === null) return null;
  const [workId, sessionId] = row.runRef.split('/');
  const entry = entries.find(item => item.projectPath === row.workProjectPath && item.map.work.id === workId);
  // Запуск рецепта: ждёт ли комната решения человека — аренда не тикает, карточка говорит об этом.
  if (sessionId !== undefined && sessionId.startsWith('r-')) {
    const room = entry?.map.rooms.find(item => item.id === sessionId);
    if (room === undefined || !roomAwaitsDecision(room)) return null;
    // Слот решения несёт план ведущего — «план комнаты»; решение Free без плана и сдача — просто «решение комнаты».
    return room.proposal?.plan !== undefined ? 'plan' : 'decision';
  }
  const session = entry?.map.sessions.find(item => item.id === sessionId);
  if (entry === undefined || session === undefined || workId === undefined) return null;
  const live = activityFor(activity, { projectPath: entry.projectPath, workId, sessionId: session.id })?.activity ?? null;
  if (sessionAttention(session, live) === 'needs-you') return 'asks';
  const held = trustCardFor(consents, entry.projectPath, session.lifecycle, session.provider) !== undefined
    || consents.some(card => card.kind === 'project-mcp' && card.requestedBy.sessionId === session.id && card.requestedBy.workId === workId);
  return held ? 'consent' : null;
}
