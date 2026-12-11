/** Чего ждёт сессия записи `running` по живому состоянию окна — тем же, что рисует сайдбар (`sessionAttention`, карточки согласия). */
import { sessionNeed } from '@parley/core/attention';
import type { WindowWorkEntry, WindowWorkMap } from '@parley/core';
import type { ConsentCard, DispatchView } from '@parley/protocol';
import { roomAwaitsDecision, sessionAttention } from '../attention/derive.js';
import { activityFor } from '../store/activity.js';
import type { ActivityByRef } from './target-info.js';
import { trustCardFor } from '../store/consents.js';
import { dispatchSession, type RunWait } from './dispatch-text.js';

export function runWait(row: DispatchView | null, entries: readonly WindowWorkEntry[], activity: ActivityByRef, consents: readonly ConsentCard[]): RunWait {
  if (row === null || row.state !== 'running' || row.runRef === null) return null;
  const [workId, sessionId] = row.runRef.split('/');
  const entry = entries.find(item => item.projectPath === row.workProjectPath && item.map.work.id === workId);
  // Запуск рецепта: сначала решение комнаты (план / решение), затем любой её участник, ждущий человека (хост останавливает аренду и по ним).
  if (sessionId !== undefined && sessionId.startsWith('r-')) {
    const room = entry?.map.rooms.find(item => item.id === sessionId);
    if (entry === undefined || room === undefined || workId === undefined) return null;
    // Слот решения несёт план ведущего — «план комнаты»; решение Free без плана и сдача — просто «решение комнаты».
    if (roomAwaitsDecision(room)) return room.proposal?.plan !== undefined ? 'plan' : 'decision';
    for (const member of room.members) {
      const wait = sessionWait(entry, workId, member, activity, consents);
      if (wait !== null) return wait;
    }
    return null;
  }
  if (entry === undefined || workId === undefined || sessionId === undefined) return null;
  return sessionWait(entry, workId, sessionId, activity, consents);
}

function sessionWait(entry: WindowWorkEntry, workId: string, sessionId: string, activity: ActivityByRef, consents: readonly ConsentCard[]): RunWait {
  const session = entry.map.sessions.find(item => item.id === sessionId);
  if (session === undefined) return null;
  const live = activityFor(activity, { projectPath: entry.projectPath, workId, sessionId: session.id })?.activity ?? null;
  if (sessionAttention(session, live) === 'needs-you') return 'asks';
  const held = trustCardFor(consents, entry.projectPath, session.lifecycle, session.provider) !== undefined
    || consents.some(card => card.kind === 'project-mcp' && card.requestedBy.sessionId === session.id && card.requestedBy.workId === workId);
  return held ? 'consent' : null;
}

export function agentRun(row: DispatchView | null, map: WindowWorkMap | null, activity: ActivityByRef) {
  if (row?.agent == null || (row.state !== 'running' && row.state !== 'needs-you') || map === null) return null;
  const session = dispatchSession(row, map);
  if (session === undefined) return null;
  const ref = { projectPath: row.workProjectPath, workId: map.work.id, sessionId: session.id };
  const live = activityFor(activity, ref)?.activity ?? null;
  const need = sessionNeed(session, live);
  return {
    ref,
    needDetail: need?.detail ?? null,
    // Metrics-only updates do not invalidate progress. An observed session event (or a new
    // process) does, even while the displayed activity remains «working».
    stamp: row.state === 'running' && session.lifecycle === 'active' && need === null && live?.activity === 'working'
      ? JSON.stringify([session.startedAtProcess, live.lastEventAt, live.turnBoundaryAt])
      : null,
  };
}
