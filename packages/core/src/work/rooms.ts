import type { RecipeSnapshot } from '../recipes/types.js';
import { cleanInline } from '../text-clean.js';
import type { LetterTx } from './letter-store.js';
import { maxNumber } from './map.js';
import { activeRoomPlan, cancelActiveRoomPlan } from './plans.js';
import { settleEffectText } from './stored-texts.js';
import { sessionMention, sessionTag } from './thread.js';
import { traceDeletedRoom } from './trial-trace.js';
import { ENGINE, HUMAN, PARLEY, SYSTEM, type RoomMode, type Message, type Room, type WorkMap } from './types.js';

/**
 * Нарушено правило комнаты: не участник, не ведущий, комната закрыта, ведущий вне круга.
 * Отдельный класс, как `WorkNotFoundError`: хост отвечает на него `bad_request` — ошибся
 * запрос, а не хост, — а не общим `internal`.
 */
export class RoomRuleError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'RoomRuleError';
  }
}

/**
 * Следующий id комнаты внутри работы: `r-01`, `r-02`, … Счётчик — `work.roomSeq`,
 * а не длина списка: комнаты этот кусок не удаляет, но номер не должен уехать
 * назад, если карту когда-нибудь начнут чистить (тот же приём, что у сессий в
 * `nextSessionId`).
 */
export function nextRoomId(map: WorkMap): string {
  const next =
    Math.max(
      map.work.roomSeq ?? 0,
      maxNumber(
        map.rooms.map((room) => room.id),
        'r-',
      ),
    ) + 1;
  map.work.roomSeq = next;
  return `r-${String(next).padStart(2, '0')}`;
}

export interface NewRoom {
  mode?: RoomMode;
  title: string;
  /** Id сессии-создателя или `human`: неизменяемое происхождение комнаты. */
  creator: string;
  ownerId?: string | null;
  members: string[];
  /**
   * Ведущий: участник из members; человек им быть не может. Без него
   * `lead: null` — ведущим считается первый из `members` (`roomLead`).
   */
  lead?: string | null;
  /** Рецепт комнаты: копируется снимком, дальнейшие правки файла рецепта комнату не меняют. */
  recipe?: RecipeSnapshot | null;
}

/** Предел названия комнаты в знаках (кодовых точках); совпадает с пределом `rooms.rename` в протоколе. */
export const ROOM_TITLE_MAX = 120;

/** Заводит комнату в карте. Название чистится на входе (`cleanInline`): одна строка без управляющих знаков. */
export function addRoom(map: WorkMap, init: NewRoom, at = new Date().toISOString()): Room {
  const lead = init.lead ?? null;
  const title = cleanInline(init.title, ROOM_TITLE_MAX);
  if (init.mode !== undefined && !['discussion', 'free', 'checklist', 'verified', 'autonomous'].includes(init.mode)) throw new RoomRuleError('invalid room mode');
  // Проверки до `nextRoomId`: отказ не должен тратить номер комнаты.
  if (title === '') throw new RoomRuleError('room title is empty');
  if (lead !== null && (lead === HUMAN || !init.members.includes(lead))) {
    throw new RoomRuleError(`lead ${lead} is not a participant of room "${title}"`);
  }
  const ownerId = init.ownerId ?? null;
  if (ownerId !== null && !map.sessions.some((session) => session.id === ownerId)) {
    throw new RoomRuleError(`owner ${ownerId} is not in the map`);
  }
  const room: Room = {
    id: nextRoomId(map),
    title,
    creator: init.creator,
    ownerId,
    members: [...init.members],
    createdAt: at,
    lead,
    proposal: null,
    mode: init.mode ?? 'free',
    recipe: init.recipe == null ? null : { id: init.recipe.id, name: init.recipe.name, playbook: init.recipe.playbook },
    archivedAt: null,
    // Журнал участия (спека расхода токенов, 4.2): начальные рабочие участники входят в момент создания.
    memberLog: [...new Set(init.members)]
      .filter((id) => id !== HUMAN)
      .map((session) => ({ session, from: at, to: null })),
  };
  map.rooms.push(room);
  return room;
}

/**
 * Ведущий комнаты по записи: явный `lead`, а у комнат без него — первый из `members`. Так читаются
 * карты до 2026-09-29, и так же считается ведущий, когда назначенный ушёл из комнаты
 * (`leaveOtherRooms` сбрасывает `lead` в `null`). Ни одного участника — ведущего нет. Это только
 * запись: кто может действовать, когда назначенный закрыт, решает `liveLead`.
 */
export function roomLead(room: Room): string | null {
  return room.lead ?? room.members[0] ?? null;
}

/** Жива ли сессия: есть в карте и не закрыта. Закрытая и удалённая из карты — нет; человек не сессия. */
function isAlive(map: WorkMap, id: string): boolean {
  return map.sessions.some((session) => session.id === id && session.lifecycle !== 'closed');
}

/**
 * Закрыта ли комната: в ней не осталось живых участников — каждая сессия из
 * `members` закрыта или уже удалена из карты (человек не сессия и комнату не держит).
 * Отдельного признака «закрыта» у комнаты в карте нет: она закрывается вместе со своими
 * сессиями, и решение в такую комнату приносить некому.
 */
export function isRoomClosed(map: WorkMap, room: Room): boolean {
  return !room.members.some((id) => isAlive(map, id));
}

/**
 * В архиве ли комната: человек убрал её с глаз (`archiveRoom`). Проверка по строке, а не по `=== null`: комната из
 * литерала без поля (старая фикстура, карта в памяти не через `parseMap`) считается открытой, а не архивной.
 */
export function isRoomArchived(room: Room): boolean {
  return typeof room.archivedAt === 'string';
}

/** Живой рабочий ведущий: назначенный участник либо первый живой из members. */
export function liveLead(map: WorkMap, room: Room): string | null {
  const declared = roomLead(room);
  if (declared !== null && isMember(room, declared) && isAlive(map, declared)) return declared;
  return room.members.find((id) => isAlive(map, id)) ?? null;
}

/**
 * Убирает рабочее членство в других комнатах; владение и происхождение сохраняются. Выход из комнаты — `letters.left`
 * (спека хранилища 6.2): рассылки комнаты сессии больше не непрочитанные.
 */
export function leaveOtherRooms(
  map: WorkMap,
  letters: LetterTx,
  sessionId: string,
  exceptRoomId: string,
  at = new Date().toISOString(),
): void {
  for (const room of map.rooms) {
    if (room.id === exceptRoomId) continue;
    if (room.members.includes(sessionId)) letters.left(room.id, sessionId);
    room.members = room.members.filter((id) => id !== sessionId);
    if (room.lead === sessionId) room.lead = null;
    // Уход — в журнал той комнаты, у которой он есть (спека расхода токенов, 4.2).
    for (const entry of room.memberLog ?? []) if (entry.session === sessionId && entry.to === null) entry.to = at;
  }
}

/**
 * Строка ленты от самого харнесса: «@s04 joined the room», «You accepted the decision».
 * Это существующий механизм системных писем (`from: SYSTEM`, его пишут и `wake-service`, и
 * `sessions-service`), но адресат у строки — человек. Пустой `to` в комнате означал бы
 * рассылку всем участникам: строка легла бы каждому агенту непрочитанной письмом и подняла
 * бы спящих. А человек про действие, которое сам сделал, «непрочитанного» иметь не должен —
 * его отметка стоит с самой записи.
 */
export function addSystemMessage(
  map: WorkMap,
  letters: LetterTx,
  roomId: string,
  text: string,
  at = new Date().toISOString(),
): Message {
  return letters.add({ from: SYSTEM, to: [HUMAN], roomId, kind: 'note', text, at, readBy: { [HUMAN]: at } });
}

/** Строка ленты о входе сессии в комнату; по ней же восстанавливается участие в старых комнатах (спека расхода токенов, 4.3). */
export function joinedLine(sessionId: string): string {
  return `${sessionMention(sessionId)} joined the room`;
}

/** Строка ленты о выходе сессии из комнаты. */
export function leftLine(sessionId: string): string {
  return `${sessionMention(sessionId)} left the room`;
}

/**
 * Порог входа (`Room.joinedSeq`): номер новейшего письма комнаты при входе участника. Рассылки с номером не больше него
 * участнику не адресованы (`recipientsOf`), поэтому новичок не получает всей прежней ленты. В комнате без писем порога нет.
 */
export function recordJoin(room: Room, letters: Pick<LetterTx, 'query'>, sessionId: string): void {
  const [newest] = letters.query({ roomId: room.id, limit: 1, newestFirst: true });
  if (newest === undefined) return;
  room.joinedSeq = { ...room.joinedSeq, [sessionId]: maxNumber([newest.id], 'm-') };
}

/**
 * Человек, ведущий или движок вводит сессию в комнату (`rooms.addMember`, `add_to_room`): она уходит из прочих комнат
 * работы (`leaveOtherRooms`), встаёт последней в `members`, а в ленту ложится системная строка «@s04 joined the room».
 * Возвращает эту строку. Новичку история комнаты не приходит: ставится порог входа (`recordJoin`) и уходит одно прямое
 * письмо от `system` — кто ввёл, кто ведёт комнату и сколько в ней прежних писем. Закрытая сессия писем не получает и в
 * комнату не входит.
 *
 * Отказ «уже участник» — только если сессия состоит в этой комнате и больше нигде: окно такой
 * бросок не допускает. В старой карте (решение 4) она может состоять в нескольких комнатах, а
 * сайдбар ставит её в самую раннюю. Бросок на позднюю, где она по записи тоже участница, — как
 * раз лекарство: из прочих комнат она уходит, а в этой остаётся одной записью, не двумя
 * (создатель-сессия в `members` не пишется вовсе: он и так участник).
 */
export function addMember(
  map: WorkMap,
  letters: LetterTx,
  roomId: string,
  sessionId: string,
  at = new Date().toISOString(),
  addedBy: string = HUMAN,
): Message {
  const room = requireOpenRoom(map, roomId);
  const session = map.sessions.find((candidate) => candidate.id === sessionId);
  if (session === undefined) throw new RoomRuleError(`session ${sessionId} is not in the map`);
  if (session.lifecycle === 'closed') throw new RoomRuleError(`session ${sessionId} is closed`);

  const inRoom = isMember(room, sessionId);
  const elsewhere = map.rooms.some((other) => other.id !== roomId && isMember(other, sessionId));
  if (inRoom && !elsewhere) {
    throw new RoomRuleError(`session ${sessionId} is already a participant of room ${roomId}`);
  }

  leaveOtherRooms(map, letters, sessionId, roomId, at);
  if (!inRoom) {
    const earlier = letters.count({ roomId });
    room.members.push(sessionId);
    recordJoin(room, letters, sessionId);
    const who = addedBy === HUMAN ? 'The human' : addedBy === ENGINE ? 'Parley' : sessionMention(addedBy);
    const lead = liveLead(map, room);
    const text =
      `${who} added you to room ${room.id} "${room.title}"` +
      `${lead === sessionId ? '; you are its lead' : lead !== null ? `; its lead is ${sessionMention(lead)}` : ''}. ` +
      (earlier > 0
        ? `Earlier messages of the room (${earlier}) are not in your inbox: read_room with room "${room.id}" shows the newest, page.next the older ones. `
        : '') +
      'Messages sent from now on reach you as usual.';
    letters.add({ from: SYSTEM, to: [sessionId], roomId: null, kind: 'note', text, at });
  }
  // Журнал ведут только комнаты, у которых он есть: старая восстанавливается по ленте (спека расхода токенов, 4.3).
  if (room.memberLog !== undefined && !room.memberLog.some((entry) => entry.session === sessionId && entry.to === null)) {
    room.memberLog.push({ session: sessionId, from: at, to: null });
  }
  return addSystemMessage(map, letters, roomId, joinedLine(sessionId), at);
}

/**
 * Сессия выходит из комнаты: снимается запись только этой комнаты, вызывается `letters.left` для неё,
 * открытый отрезок журнала участия закрывается, а в ленту ложится системная строка
 * «@s04 left the room». Закрытая сессия может выйти. Чужие комнаты, пункты плана и жизненный цикл
 * сессии не читаются и не меняются.
 *
 * Отказ, карта не меняется: комнаты нет, она в архиве, сессии нет в карте или она не участник.
 * Повторный вызов для уже вышедшей сессии — отказ, а не идемпотентный успех.
 */
export function returnMember(
  map: WorkMap,
  letters: LetterTx,
  roomId: string,
  sessionId: string,
  at = new Date().toISOString(),
): Message {
  const room = requireOpenRoom(map, roomId);
  const session = map.sessions.find((candidate) => candidate.id === sessionId);
  if (session === undefined) throw new RoomRuleError(`session ${sessionId} is not in the map`);
  if (!isMember(room, sessionId)) {
    throw new RoomRuleError(`session ${sessionId} is not a participant of room ${roomId}`);
  }

  letters.left(roomId, sessionId);
  room.members = room.members.filter((id) => id !== sessionId);
  if (room.lead === sessionId) room.lead = null;
  for (const entry of room.memberLog ?? []) {
    if (entry.session === sessionId && entry.to === null) entry.to = at;
  }
  return addSystemMessage(map, letters, roomId, leftLine(sessionId), at);
}

/**
 * Ведущий вводит сессию в свою комнату (MCP `add_to_room`). Правила `addMember` те же — закрытая,
 * чужая (нет в карте этой работы) сессия, уже участник, одна комната на сессию, системная строка
 * «@s04 joined the room», — плюс два своих: комната живая и вводит тот, кто ведёт её сейчас
 * (`liveLead`: назначенный, пока жив, иначе первый живой участник). Порядок проверок как у
 * `setProposal`: у закрытой комнаты ведущего нет вовсе, и отказ «закрыта» точнее, чем «не ведущий».
 * Новичок получает короткое письмо от `system`, как и при `rooms.addMember` из окна (`addedBy` — ведущий).
 */
export function addMemberByLead(
  map: WorkMap,
  letters: LetterTx,
  roomId: string,
  leadId: string,
  sessionId: string,
  at = new Date().toISOString(),
): Message {
  const room = requireOpenRoom(map, roomId);
  if (isRoomClosed(map, room)) {
    throw new RoomRuleError(`room ${roomId} is closed: it has no live participants`);
  }
  if (liveLead(map, room) !== leadId) {
    throw new RoomRuleError(
      `session ${leadId} is not the lead of room ${roomId}: only the lead can bring a session into the room`,
    );
  }
  return addMember(map, letters, roomId, sessionId, at, leadId);
}

/**
 * Системная строка «Room created from @s03 and @s02»: комнату собрали из двух сессий, уже
 * идущих в работе (дизайн комнат, 2.5, диалог 1.6). Писать её может только хост, поэтому окно
 * присылает пару в `rooms.create.origin`. Порядок пары — порядок в строке. Как и прочие системные
 * строки, никого не будит и человеку непрочитанной не значится (`addSystemMessage`).
 */
export function addRoomOriginMessage(
  map: WorkMap,
  letters: LetterTx,
  roomId: string,
  origin: readonly [string, string],
  at = new Date().toISOString(),
): Message {
  const [first, second] = origin;
  const text = `Room created from ${sessionMention(first)} and ${sessionMention(second)}`;
  return addSystemMessage(map, letters, roomId, text, at);
}

/** Комната карты по id; нет такой — отказ запроса. */
function findRoom(map: WorkMap, roomId: string): Room {
  const room = map.rooms.find((candidate) => candidate.id === roomId);
  if (room === undefined) throw new RoomRuleError(`room ${roomId} is not in the map`);
  return room;
}

/**
 * Комната карты для записи в неё: найденная, а для архивной — отказ `RoomRuleError`, который хост отдаёт окну как
 * `bad_request`, а агенту текстом ошибки. Единой точки поиска комнаты в коде нет, поэтому этот хелпер ставят на пути
 * записи (письмо, вход в комнату, решение, план, режим, ведущий); пути чтения — лента, `get_map {room}`, страницы писем —
 * его не зовут. `addSystemMessage` и `letters.add` проверки не делают: строки об архивации и возврате должны проходить.
 */
export function requireOpenRoom(map: WorkMap, roomId: string): Room {
  const room = findRoom(map, roomId);
  if (isRoomArchived(room)) throw new RoomRuleError(`room ${roomId} is archived: only the human can reopen it`);
  return room;
}

/**
 * Обратный вызов ведущего в комнате обсуждения: только живой ведущий открытой
 * `discussion`-комнаты может отправить рассылку с пустым `to`. Любое другое
 * правило — отказ `RoomRuleError`, карта не меняется.
 */
export function requireCallback(map: WorkMap, roomId: string, from: string, to: readonly string[]): void {
  const room = requireOpenRoom(map, roomId);
  if (isRoomClosed(map, room)) {
    throw new RoomRuleError(`room ${roomId} is closed: it has no live participants`);
  }
  if (room.mode !== 'discussion') {
    throw new RoomRuleError(`room ${roomId} is ${room.mode}: callback works only in discussion rooms`);
  }
  if (liveLead(map, room) !== from) {
    throw new RoomRuleError(`session ${from} is not the live lead of room ${roomId}: only the live lead can send a callback`);
  }
  if (to.length > 0) {
    throw new RoomRuleError('callback must be a room broadcast with an empty to');
  }
}

/**
 * Края названия: пробелы и невидимые символы формата (ZWSP, ZWNJ, ZWJ, WJ, BOM) — то же правило, что у названия
 * работы (`renameWork` в `store.ts`) и у схемы `rooms.rename` протокола. Копия, а не импорт: `store.ts` тянет диск,
 * а этот модуль — чистые правила карты.
 */
const TITLE_EDGES = /^[\s\u200B-\u200D\u2060\uFEFF]+|[\s\u200B-\u200D\u2060\uFEFF]+$/g;

/**
 * Человек переименовывает комнату из сайдбара (`rooms.rename`). Края обрезаются; пустое название — отказ, прежнее
 * остаётся. Системной строки в ленте нет: это не событие разговора, а вкладка, шапка комнаты и строка сайдбара
 * читают название из карты и сами покажут новое.
 */
export function renameRoom(map: WorkMap, roomId: string, title: string): void {
  const room = findRoom(map, roomId);
  const cleaned = cleanInline(title, ROOM_TITLE_MAX);
  if (cleaned === '') throw new RoomRuleError('room title is empty');
  room.title = cleaned;
}

/**
 * Человек переименовывает сессию из меню её строки (`sessions.rename`). Края обрезаются по тому же правилу, что у
 * комнаты; пустое имя — отказ, прежнее остаётся. Закрытую сессию переименовать можно: строка в сайдбаре остаётся. Как
 * и у комнаты, системной строки в ленте нет; агенты увидят новое имя в `get_map` и в брифе при следующей сверке.
 */
export function renameSession(map: WorkMap, sessionId: string, label: string): void {
  const session = map.sessions.find((candidate) => candidate.id === sessionId);
  if (session === undefined) throw new RoomRuleError(`session ${sessionId} is not in the map`);
  const trimmed = label.replace(TITLE_EDGES, '');
  if (trimmed === '') throw new RoomRuleError('session label is empty');
  session.label = trimmed;
}

/**
 * Письмо `parley` в комнате по действию человека. Человеку непрочитанным не значится — его отметка стоит с самой
 * записи, как у системной строки (`addSystemMessage`): о том, что сделал сам, «нового» у него быть не должно.
 * Адресату-сессии письмо непрочитано и будит её обычным будильником. Экспорт — для хоста: письма службы «застрял»
 * (спека застрявших 5.2) пишутся тем же способом, что и письма о смене ведущего.
 */
export function parleyNote(map: WorkMap, letters: LetterTx, roomId: string, to: string, text: string, at: string): Message {
  return letters.add({ from: PARLEY, to: [to], roomId, kind: 'note', text, at, readBy: { [HUMAN]: at } });
}

export interface LeadChange {
  /** Системная строка ленты «@s03 is now the lead» — для человека. */
  line: Message;
  /** Письма `parley` в комнате: новому ведущему и, если был живой прежний, ему. */
  letters: Message[];
}

/**
 * Человек назначает ведущего из сайдбара («Make lead», `rooms.setLead`). Ведущим становится участник комнаты
 * (создатель-сессия тоже), не закрытый и не ведущий уже: «уже» — по `liveLead`, то есть тот, у кого в окне `★`.
 * Запись — `room.lead`; человеку — системная строка «@s03 is now the lead»; новому ведущему и прежнему живому —
 * письма от `parley` в комнате: сами агенты о смене не узнали бы, `get_map` без повода они не перечитывают.
 *
 * Ждущее решение прежнего ведущего остаётся в слоте (то же правило, что у `leaveOtherRooms`): человек ответит на
 * него как на любое, а письмо о принятии или возврате пойдёт уже новому ведущему (`resolveProposal`). Плейбук
 * рецепта новому ведущему пишет вызывающий — `reconcileRecipeLeads`, общий для любой смены ведущего.
 */
export function setRoomLead(
  map: WorkMap,
  letters: LetterTx,
  roomId: string,
  sessionId: string,
  at = new Date().toISOString(),
): LeadChange {
  const room = requireOpenRoom(map, roomId);
  if (sessionId === HUMAN || !isMember(room, sessionId)) {
    throw new RoomRuleError(`session ${sessionId} is not a participant of room ${roomId}`);
  }
  const session = map.sessions.find((candidate) => candidate.id === sessionId);
  if (session === undefined) throw new RoomRuleError(`session ${sessionId} is not in the map`);
  if (session.lifecycle === 'closed') throw new RoomRuleError(`session ${sessionId} is closed`);
  const previous = liveLead(map, room);
  if (previous === sessionId) throw new RoomRuleError(`session ${sessionId} already leads room ${roomId}`);

  room.lead = sessionId;
  const line = addSystemMessage(map, letters, roomId, `${sessionMention(sessionId)} is now the lead`, at);
  const where = `room ${room.id} "${room.title}"`;
  const notes = [
    parleyNote(
      map,
      letters,
      roomId,
      sessionId,
      `You now lead ${where}: the human made you the lead. Collect the participants' positions and bring the human a decision with propose_decision (read_guide topic: lead).`,
      at,
    ),
  ];
  if (previous !== null) {
    notes.push(
      parleyNote(
        map,
        letters,
        roomId,
        previous,
        `${sessionMention(sessionId)} now leads ${where}: the human changed the lead. You are a regular participant now (read_guide topic: member).`,
        at,
      ),
    );
  }
  return { line, letters: notes };
}

/**
 * Человек удаляет комнату из сайдбара (`rooms.delete`). Из карты уходит комната и всё, что держится за её id: лента
 * (письма с её `roomId`), решение в слоте (оно в самой комнате), планы комнаты, их записи доставки (`planEffects`),
 * отметки закрытия бэклога этих планов (`planBacklogIntents`: без своего плана они не проходят проверку карты) и
 * счётчик сессий комнаты в журнале ресурсов; попытки журнала остаются в бюджете работы, но уже без комнаты.
 * Остаются журналы принятого — `planExports` и `decisionExports`: это снятые копии фактов, которые хост дописывает в
 * общий `.parley` (решения, снимки планов), а написанное туда комната с собой не уносит.
 *
 * Сессии комнаты остаются обычными сессиями работы. Каждому живому участнику (`active` или `sleeping`: ещё не
 * запущенный о комнате и не знал), который не числится в другой комнате (старая карта), — прямое письмо от `parley`:
 * комнаты больше нет, дальше он работает сам по себе. Будит адресатов обычный будильник. Номера комнаты, писем,
 * решения и планов не переиспользуются: счётчики работы запоминают их до удаления записей, как `removeSession` —
 * номер сессии. Возвращает эти письма.
 */
export function deleteRoom(map: WorkMap, letters: LetterTx, roomId: string, at = new Date().toISOString()): Message[] {
  const room = findRoom(map, roomId);
  const plans = new Set((map.plans ?? []).filter((plan) => plan.roomId === roomId).map((plan) => plan.id));
  const { work } = map;
  // Опыт с пакетом состояния: участие сессий опыта сохраняется той же записью карты, пока комната и её лента на месте.
  traceDeletedRoom(map, letters, room, at);
  work.roomSeq = Math.max(work.roomSeq ?? 0, maxNumber([room.id], 'r-'));
  if (room.proposal !== null) work.proposalSeq = Math.max(work.proposalSeq ?? 0, maxNumber([room.proposal.id], 'p-'));
  if (plans.size > 0) work.planSeq = Math.max(work.planSeq ?? 0, maxNumber([...plans], 'pl-'));

  map.rooms = map.rooms.filter((candidate) => candidate !== room);
  // Письма комнаты уходят, а `work.messageSeq` запоминает их наибольший номер (спека хранилища 6.2).
  letters.deleteRoom(roomId);
  if (map.plans !== undefined) map.plans = map.plans.filter((plan) => plan.roomId !== roomId);
  if (map.planEffects !== undefined) map.planEffects = map.planEffects.filter((effect) => effect.roomId !== roomId);
  if (map.planBacklogIntents !== undefined) {
    map.planBacklogIntents = map.planBacklogIntents.filter((intent) => !plans.has(intent.planId));
  }
  // Рой, заведённый ведущим этой комнаты, остаётся: итог теперь идёт человеку (спека роя, 2.2).
  for (const swarm of map.swarms ?? []) {
    if (swarm.creator.kind === 'room' && swarm.creator.roomId === roomId) swarm.creator = { kind: 'human' };
  }
  if (map.resources !== undefined) {
    delete map.resources.spawnedByRoom[roomId];
    for (const attempt of map.resources.attempts) if (attempt.room === roomId) attempt.room = null;
  }

  const text = `The human deleted room ${room.id} "${room.title}": you now work as a regular session of this workspace.`;
  // Участников архивной комнаты архивация могла усыпить: прощальное письмо спящему подняло бы его будильником, поэтому
  // у архивной комнаты письмо получают только работающие (спека архива комнат, 3.6).
  const archived = isRoomArchived(room);
  const notified = [...new Set(room.members)].filter(
    (id) =>
      map.sessions.some(
        (session) => session.id === id && (session.lifecycle === 'active' || (session.lifecycle === 'sleeping' && !archived)),
      ) &&
      !map.rooms.some((other) => isMember(other, id)),
  );
  return notified.map((id) => letters.add({ from: PARLEY, to: [id], roomId: null, text, kind: 'note', at }));
}

/**
 * Архивация комнаты: человек через `rooms.archive`, агент — через `archiveAgentRoom` (`archive_room`,
 * спека архива комнат, 3.7). Лента остаётся и читается, писать в неё нельзя (`requireOpenRoom`),
 * пока комнату не вернут (`reopenRoom`). Повторный вызов для архивной комнаты ничего не меняет и
 * пустой список отдаёт.
 *
 * Сначала закрывается незавершённое и пишется строка в ленту, и только потом ставится `archivedAt`.
 * Живой план (`active`, `completing`) отменяется как в `cancelRoomPlan` (`cancelActiveRoomPlan`), его
 * неотправленные доставки (`planEffects` в `queued`) снимаются, а слот `proposal` очищается без ответа —
 * как у плана закрытой комнаты в `reconcileRoomPlans`. Затем в ленту ложится строка «Room archived by
 * the human.» или «Room archived by S01.»: фактический `actor` (по умолчанию человек).
 *
 * Возвращает id сессий, которых архивация оставила без открытой комнаты: участники из `members` (без
 * человека и без сессий, которых уже нет в карте), не числящиеся в другой неархивной комнате. Правило то же, что у
 * прощальных писем `deleteRoom`. Остановить их и написать им, кого не остановили, — дело хоста.
 */
export function archiveRoom(map: WorkMap, letters: LetterTx, roomId: string, at = new Date().toISOString(), actor = HUMAN): string[] {
  if (isRoomArchived(findRoom(map, roomId))) return [];

  cancelActiveRoomPlan(map, letters, roomId, at);
  for (const effect of map.planEffects ?? []) {
    if (effect.roomId === roomId && effect.status === 'queued') {
      effect.status = 'cancelled';
      // `effectCancelled` не нужен: у эффекта в `queued` `messageId === null`, письма, чьи кандидаты снимать, ещё нет.
      // Письмо этого эффекта не уходило, и текст ему больше не нужен: остаётся хэш (спека хранилища 6.2).
      settleEffectText(effect);
    }
  }
  // Отмена плана подменяет `map.rooms` копией (`edit` в plans.ts): запись комнаты ищем заново, а не держим прежнюю ссылку.
  const room = findRoom(map, roomId);
  room.proposal = null;
  addSystemMessage(map, letters, roomId, `Room archived by ${actor === HUMAN ? 'the human' : sessionTag(actor)}.`, at);
  room.archivedAt = at;
  // Письма комнаты адресатов больше не имеют (`recipientsOf`): кандидаты в непрочитанное снимаются (спека хранилища 6.2).
  letters.archived(roomId);

  return [...new Set(room.members)].filter(
    (id) =>
      id !== HUMAN &&
      map.sessions.some((session) => session.id === id) &&
      !map.rooms.some((other) => other.id !== roomId && !isRoomArchived(other) && isMember(other, id)),
  );
}

/**
 * Письма `parley` сессиям, которых архивация комнаты оставила без открытой комнаты, а они продолжают работать
 * (`rooms.archive` без остановки агентов и `archive_room`, спека архива комнат, 3.6 и 3.7): «Room "<title>"
 * was archived by the human. You are no longer in an open room.» — для агентской архивации вместо
 * `the human` назван фактический `actor`. Образец — прощальные письма `deleteRoom`, но письмо получает только сессия `active`:
 * спящую оно подняло бы обратно (будильник будит адресата непрочитанного письма), закрытой и ещё не запущенной оно ни
 * к чему. Какие из `active` живы процессом, знает хост, и остановленных им сессий он сюда не передаёт. `sessionIds` —
 * результат `archiveRoom` той же мутации; сессия, ставшая участницей другой открытой комнаты, письма не получает: оно
 * бы лгало. Комната должна быть в карте (название берётся из неё). Возвращает письма.
 */
export function addRoomArchivedLetters(
  map: WorkMap,
  letters: LetterTx,
  roomId: string,
  sessionIds: readonly string[],
  at = new Date().toISOString(),
  actor = HUMAN,
): Message[] {
  const room = findRoom(map, roomId);
  const text = `Room "${room.title}" was archived by ${actor === HUMAN ? 'the human' : sessionTag(actor)}. You are no longer in an open room.`;
  return [...new Set(sessionIds)]
    .filter(
      (id) =>
        map.sessions.some((session) => session.id === id && session.lifecycle === 'active') &&
        !map.rooms.some((other) => !isRoomArchived(other) && isMember(other, id)),
    )
    .map((id) => letters.add({ from: PARLEY, to: [id], roomId: null, text, kind: 'note', at }));
}

export interface AgentArchiveResult {
  roomId: string;
  alreadyArchived: boolean;
}

/** Архивирует комнату её создателя и текущего владельца, не останавливая участников и не отменяя активную работу. */
export function archiveAgentRoom(
  map: WorkMap,
  letters: LetterTx,
  roomId: string,
  actor: string,
  at = new Date().toISOString(),
): AgentArchiveResult {
  const room = findRoom(map, roomId);
  const caller = map.sessions.find((session) => session.id === actor);
  if (caller === undefined || caller.lifecycle === 'closed') throw new RoomRuleError(`session ${actor} is closed or unknown`);
  if (room.creator !== actor || room.ownerId !== actor) {
    throw new RoomRuleError(`session ${actor} is not the creator and current owner of room ${roomId}`);
  }
  if (isRoomArchived(room)) return { roomId, alreadyArchived: true };
  if (room.proposal !== null || activeRoomPlan(map, roomId) !== undefined) {
    throw new RoomRuleError(`room ${roomId} has active work: finish or cancel it before archiving`);
  }
  const orphans = archiveRoom(map, letters, roomId, at, actor);
  addRoomArchivedLetters(map, letters, roomId, orphans, at, actor);
  return { roomId, alreadyArchived: false };
}

/**
 * Человек возвращает комнату из архива (`rooms.reopen`): `archivedAt` снова `null`, в ленте строка «Room reopened by
 * the human.». Сессии сами не поднимаются, как и при Reopen работы; в комнате остаются те, кто в ней числился (правило
 * одной комнаты `leaveOtherRooms` архивную комнату не обходит). Открытая комната — ничего не меняет.
 *
 * Письма ленты, не прочитанные до архивации, после возврата снова стали бы непрочитанными (`recipientsOf`) и будильник
 * поднял бы спящих участников — поэтому старые письма комнаты помечаются прочитанными её участниками.
 */
export function reopenRoom(map: WorkMap, letters: LetterTx, roomId: string, at = new Date().toISOString()): void {
  const room = findRoom(map, roomId);
  if (!isRoomArchived(room)) return;
  room.archivedAt = null;
  letters.reopened(roomId, at);
  addSystemMessage(map, letters, roomId, 'Room reopened by the human.', at);
}

/**
 * Участник ли комнаты: человек — всегда (спецификация 6.1:
 * «человек — участник всегда и в список не пишется»), иначе — по списку `members`.
 */
export function isMember(room: Room, id: string): boolean {
  return id === HUMAN || room.members.includes(id);
}

/** Список тегов через запятую, последний — через `and`: `S03`, `S03 and S05`. */
function joinTags(tags: readonly string[]): string {
  if (tags.length <= 1) return tags[0] ?? '';
  return `${tags.slice(0, -1).join(', ')} and ${tags[tags.length - 1]}`;
}

/**
 * Тег участника для письма-приглашения: короткий `S03`, а не ярлык роли — письмо
 * это не бриф, а быстрая пометка «кто ещё здесь» (спецификация 6.2).  Участника,
 * которого успели удалить между записями, помечаем отдельно: он есть в списке
 * комнаты навсегда (раздел 10), но откликнуться уже не может.
 */
function memberTag(map: WorkMap, id: string): string {
  const deleted = (map.work.deletedSessions ?? []).includes(id);
  return deleted ? `${sessionTag(id)} (deleted)` : sessionTag(id);
}

/** Текст письма-приглашения в комнату: `You were added to r-01 "<title>" with S03 and S05`. */
export function joinNotice(room: Room, map: WorkMap): string {
  const tags = room.members.map((id) => memberTag(map, id));
  return `You were added to ${room.id} "${room.title}" with ${joinTags(tags)}`;
}

/**
 * Потомок ли сессия `id` по цепочке `parent` от `ancestor`. Сессия себе не
 * потомок: смешивать равенство себе с этой проверкой незачем. `close_session`
 * по `parent` не ходит — он проверяет потомство по `createdBy`.
 */
export function isDescendant(map: WorkMap, ancestor: string, id: string): boolean {
  const byId = new Map(map.sessions.map((session) => [session.id, session]));
  let current = byId.get(id);
  while (current !== undefined && current.parent !== null) {
    if (current.parent === ancestor) return true;
    current = byId.get(current.parent);
  }
  return false;
}

/**
 * Потомок ли сессия `id` по цепочке `createdBy` (кто кого завёл `create_session`) от `ancestor`; цепочка
 * транзитивна. Сессия себе не потомок; сессия без создателя (завёл человек, окно, CLI, движок) — ничья.
 */
export function isCreatedDescendant(map: WorkMap, ancestor: string, id: string): boolean {
  const byId = new Map(map.sessions.map((session) => [session.id, session]));
  const seen = new Set<string>();
  let creator = byId.get(id)?.createdBy ?? null;
  while (creator !== null && !seen.has(creator)) {
    if (creator === ancestor) return true;
    seen.add(creator);
    creator = byId.get(creator)?.createdBy ?? null;
  }
  return false;
}

/**
 * Владение не меняет состав, ведущего или историю участия. Когда человек передаёт комнату сессии (или забирает у неё),
 * в ленту ложится строка, а новому владельцу и прежнему живому — письма `parley` (по образцу `setRoomLead`).
 */
export function setRoomOwner(
  map: WorkMap,
  roomId: string,
  sessionId: string | null,
  letters?: LetterTx,
  at = new Date().toISOString(),
): LeadChange | null {
  const room = map.rooms.find((candidate) => candidate.id === roomId);
  if (room === undefined) throw new RoomRuleError(`room ${roomId} is not in the map`);
  if (sessionId !== null && !map.sessions.some((session) => session.id === sessionId)) {
    throw new RoomRuleError(`owner ${sessionId} is not in the map`);
  }
  const previous = room.ownerId ?? null;
  room.ownerId = sessionId;
  if (letters === undefined || previous === sessionId) return null;
  const isLive = (id: string | null): id is string =>
    id !== null && map.sessions.some((session) => session.id === id && session.lifecycle !== 'closed');
  const text = sessionId === null ? 'The room has no owner now' : `${sessionMention(sessionId)} is now the owner`;
  const line = addSystemMessage(map, letters, roomId, text, at);
  const where = `room ${room.id} "${room.title}"`;
  const notes: Message[] = [];
  if (isLive(sessionId)) {
    notes.push(parleyNote(map, letters, roomId, sessionId, `You now own ${where}: the human made you the owner.`, at));
  }
  if (isLive(previous)) {
    const who = sessionId === null ? 'nobody' : sessionMention(sessionId);
    notes.push(parleyNote(map, letters, roomId, previous, `${who} now owns ${where}: the human changed the owner.`, at));
  }
  return { line, letters: notes };
}

export function canReadRoom(room: Room, sessionId: string): boolean {
  return isMember(room, sessionId) || room.ownerId === sessionId;
}
