import { isMember, isRoomArchived, liveLead } from './rooms.js';
import type { WorkMap } from './types.js';

/** Связи в порядке таблицы спеки: он задаёт и порядок `ties`, и порядок круга. */
const TIE_ORDER = ['creator', 'created', 'swarm', 'lead', 'member', 'owner', 'owned-lead'] as const;

export type CircleTie = (typeof TIE_ORDER)[number];
export interface CircleMember { id: string; ties: CircleTie[] }

/** Номер id `s-NN`: строковое сравнение поставило бы `s-99` выше `s-100`. */
const idNumber = (id: string): number => Number(id.slice(id.lastIndexOf('-') + 1));

/** Круг сессии (спека 2026-12-11, Р1): только карта, статус не фильтруется. */
export function sessionCircle(map: WorkMap, sessionId: string): CircleMember[] {
  const known = new Set(map.sessions.map((session) => session.id));
  if (!known.has(sessionId)) return [];

  const found = new Map<string, Set<CircleTie>>();
  // `human`, служебные отправители и удалённые сессии отсеиваются тем, что их нет в `sessions`.
  const tie = (id: string | null | undefined, kind: CircleTie): void => {
    if (id == null || id === sessionId || !known.has(id)) return;
    found.set(id, (found.get(id) ?? new Set()).add(kind));
  };

  for (const session of map.sessions) {
    if (session.id === sessionId) tie(session.createdBy, 'creator');
    if (session.createdBy === sessionId) tie(session.id, 'created');
  }

  for (const swarm of map.swarms ?? []) {
    if (swarm.endedAt !== null || !swarm.members.some((member) => member.sessionId === sessionId)) continue;
    if (swarm.queen !== sessionId) {
      tie(swarm.queen, 'swarm');
      continue;
    }
    for (const member of swarm.members) tie(member.sessionId, 'swarm');
    if (swarm.creator.kind === 'session') tie(swarm.creator.sessionId, 'swarm');
  }

  for (const room of map.rooms) {
    if (isRoomArchived(room)) continue;
    const member = isMember(room, sessionId);
    const owns = room.ownerId === sessionId;
    if (!member && !owns) continue;
    const lead = liveLead(map, room);
    if (member) {
      tie(lead, 'lead');
      for (const id of room.members) if (id !== lead) tie(id, 'member');
      if (lead === sessionId) tie(room.ownerId, 'owner');
    }
    if (owns) tie(lead, 'owned-lead');
  }

  return [...found]
    .map(([id, kinds]) => ({ id, ties: TIE_ORDER.filter((kind) => kinds.has(kind)) }))
    .sort((a, b) => TIE_ORDER.indexOf(a.ties[0]!) - TIE_ORDER.indexOf(b.ties[0]!) || idNumber(b.id) - idNumber(a.id));
}
