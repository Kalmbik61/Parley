import type { RecipeSnapshot } from '../recipes/types.js';
import type { LetterTx } from './letter-store.js';
import { addRoom, addSystemMessage, leaveOtherRooms } from './rooms.js';
import { sessionMention } from './thread.js';
import type { Room, RoomMode, WorkMap } from './types.js';

export interface RecipeRoomInit {
  title: string;
  creator: string;
  ownerId: string | null;
  members: string[];
  lead: string;
  mode?: RoomMode;
  recipe?: RecipeSnapshot | null;
  start?: { by: string; key: string };
}

/**
 * Комната с рецептом одним шагом: `addRoom` со снимком и режимом, отметка `recipeLeadNotified` для ещё не
 * запущенного ведущего (слой построится из карты при запуске, письмо не нужно) и выход каждого участника из прочих
 * комнат. Проверки участников остаются у вызывающего.
 */
export function addRecipeRoom(map: WorkMap, letters: LetterTx, init: RecipeRoomInit, at?: string): Room {
  const room = addRoom(
    map,
    {
      title: init.title,
      creator: init.creator,
      ownerId: init.ownerId,
      members: init.members,
      lead: init.lead,
      ...(init.mode === undefined ? {} : { mode: init.mode }),
      ...(init.recipe === undefined ? {} : { recipe: init.recipe }),
    },
    at,
  );
  if (init.start !== undefined) room.start = { by: init.start.by, key: init.start.key };
  // Ведущий, ещё не запущенный (`pending`), получит плейбук слоем; запущенному он придёт письмом (`reconcileRecipeLeads`).
  if (room.recipe != null && map.sessions.find((session) => session.id === init.lead)?.lifecycle === 'pending') {
    room.recipeLeadNotified = init.lead;
  }
  for (const id of init.members) leaveOtherRooms(map, letters, id, room.id, room.createdAt);
  return room;
}
