/**
 * Порядок сайдбара (спека 6.1, 6.2): «Закреплённые», затем группы проектов;
 * внутри — где нужен человек, выше. Функции чистые: пересортировку под
 * указателем держит `use-deferred-order.ts`, а не этот модуль. Там же — состав строк одной
 * карточки (`cardRows`, спека окна 2026-09-29, 1.2): сессии и комнаты на месте своих участников; метки линий дерева
 * от родителя к дочерним сессиям (`treeGuides`) считаются по этим же строкам.
 */

import { displayLocale } from '../../shared/app-locale.js';
import type { Room, WindowWorkEntry, WindowWorkMap, WorkSession, WorkSwarm } from '@parley/core';
import { swarmMemberIds } from '@parley/core/swarms';
import { S } from '../../shared/strings.js';
import { ATTENTION_RANK, attentionOf as attentionIn, type WorkAttention } from '../attention/derive.js';
import { isoMs } from '../lib/iso-time.js';
import { agentsLeftWithoutRoom, isRoomArchived } from '../lib/room-archive.js';
import { roomLiveLead } from '../lib/room-lead.js';
import { roomLastAt, roomSessions } from '../lib/room-view.js';
import { isSwarmShown, swarmMemberViews, type SwarmMemberView } from '../lib/swarm-view.js';
import { treeOrder, workKey } from '../lib/tree-order.js';

export interface SidebarSection {
  kind: 'pinned' | 'project';
  key: string;                          // 'pinned' | projectPath
  title: string;                        // S.sidebar.pinned ('Pinned') | имя папки
  projectPath: string | null;
  works: WindowWorkEntry[];                   // показанные в секции, уже отсортированы
  collapsed: boolean;
  /**
   * Ссылка «N archived» внизу группы проекта (спека архива комнат и проектов, 6.1): `count` — все архивные работы
   * проекта, закреплённые тоже; `shown` — раскрыты ли они в этой группе. Нет поля — ссылки нет: архивных работ у проекта
   * нет, либо включён общий показ архивных (палитра «Show archived workspaces») и раскрывать нечего.
   */
  archived?: { count: number; shown: boolean };
}

const PINNED_KEY = 'pinned';

/** Время в мс; не-ISO — самое старое, чтобы битая дата не поднимала карточку. */
const msOf = (value: string): number => isoMs(value) ?? Number.NEGATIVE_INFINITY;

export function compareWorks(a: { attention: WorkAttention; createdAt: string }, b: typeof a): number {
  const byRank = ATTENTION_RANK[b.attention.level] - ATTENTION_RANK[a.attention.level];
  if (byRank !== 0) return byRank;
  const aAt = msOf(a.attention.lastEventAt);
  const bAt = msOf(b.attention.lastEventAt);
  if (aAt !== bAt) return aAt < bAt ? 1 : -1;
  const aCreated = msOf(a.createdAt);
  const bCreated = msOf(b.createdAt);
  if (aCreated !== bCreated) return aCreated < bCreated ? -1 : 1;
  return 0;
}

/** Имя папки — последний сегмент пути, хвостовой `/` не в счёт. */
export function folderName(projectPath: string): string {
  const parts = projectPath.split('/').filter((part) => part !== '');
  return parts.at(-1) ?? projectPath;
}

export function buildSections(input: {
  entries: WindowWorkEntry[];
  attention: Record<string, WorkAttention>;   // ключ — workKey
  pinned: string[]; collapsed: string[]; showDone: boolean;
  /** false — archived скрыты, как в 3.2; true — в конце своей секции, после done (кусок 6.3, спека 6.7). */
  showArchived: boolean;
  /** Проекты, убранные из списка («Remove from list…», `ui.json.hiddenProjects`); при `showArchived` показаны все. */
  hidden: string[];
  /** Проекты, чья ссылка «N archived» раскрыта: их архивные работы показаны в конце группы, остальных проектов это не касается. */
  archivedShown: string[];
}): SidebarSection[] {
  const { entries, attention, showDone, showArchived } = input;
  const pinned = new Set(input.pinned);
  const collapsed = new Set(input.collapsed);
  const archivedShown = new Set(input.archivedShown);

  // Работе без посчитанного внимания — `off` со временем карты (`attentionOf` в derive.ts).
  const attentionOf = (entry: WindowWorkEntry): WorkAttention => attentionIn(attention, entry);

  // `done` внизу своей секции, показанные архивные — под ними: одно правило для всех секций,
  // «Закреплённых» тоже.
  const tail = (entry: WindowWorkEntry): number => (entry.map.work.status === 'archived' ? 2 : entry.map.work.status === 'done' ? 1 : 0);
  const sortWorks = (works: WindowWorkEntry[]): WindowWorkEntry[] =>
    [...works].sort((a, b) => {
      const aTail = tail(a);
      const bTail = tail(b);
      if (aTail !== bTail) return aTail - bTail;
      const byAttention = compareWorks(
        { attention: attentionOf(a), createdAt: a.map.work.createdAt },
        { attention: attentionOf(b), createdAt: b.map.work.createdAt },
      );
      if (byAttention !== 0) return byAttention;
      // Последний ключ — workKey: иначе при полном равенстве порядок зависел бы от порядка entries.
      const aKey = workKey(a.projectPath, a.map.work.id);
      const bKey = workKey(b.projectPath, b.map.work.id);
      return aKey < bKey ? -1 : aKey > bKey ? 1 : 0;
    });

  const isArchived = (entry: WindowWorkEntry): boolean => entry.map.work.status === 'archived';

  // Архивные работы проекта — все, закреплённые тоже: их число стоит в ссылке «N archived» (6.1). Закреплённая
  // архивная из «Закреплённых» уходит, а в ссылке своего проекта остаётся.
  const archivedCount = new Map<string, number>();
  const liveProjects = new Set<string>();
  for (const entry of entries) {
    if (isArchived(entry)) archivedCount.set(entry.projectPath, (archivedCount.get(entry.projectPath) ?? 0) + 1);
    else liveProjects.add(entry.projectPath);
  }

  // Убранный проект скрыт, только пока в нём нет неархивных работ: окно снимает путь из `hiddenProjects`
  // эффектом (`use-sidebar-sections.ts`), но кадр до него работа с агентами скрытой остаться не должна.
  const hidden = new Set(input.hidden.filter((path) => !liveProjects.has(path)));
  const skipped = (projectPath: string): boolean => !showArchived && hidden.has(projectPath);

  const shown = entries.filter((entry) => {
    const { status } = entry.map.work;
    if (skipped(entry.projectPath)) return false;
    const archivedVisible = showArchived || archivedShown.has(entry.projectPath);
    return (archivedVisible || status !== 'archived') && (showDone || status !== 'done');
  });

  const pinnedWorks: WindowWorkEntry[] = [];
  const byProject = new Map<string, WindowWorkEntry[]>();
  for (const entry of shown) {
    // В «Закреплённые» архивная идёт только при общем показе архивных; при раскрытой ссылке проекта она в его группе.
    if (pinned.has(workKey(entry.projectPath, entry.map.work.id)) && (!isArchived(entry) || showArchived)) {
      pinnedWorks.push(entry);
      continue;
    }
    const list = byProject.get(entry.projectPath);
    if (list === undefined) byProject.set(entry.projectPath, [entry]);
    else list.push(entry);
  }
  // Группа из одних архивных остаётся (6.1): шапка, «+», пустой список и ссылка. Проекту не нужна показанная работа —
  // достаточно архивной, иначе он пропадал бы из сайдбара вместе с последней работой.
  for (const projectPath of archivedCount.keys()) {
    if (!skipped(projectPath) && !byProject.has(projectPath)) byProject.set(projectPath, []);
  }

  // Ранг группы — по показанным в ней работам: закреплённая поднимает «Закреплённые»,
  // а не свой проект. Время на порядок групп не влияет, иначе группы прыгали бы (6.1).
  // Считается один раз на группу, а не в каждом вызове компаратора. Показанная архивная ранг
  // не поднимает — во внимание она не входит (спека 6.7); группа из одних архивных — ниже всех,
  // но с числом, а не `-Infinity`: разность двух бесконечностей сломала бы сортировку.
  const groupRank = (works: WindowWorkEntry[]): number =>
    Math.max(
      -1,
      ...works.filter((entry) => entry.map.work.status !== 'archived').map((entry) => ATTENTION_RANK[attentionOf(entry).level]),
    );

  // Ссылка «N archived»: при общем показе архивных раскрывать нечего, и ссылки нет.
  const archivedLink = (projectPath: string): Pick<SidebarSection, 'archived'> => {
    const count = archivedCount.get(projectPath) ?? 0;
    return count === 0 || showArchived ? {} : { archived: { count, shown: archivedShown.has(projectPath) } };
  };

  const projects: SidebarSection[] = [...byProject.entries()]
    .map(([projectPath, works]) => ({
      rank: groupRank(works),
      section: {
        kind: 'project' as const,
        key: projectPath,
        title: folderName(projectPath),
        projectPath,
        works: sortWorks(works),
        collapsed: collapsed.has(projectPath),
        ...archivedLink(projectPath),
      },
    }))
    .sort((a, b) => {
      const byRank = b.rank - a.rank;
      if (byRank !== 0) return byRank;
      const byName = a.section.title.localeCompare(b.section.title, displayLocale());
      if (byName !== 0) return byName;
      // Две папки с одним именем в разных местах — порядок всё равно устойчивый.
      return a.section.key < b.section.key ? -1 : a.section.key > b.section.key ? 1 : 0;
    })
    .map(({ section }) => section);

  if (pinnedWorks.length === 0) return projects;
  return [
    {
      kind: 'pinned',
      key: PINNED_KEY,
      title: S.sidebar.pinned,
      projectPath: null,
      works: sortWorks(pinnedWorks),
      collapsed: false,
    },
    ...projects,
  ];
}

/** Видимый порядок работ — для ⌘1–9, ⌘⇧↑↓, соседней работы и выбора на старте (3.4). */
export function visibleWorkOrder(sections: SidebarSection[]): string[] {
  return sections
    .filter((section) => !section.collapsed)
    .flatMap((section) => section.works.map((entry) => workKey(entry.projectPath, entry.map.work.id)));
}

/**
 * Соседняя работа в порядке по кругу (⌘⇧↑↓, кусок 3.4; переехала сюда в 6.1b). Активной в
 * порядке нет (её проект свёрнут, `done` скрыта) — вперёд первая, назад последняя; порядок пуст — `null`.
 */
export function neighborInOrder(order: readonly string[], current: string | null, step: 1 | -1): string | null {
  if (order.length === 0) return null;
  const index = current === null ? -1 : order.indexOf(current);
  if (index === -1) return (step === 1 ? order[0] : order[order.length - 1]) ?? null;
  return order[(((index + step) % order.length) + order.length) % order.length] ?? null;
}

/** Строка карточки — сессия сама по себе. */
export interface CardSessionRow {
  kind: 'session';
  session: WorkSession;
  depth: number;
  /**
   * Кто запустил сессию (`WorkSession.parent`, у новых — показанный создатель `createdBy`); от этой строки до строки
   * родителя идёт линия дерева (`treeGuides`).
   */
  parent: string | null;
}

/** Строка карточки — комната; участники, что стоят в ней, отдельными строками карточки не выводятся. */
export interface CardRoomRow {
  kind: 'room';
  room: Room;
  /** Глубина владельца + 1; у комнаты без владельца — 0. */
  depth: number;
  /** Владелец комнаты для линии дерева; у комнаты без владельца и архивной — `null`. */
  parent: string | null;
  /** Ведущий (`roomLiveLead`), `★` — у него; `null` — живых участников нет, комната закрыта. */
  lead: string | null;
  /** Незакрытые участники, что стоят в этой комнате и показаны строками развёрнутой комнаты; закрытые — в блоке «Closed sessions» (`closedRows`). Значки-счётчики свёрнутой комнаты считают их же. */
  members: WorkSession[];
  /**
   * Все участники-сессии, что стоят в этой комнате, закрытые тоже: тултип и правило развёртывания считают всех (значки-счётчики
   * свёрнутой комнаты считают `members`). Сессия старой карты, числящаяся в нескольких комнатах (решение 4), стоит в самой
   * ранней и в `sessions` остальных не входит: иначе один агент считался бы в бейджах двух комнат.
   */
  sessions: WorkSession[];
  /** Время последнего события комнаты — справа в её строке. */
  lastAt: string;
  /** Комната в архиве (спека архива комнат, 5.1): строка приглушена и стоит под ссылкой «N archived rooms». */
  archived: boolean;
  /**
   * Сессии, которых архивация этой комнаты оставит без открытой комнаты (`agentsLeftWithoutRoom`): число во флажке
   * «Also stop its N agents…» меню строки. Не то же, что `sessions`: там — кого сайдбар поставил в комнату, а здесь —
   * правило core по всей карте (сессия старой карты может числиться в нескольких комнатах). Только работающие (`active`):
   * спящую и закрытую останавливать нечего, и «Also stop its 2 agents» над двумя спящими ничего бы не сделал. У архивной
   * комнаты пусто.
   */
  archiveStops: WorkSession[];
}

/**
 * Строка карточки — рой (спека роя v1, 7.1). Сессии роя обычными строками не выводятся: они видны только в раскрытой
 * строке роя (`members`: королева, трутни, проверяющие).
 */
export interface CardSwarmRow {
  kind: 'swarm';
  swarm: WorkSwarm;
  /** Глубина создателя + 1; у роя человека и роя, чьего создателя не видно, — 0. */
  depth: number;
  /** Создатель для линии дерева: id его строки (сессия или комната); `null` — рой на верхнем уровне. */
  parent: string | null;
  members: SwarmMemberView[];
}

export type CardRow = CardSessionRow | CardRoomRow | CardSwarmRow;

/** Время создания комнаты для порядка «самая ранняя»; битая дата — самая поздняя: настоящая её всегда обходит. */
const createdMs = (room: Room): number => isoMs(room.createdAt) ?? Number.POSITIVE_INFINITY;

/**
 * Комната, в которой сессия стоит в сайдбаре (решение 4 спеки окна): хост с 2026-09-29 держит сессию не
 * больше чем в одной комнате, но старая карта может числить её в нескольких — тогда она стоит в комнате с
 * самым ранним `createdAt` (равные и битые даты — в порядке карты), а в остальных её строки нет. Открытая комната
 * раньше архивной (спека архива комнат, 5.1): сессия, числящаяся и там и там, стоит в открытой, а в архивную попадает,
 * только если открытой у неё нет.
 */
function homeRooms(map: WindowWorkMap): Map<string, Room> {
  const home = new Map<string, Room>();
  const byCreation = [...map.rooms].sort((a, b) => {
    const left = createdMs(a);
    const right = createdMs(b);
    return left === right ? 0 : left < right ? -1 : 1;
  });
  const open = byCreation.filter((room) => !isRoomArchived(room));
  const archived = byCreation.filter(isRoomArchived);
  for (const room of [...open, ...archived]) {
    for (const session of roomSessions(map, room)) {
      if (!home.has(session.id)) home.set(session.id, room);
    }
  }
  return home;
}

/**
 * Комната, в которой сессия стоит в сайдбаре (`homeRooms`); `null` — сессия вне комнат. Правило «своя комната» броска
 * (кусок 7, 2.5): в свою комнату сессию не бросают, а в другую, где она числится лишь в старой карте, — можно.
 */
export function homeRoomOf(map: WindowWorkMap, sessionId: string): Room | null {
  return homeRooms(map).get(sessionId) ?? null;
}

/**
 * Сессия архивной комнаты, что остаётся на карточке обычной строкой (спека архива комнат, 5.1): процесс жив (`active`)
 * или вот-вот поднимется (`pending`) — флажок «остановить» был снят, и прятать работающего агента, а с ним его
 * внимание, под ссылку нельзя. `sleeping` и `closed` уходят вместе с комнатой.
 */
const staysOnCard = (session: WorkSession): boolean => session.lifecycle === 'active' || session.lifecycle === 'pending';

/** Строка комнаты (`cardRows`, `archivedRows`): состав участников зависит от `home` и от того, в архиве ли комната. */
function buildRoomRow(map: WindowWorkMap, home: Map<string, Room>, room: Room, depth: number, parent: string | null): CardRoomRow {
  const archived = isRoomArchived(room);
  // Только те, кого сайдбар поставил в эту комнату: запись `room.members` старой карты может числить сессию и в другой.
  // Работающие участники архивной комнаты стоят на карточке своими строками (`staysOnCard`), второй раз их не выводим.
  const sessions = roomSessions(map, room).filter(
    (session) => home.get(session.id) === room && !(archived && staysOnCard(session)),
  );
  return {
    kind: 'room',
    room,
    depth,
    parent,
    lead: roomLiveLead(map, room),
    members: sessions.filter((session) => session.lifecycle !== 'closed'),
    sessions,
    lastAt: roomLastAt(map, room),
    archived,
    archiveStops: archived ? [] : agentsLeftWithoutRoom(map, room).filter((session) => session.lifecycle === 'active'),
  };
}

/**
 * Сессии, что встают под строкой своего создателя (`WorkSession.createdBy`): `children` — по создателю в порядке карты,
 * `placed` — их id. Создатель должен сам стоять строкой среди `shown`; иначе (удалён, спрятан закрытым, стоит участником
 * комнаты) сессия остаётся на своём месте, как комната без живого владельца. Сессия, чья цепочка создателей
 * возвращается к ней самой, тоже остаётся на месте: битая карта не прячет строки и не зацикливает обход.
 */
function createdUnder(shown: readonly WorkSession[]): { children: Map<string, WorkSession[]>; placed: Set<string> } {
  const byId = new Map(shown.map((session) => [session.id, session]));
  const children = new Map<string, WorkSession[]>();
  const placed = new Set<string>();
  for (const session of shown) {
    const creator = session.createdBy ?? null;
    if (creator === null || !byId.has(creator)) continue;
    const seen = new Set<string>();
    let up: string | null = creator;
    while (up !== null && up !== session.id && !seen.has(up)) {
      seen.add(up);
      up = byId.get(up)?.createdBy ?? null;
    }
    if (up === session.id) continue;
    const list = children.get(creator);
    if (list === undefined) children.set(creator, [session]);
    else list.push(session);
    placed.add(session.id);
  }
  return { children, placed };
}

/**
 * Сессии-якоря идут в порядке `treeOrder`, принадлежащие им комнаты — сразу под ними, а следом — сессии, заведённые
 * ими через `create_session` (`createdUnder`), со своими комнатами и сессиями глубже.
 * Владелец остаётся видимым, пока у него есть открытые комнаты, даже если закрыт или состоит
 * в другой комнате. Комнаты без владельца стоят в корне, в порядке карты. Рабочие участники
 * показаны внутри комнаты; их ссылки не раскрывают принадлежащие им комнаты повторно.
 *
 * Архивные комнаты (спека архива комнат, 5.1) в основных строках не выводятся — их даёт `archivedRows`, под ссылкой
 * «N archived rooms». Сессия, чья домашняя комната архивная, стоит обычной строкой, если она работает (`staysOnCard`),
 * а спящая и закрытая уходят под ссылку вместе с комнатой.
 *
 * Закрытых сессий в основных строках нет (план 2026-11-15, 3.1): их даёт `closedRows`. Исключение — закрытый владелец
 * открытой комнаты: он остаётся якорем своей комнаты. Законченные рои, скрытые `isSwarmShown`, тоже уходят в `closedRows`.
 */
export function cardRows(map: WindowWorkMap): CardRow[] {
  const home = homeRooms(map);
  const rows: CardRow[] = [];
  // Владелец — отдельный якорь даже внутри рабочей комнаты. Его ссылка среди участников
  // не раскрывает поддерево повторно, поэтому self-membership и циклы владения безопасны.
  const activeRooms = map.rooms.filter((room) => !isRoomArchived(room));
  const owners = new Set(activeRooms.flatMap((room) => room.ownerId ? [room.ownerId] : []));
  // Сессии роя обычными строками не выводятся (спека роя, 7.1): они в раскрытой строке роя.
  const swarmSessions = swarmMemberIds(map);
  const own = treeOrder(map.sessions).filter(({ session }) => {
    if (swarmSessions.has(session.id)) return false;
    const room = home.get(session.id);
    const anchor = owners.has(session.id);
    return (anchor || room === undefined || (isRoomArchived(room) && staysOnCard(session))) &&
      (anchor || session.lifecycle !== 'closed');
  });
  const created = createdUnder(own.map(({ session }) => session));
  // Рои: видимые стоят под создателем (сессия — после его комнат, комната — сразу под строкой), остальные — на верхнем
  // уровне в конце, как комнаты без владельца.
  const swarms = (map.swarms ?? []).filter((swarm) => isSwarmShown(swarm, false));
  const placed = new Set<string>();
  const pushSwarms = (matches: (swarm: WorkSwarm) => boolean, depth: number, parent: string | null): void => {
    for (const swarm of swarms) {
      if (placed.has(swarm.id) || !matches(swarm)) continue;
      placed.add(swarm.id);
      rows.push({ kind: 'swarm', swarm, depth, parent, members: swarmMemberViews(swarm, map.sessions) });
    }
  };
  const pushRoom = (room: Room, depth: number, parent: string | null): void => {
    rows.push(buildRoomRow(map, home, room, depth, parent));
    pushSwarms((swarm) => swarm.creator.kind === 'room' && swarm.creator.roomId === room.id, depth + 1, room.id);
  };
  const push = (session: WorkSession, depth: number, parent: string | null): void => {
    rows.push({ kind: 'session', session, depth, parent });
    for (const owned of activeRooms.filter((candidate) => candidate.ownerId === session.id)) pushRoom(owned, depth + 1, session.id);
    pushSwarms((swarm) => swarm.creator.kind === 'session' && swarm.creator.sessionId === session.id, depth + 1, session.id);
    for (const child of created.children.get(session.id) ?? []) push(child, depth + 1, session.id);
  };
  for (const { session, depth } of own) {
    if (!created.placed.has(session.id)) push(session, depth, session.parent);
  }
  for (const room of activeRooms) {
    if (!room.ownerId || !map.sessions.some((session) => session.id === room.ownerId)) pushRoom(room, 0, null);
  }
  pushSwarms(() => true, 0, null);
  return rows;
}

/**
 * Строки архивных комнат карточки (спека архива комнат, 5.1) — под заголовком «Archived rooms», в порядке карты. Их
 * число — число в ссылке, даже у комнаты без единого участника под ссылкой.
 */
export function archivedRows(map: WindowWorkMap): CardRoomRow[] {
  const home = homeRooms(map);
  return map.rooms.filter(isRoomArchived).map((room) => buildRoomRow(map, home, room, 0, null));
}

/** Время закрытия для порядка блока: `closedAt`, затем `endedAt`, `resultAt`, `startedAt`; даты нет — `null`. */
function closedMs(session: WorkSession): number | null {
  for (const value of [session.closedAt, session.endedAt, session.resultAt, session.startedAt]) {
    const ms = value === null || value === undefined ? null : isoMs(value);
    if (ms !== null) return ms;
  }
  return null;
}

/**
 * Строки блока «Closed sessions» (план 2026-11-15, 3.2): сначала рои, скрытые из основных строк, затем закрытые сессии
 * без своей строки в `cardRows` и не участники роя — плоско, глубина 0, свежие сверху (`closedMs`); без даты — в конце,
 * в порядке карты. Число в заголовке блока — число строк.
 */
export function closedRows(map: WindowWorkMap, mainRows = cardRows(map)): CardRow[] {
  const rows: CardRow[] = (map.swarms ?? [])
    .filter((swarm) => !isSwarmShown(swarm, false))
    .map((swarm) => ({ kind: 'swarm', swarm, depth: 0, parent: null, members: swarmMemberViews(swarm, map.sessions) }));
  const main = new Set<string>();
  for (const row of mainRows) if (row.kind === 'session') main.add(row.session.id);
  const swarmSessions = swarmMemberIds(map);
  const closed = map.sessions
    .map((session, index) => ({ session, index, ms: closedMs(session) }))
    .filter(({ session }) => session.lifecycle === 'closed' && !main.has(session.id) && !swarmSessions.has(session.id));
  closed.sort((a, b) => {
    if (a.ms === null || b.ms === null) return a.ms === b.ms ? a.index - b.index : a.ms === null ? 1 : -1;
    return b.ms - a.ms || a.index - b.index;
  });
  for (const { session } of closed) rows.push({ kind: 'session', session, depth: 0, parent: null });
  return rows;
}

/** Живой own запускается доской в копии. Клон автономной комнаты сюда не относится. */
export function isLiveOwnSession(session: WorkSession): boolean {
  return session.origin === 'board' && session.workspace?.kind === 'clone' &&
    (session.lifecycle === 'active' || session.lifecycle === 'pending');
}

/** Общий порядок карточки для отрисовки, выбора и переходов. */
export function workRows(map: WindowWorkMap): {
  main: CardRow[];
  agents: CardRow[];
  closedAgents: CardRow[];
  closed: CardRow[];
  archived: CardRoomRow[];
} {
  const mainRows = cardRows(map);
  const roomMembers = homeRooms(map);
  const isAgent = (row: CardRow): row is CardSessionRow =>
    row.kind === 'session' && row.session.role?.source === 'parley' && !roomMembers.has(row.session.id);
  const main: CardRow[] = [];
  const agents: CardRow[] = [];
  const closedAgents: CardRow[] = [];
  const closed: CardRow[] = [];

  // После переноса строки её дети остаются видимы в своих блоках. Связь через границу
  // блоков поднимается к ближайшему видимому предку в том же блоке.
  interface Placement {
    id: string;
    block: CardRow[];
    depth: number;
    originalDepth: number;
    parent: Placement | undefined;
  }
  const seen = new Map<string, Placement>();
  for (const row of mainRows) {
    const block = !isAgent(row) ? main : row.session.lifecycle === 'closed' ? closedAgents : agents;
    const candidate = row.parent === null ? undefined : seen.get(row.parent);
    const originalParent = candidate !== undefined && row.depth > candidate.originalDepth ? candidate : undefined;
    let parent = originalParent;
    while (parent !== undefined && parent.block !== block) parent = parent.parent;
    let depth = row.depth;
    if (parent !== undefined) {
      depth = parent.depth + (parent === originalParent ? row.depth - parent.originalDepth : 1);
    } else if (block !== main || originalParent !== undefined) {
      depth = 0;
    }
    const parentId = parent?.id ?? (block === main && originalParent === undefined ? row.parent : null);
    block.push(depth === row.depth && parentId === row.parent ? row : { ...row, depth, parent: parentId });
    const id = row.kind === 'session' ? row.session.id : row.kind === 'room' ? row.room.id : row.swarm.id;
    const placement = { id, block, depth, originalDepth: row.depth, parent: originalParent };
    if (row.kind === 'room') for (const member of row.sessions) seen.set(member.id, placement);
    seen.set(id, placement);
  }

  for (const row of closedRows(map, mainRows)) {
    (isAgent(row) ? closedAgents : closed).push(row);
  }
  return { main, agents, closedAgents, closed, archived: archivedRows(map) };
}

/**
 * Метка линии дерева в строке карточки (`TreeGuides.tsx` рисует её). `column` — глубина строки родителя: ствол ребра
 * стоит в её колонке, под значком состояния. `start` — ствол начинается под значком строки родителя и идёт до её низа;
 * `pass` — ствол проходит строку насквозь; `elbow` — у строки ребёнка ствол доходит до середины и скруглённым углом
 * поворачивает вправо, к краю подсветки строки.
 */
export interface TreeGuide {
  kind: 'start' | 'pass' | 'elbow';
  column: number;
}

/** Строка без меток: одна общая пустышка, чтобы `memo` строк не сбивался на каждом проходе. */
export const NO_GUIDES: readonly TreeGuide[] = [];

/** Строка карточки показывает сессию `id`: строка сессии или строка комнаты, где она стоит среди участников. */
const rowHolds = (row: CardRow, id: string): boolean =>
  row.kind === 'session'
    ? row.session.id === id
    : row.kind === 'room'
      ? row.room.id === id || row.sessions.some((member) => member.id === id)
      : row.swarm.id === id;

/**
 * Метки линий дерева по строкам карточки (`cardRows`), по массиву на строку. Ребро — от строки ребёнка `i` к ближайшей
 * выше строке `j`, что показывает его родителя (`CardRow.parent`): `start` у `j`, `pass` у строк строго между ними,
 * `elbow` у `i`; ответвление к старшему из детей и ствол к младшим получаются сами — у строки две метки. Ребра нет,
 * если строки родителя выше не видно (закрыт и спрятан в блоке «Closed sessions», архив) или ребёнок стоит не правее колонки
 * родителя (строка комнаты, поставленная участником с другой глубиной): линия вела бы к чужой строке или назад.
 */
export function treeGuides(rows: readonly CardRow[]): Array<readonly TreeGuide[]> {
  const marks: TreeGuide[][] = rows.map(() => []);
  const add = (index: number, guide: TreeGuide): void => {
    const list = marks[index];
    if (list !== undefined && !list.some((item) => item.kind === guide.kind && item.column === guide.column)) list.push(guide);
  };
  rows.forEach((row, index) => {
    const { parent } = row;
    if (parent === null) return;
    let from = index - 1;
    while (from >= 0 && !rowHolds(rows[from] as CardRow, parent)) from -= 1;
    const column = rows[from]?.depth;
    if (column === undefined || row.depth <= column) return;
    add(from, { kind: 'start', column });
    for (let between = from + 1; between < index; between += 1) add(between, { kind: 'pass', column });
    add(index, { kind: 'elbow', column });
  });
  return marks.map((list) => (list.length === 0 ? NO_GUIDES : list));
}
