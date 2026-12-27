// Наблюдение за запуском доски (план доски, задача 1.7): что видно о карточке и сессии запуска на этом тике.
import { createHash } from 'node:crypto';
import { isRoomArchived, liveLead } from '@parley/core';
import type { BoardItem, DispatchRow, RunObservation, WorkMap } from '@parley/core';
import type { SessionLive } from '../activity/activity-service.js';

const SUMMARY_LINE_MAX = 200;

/** Отказ вендора у сессии запуска. Вернулась ли она к работе, видно только по новому ходу: ошибка пропадает и с перезапуском хоста. */
function vendorOf(row: DispatchRow, live: SessionLive | undefined): Pick<NonNullable<RunObservation['session']>, 'failure' | 'recovered'> {
  const activity = live?.activity;
  const failure = activity?.failure;
  return {
    failure: failure === undefined ? null : { since: failure.since, text: failure.text || (failure.error ?? '') },
    recovered: activity?.activity === 'working' || Date.parse(activity?.turnEndedAt ?? '') > Date.parse(row.updatedAt),
  };
}

/** Хэш `summary` строки сессии: смена его с прошлого тика — признак жизни (отчёт приходит в карту, а не событием). */
export function summaryHash(summary: string | null): string | null {
  return summary === null ? null : createHash('sha256').update(summary).digest('hex').slice(0, 16);
}

/** Id сессии запуска из `runRef` (`w-0054/s-900`); комната (`r-…`) — этап 2. */
export function runSessionId(row: Pick<DispatchRow, 'runRef' | 'workId'>): string | null {
  if (row.runRef === null || !row.runRef.startsWith(`${row.workId}/s-`)) return null;
  return row.runRef.slice(row.workId.length + 1);
}

/** Id комнаты запуска из `runRef` (`w-0054/r-01`); сессия (`s-…`) — `runSessionId`. */
export function runRoomId(row: Pick<DispatchRow, 'runRef' | 'workId'>): string | null {
  if (row.runRef === null || !row.runRef.startsWith(`${row.workId}/r-`)) return null;
  return row.runRef.slice(row.workId.length + 1);
}

/**
 * Комната запуска: `session` — живой ведущий (нет живого — `null`, а не `closed`: смерть комнаты — это архив),
 * признаки жизни и ожидание человека — от любого участника (`memberActivities`, `anyMemberHeld`), план `proposed` — тоже ожидание человека.
 */
function observeRoom(
  row: DispatchRow,
  roomId: string,
  input: { map: WorkMap; activity: SessionLive | undefined; held?: boolean; memberActivities?: Array<SessionLive | undefined>; anyMemberHeld?: boolean },
): { room: NonNullable<RunObservation['room']>; session: RunObservation['session']; reportChanged: boolean } | null {
  const room = input.map.rooms.find((candidate) => candidate.id === roomId);
  if (room === undefined) return null;
  const leadId = liveLead(input.map, room);
  const planStored = room.proposal?.plan ?? [...(input.map.plans ?? [])].reverse().find((plan) => plan.roomId === roomId);
  const plan: NonNullable<RunObservation['room']>['plan'] = planStored?.status ?? 'none';
  let session: RunObservation['session'] = null;
  let reportChanged = false;
  const waits = input.held === true || input.anyMemberHeld === true || plan === 'proposed' || room.proposal != null
    || [input.activity, ...(input.memberActivities ?? [])].some((live) => live?.activity.activity === 'blocked');
  if (leadId !== null) {
    const found = input.map.sessions.find((candidate) => candidate.id === leadId)!;
    const summary = found.summary ?? null;
    session = {
      lifecycle: found.lifecycle,
      result: found.result,
      resultAt: found.resultAt,
      summaryFirstLine: (summary ?? '').split('\n').find((line) => line.trim() !== '')?.trim().slice(0, SUMMARY_LINE_MAX) ?? '',
      wakeBlockedSince: found.wakeBlocked?.since ?? null,
      waitsForHuman: waits || (found.lifecycle === 'pending' && (found.queued ?? null) !== null),
      ...vendorOf(row, input.activity),
    };
    reportChanged = (found.result ?? null) !== row.seenResult || summaryHash(summary) !== row.seenSummaryHash;
  }
  return { room: { archived: isRoomArchived(room), liveLead: leadId !== null, plan }, session, reportChanged };
}

export function observeRun(
  row: DispatchRow,
  input: {
    cards: BoardItem[]; map: WorkMap | null; activity: SessionLive | undefined; held?: boolean; lastSignAt: number | null;
    /** Только для комнаты: активность и согласия остальных участников (ведущего — `activity`, `held`). */
    memberActivities?: Array<SessionLive | undefined>; anyMemberHeld?: boolean;
  },
): RunObservation {
  const card = input.cards.find((item) => item.id === row.cardId);
  const roomId = runRoomId(row);
  if (roomId !== null) {
    // Комнаты в карте нет — как удалённая сессия: удалить комнату нельзя, но и вечно ждать нечего (в архив).
    const seen = input.map === null ? null : observeRoom(row, roomId, { ...input, map: input.map });
    const missing = input.map !== null && seen === null;
    return {
      card: card === undefined ? 'missing' : card.state,
      takenByRun: card !== undefined && row.runRef !== null && card.taken === row.runRef,
      session: seen?.session ?? null,
      room: missing ? { archived: true, liveLead: false, plan: 'none' } : seen?.room ?? null,
      lastSignAt: input.lastSignAt,
      reportChanged: seen?.reportChanged ?? false,
    };
  }
  const sessionId = runSessionId(row);
  let session: RunObservation['session'] = null;
  let reportChanged = false;
  if (input.map !== null && sessionId !== null) {
    const found = input.map.sessions.find((candidate) => candidate.id === sessionId);
    if (found === undefined) {
      // Решение 4 ведущего: сессию удалили из работы — это смерть, а не «сессии нет» (иначе карточка ждала бы 2 часа).
      session = { lifecycle: 'closed', result: null, resultAt: null, summaryFirstLine: '', wakeBlockedSince: null, waitsForHuman: false };
    } else {
      const summary = found.summary ?? null;
      const firstLine = (summary ?? '').split('\n').find((line) => line.trim() !== '')?.trim().slice(0, SUMMARY_LINE_MAX) ?? '';
      session = {
        lifecycle: found.lifecycle,
        result: found.result,
        resultAt: found.resultAt,
        summaryFirstLine: firstLine,
        wakeBlockedSince: found.wakeBlocked?.since ?? null,
        // Аренда не тикает, пока сессия ждёт человека (`blocked`), его согласия на подъём (`held`) или слота машины
        // (`pending` с записью очереди). Голая `pending` — подъём умер между `launch` и процессом: аренда тикает (R1).
        waitsForHuman: input.activity?.activity.activity === 'blocked' || input.held === true
          || (found.lifecycle === 'pending' && (found.queued ?? null) !== null),
        ...vendorOf(row, input.activity),
      };
      reportChanged = (found.result ?? null) !== row.seenResult || summaryHash(summary) !== row.seenSummaryHash;
    }
  }
  return {
    card: card === undefined ? 'missing' : card.state,
    takenByRun: card !== undefined && row.runRef !== null && card.taken === row.runRef,
    session,
    room: null,
    lastSignAt: input.lastSignAt,
    reportChanged,
  };
}
