/**
 * Модель доски: чистые функции над снимками бэклогов. Колонки, сортировка, склейка worktree с основной
 * копией и разбор `taken` — здесь; стор и подписки — в `board-store.ts`.
 */
import type { Room, WindowWorkEntry, WorkSession } from '@parley/core';
import { backlogState, parseTaken, type TakenRef } from '@parley/core/board-card';
import type { BacklogSnapshot, BacklogState, DispatchView, SessionRef } from '@parley/protocol';
import { S } from '../../shared/strings.js';
import { sessionRowLabel } from '../lib/participant.js';
import { roomLiveLead } from '../lib/room-lead.js';
import { folderName } from '../sidebar/sort.js';
import type { BoardSlot } from './board-store.js';

export type BacklogRow = BacklogSnapshot['items'][number];
export type BoardFilter = { kind: 'all' } | { kind: 'inbox' } | { kind: 'project'; path: string };
export interface BoardProject {
  key: string; projectPath: string; paths: readonly string[]; title: string; inbox: boolean; snapshot: BacklogSnapshot; live: boolean;
}
/** `stored` — задача из базы (доска Flow), а не строка файла бэклога. */
export interface BoardCard { project: BoardProject; item: BacklogRow; state: BacklogState; index: number; stored?: boolean }
export interface BoardColumns { backlog: BoardCard[]; inProgress: BoardCard[]; review: BoardCard[]; done: BoardCard[]; olderDone: BoardCard[] }
export type TakenTarget =
  | { kind: 'session'; entry: WindowWorkEntry; session: WorkSession }
  | { kind: 'room'; entry: WindowWorkEntry; room: Room };

const DONE_DAYS = 14;

/** Различные пути проектов работ, кроме архивных. */
export function boardProjectPaths(entries: readonly WindowWorkEntry[]): string[] {
  const paths = new Set<string>();
  for (const entry of entries) if (entry.map.work.status !== 'archived') paths.add(entry.projectPath);
  return [...paths];
}

const byTitle = (a: BoardProject, b: BoardProject): number => {
  const left = a.title.toLowerCase();
  const right = b.title.toLowerCase();
  if (left !== right) return left < right ? -1 : 1;
  return a.key < b.key ? -1 : a.key > b.key ? 1 : 0;
};

/** Worktree и основная копия делят бэклог, поэтому слоты со снимком склеиваются по `sharedProjectPath`. */
export function boardProjects(slots: ReadonlyMap<string, BoardSlot>, inboxPath: string | null): BoardProject[] {
  const groups = new Map<string, { path: string; slot: BoardSlot & { snapshot: BacklogSnapshot } }[]>();
  let inbox: BoardProject | null = null;
  for (const [path, slot] of slots) {
    if (slot.snapshot === null) continue;
    const ready = { path, slot: { ...slot, snapshot: slot.snapshot } };
    if (path === inboxPath) {
      inbox = { key: path, projectPath: path, paths: [path], title: S.board.noProject, inbox: true, snapshot: slot.snapshot, live: slot.live };
      continue;
    }
    const key = slot.snapshot.sharedProjectPath;
    const group = groups.get(key);
    if (group) group.push(ready); else groups.set(key, [ready]);
  }
  const result: BoardProject[] = [];
  for (const [key, group] of groups) {
    const sorted = [...group].sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
    const main = sorted.find(row => row.path === key) ?? sorted[0]!;
    result.push({ key, projectPath: main.path, paths: sorted.map(row => row.path), title: folderName(key), inbox: false,
      snapshot: main.slot.snapshot, live: main.slot.live });
  }
  result.sort(byTitle);
  if (inbox) result.push(inbox);
  return result;
}

export function filterProjects(projects: readonly BoardProject[], filter: BoardFilter): BoardProject[] {
  if (filter.kind === 'all') return [...projects];
  if (filter.kind === 'inbox') return projects.filter(project => project.inbox);
  return projects.filter(project => !project.inbox && (project.key === filter.path || project.paths.includes(filter.path)));
}

/** Граница Done: сегодня минус 13 дней, `YYYY-MM-DD`. */
function doneCutoff(today: string): string {
  const [year, month, day] = today.split('-').map(Number);
  const date = new Date(Date.UTC(year ?? 1970, (month ?? 1) - 1, day ?? 1));
  date.setUTCDate(date.getUTCDate() - (DONE_DAYS - 1));
  return date.toISOString().slice(0, 10);
}

const compareCreated = (a: BoardCard, b: BoardCard): number => {
  const left = a.item.created;
  const right = b.item.created;
  if (left !== undefined && right !== undefined && left !== right) return left < right ? 1 : -1;
  if (left !== undefined && right === undefined) return -1;
  if (left === undefined && right !== undefined) return 1;
  const titles = byTitle(a.project, b.project);
  return titles !== 0 ? titles : a.index - b.index;
};

export function boardColumns(projects: readonly BoardProject[], filter: BoardFilter, today: string): BoardColumns {
  const columns: BoardColumns = { backlog: [], inProgress: [], review: [], done: [], olderDone: [] };
  const cutoff = doneCutoff(today);
  for (const project of filterProjects(projects, filter)) {
    project.snapshot.items.forEach((item, index) => {
      const state = item.state ?? backlogState(item, { review: item.review });
      const card: BoardCard = { project, item, state, index };
      if (state === 'backlog') columns.backlog.push(card);
      else if (state === 'in-progress') columns.inProgress.push(card);
      else if (state === 'review') columns.review.push(card);
      else if (item.done !== undefined && item.done.slice(0, 10) >= cutoff) columns.done.push(card);
      else columns.olderDone.push(card);
    });
  }
  columns.backlog.sort(compareCreated);
  columns.inProgress.sort(compareCreated);
  columns.review.sort(compareCreated);
  const byDone = (a: BoardCard, b: BoardCard): number => {
    const left = a.item.done ?? '';
    const right = b.item.done ?? '';
    return left !== right ? (left < right ? 1 : -1) : compareCreated(a, b);
  };
  columns.done.sort(byDone);
  columns.olderDone.sort(byDone);
  return columns;
}

/** Review всех проектов, без фильтра. */
export function reviewCount(projects: readonly BoardProject[]): number {
  let count = 0;
  for (const project of projects) {
    for (const item of project.snapshot.items) {
      if ((item.state ?? backlogState(item, { review: item.review })) === 'review') count += 1;
    }
  }
  return count;
}

/** Цель `taken` среди работ проекта; не одна работа с таким номером, «Входящие» или мусор — `null`. */
export function resolveTaken(taken: string | undefined, project: BoardProject, entries: readonly WindowWorkEntry[]): TakenTarget | null {
  if (taken === undefined || project.inbox) return null;
  const ref = parseTaken(taken);
  return ref === null ? null : resolveTakenInPaths(ref, project.paths, entries);
}

function resolveTakenInPaths(ref: TakenRef, paths: readonly string[], entries: readonly WindowWorkEntry[]): TakenTarget | null {
  const works = entries.filter(entry => paths.includes(entry.projectPath) && entry.map.work.id === ref.workId);
  if (works.length !== 1) return null;
  const entry = works[0]!;
  if (ref.kind === 'session') {
    const session = entry.map.sessions.find(row => row.id === ref.targetId);
    return session ? { kind: 'session', entry, session } : null;
  }
  const room = entry.map.rooms.find(row => row.id === ref.targetId);
  return room ? { kind: 'room', entry, room } : null;
}

export type ReviewChangesSource =
  | { kind: 'capture'; rowId: string }
  | { kind: 'worktree' | 'project'; ref: SessionRef };

export interface ReviewReport {
  label: string;
  at: string | null;
  timeLabel: string;
  summary: string | null;
  artifacts: WorkSession['artifacts'];
}

function latestReviewReport(session: WorkSession | undefined, kind: 'session' | 'room' | 'reviewer'): ReviewReport | null {
  if (session?.summarySource !== 'agent' || (!session.summary?.trim() && session.artifacts.length === 0)) return null;
  const text = S.board.reviewResult;
  const name = sessionRowLabel(session.id, session.label);
  const label = kind === 'reviewer' ? text.reviewer(name) : kind === 'room' ? text.roomLead(name) : text.author(name);
  return { label, at: session.resultAt, timeLabel: text.outcomeTime, summary: session.summary, artifacts: session.artifacts };
}

function legacyReviewAuthor(target: TakenTarget): WorkSession | undefined {
  if (target.kind === 'session') return target.session;
  const { entry: { map }, room } = target;
  const lead = roomLiveLead(map, room) ?? room.lead ?? room.members[0];
  return room.members.includes(lead ?? '') ? map.sessions.find(session => session.id === lead) : undefined;
}

function authorReviewReport(target: TakenTarget | null, { id, review }: BacklogRow, run: DispatchView | undefined): ReviewReport | null {
  if (target === null || id === null || review === undefined) return null;
  const sessions = target.kind === 'session' ? [target.session]
    : target.entry.map.sessions.filter(session => target.room.members.includes(session.id));
  const matches = sessions.flatMap(session => (session.boardReports ?? [])
    .filter(report => report.reviewAt === review && report.cardIds.includes(id))
    .map(report => ({ session, report })));
  if (matches.length > 0) {
    if (matches.length !== 1) return null;
    const { session, report } = matches[0]!;
    const text = S.board.reviewResult;
    return { label: text.submitted(sessionRowLabel(session.id, session.label)), at: review,
      timeLabel: text.submissionTime, summary: report.summary, artifacts: report.artifacts };
  }

  const session = legacyReviewAuthor(target);
  const reportAt = Date.parse(session?.resultAt ?? '');
  const reviewAt = Date.parse(review);
  // A dispatch can move its own card to Review after the report. A manual card has only the Review timestamp.
  const earliest = run === undefined ? reviewAt : Date.parse(run.createdAt);
  if (!Number.isFinite(reportAt) || !Number.isFinite(reviewAt) || reportAt > reviewAt
    || reportAt < earliest) return null;
  // A captured submission at or after the latest outcome can already account for that report.
  if (session?.boardReports?.some(report => Date.parse(report.reviewAt) >= reportAt)) return null;
  return latestReviewReport(session, target.kind);
}

export function missingReviewReport(target: TakenTarget | null): string {
  const text = S.board.reviewResult;
  return target === null ? text.noTarget : target.kind === 'room' ? text.noRoomReport : text.noReport;
}

export function cardReviewResult(card: BoardCard, entries: readonly WindowWorkEntry[], rows: readonly DispatchView[] | undefined) {
  // Wait for the first dispatch list before trusting the path-based fallback.
  if (rows === undefined) return { target: null, author: null, reviewer: null, source: null };
  const matchesCard = (row: DispatchView): boolean => row.cardProjectPath === card.project.key && row.cardId === card.item.id;
  const taken = card.item.taken;
  const runs = rows.filter(row => matchesCard(row) && row.trigger !== 'rule:review' && row.runRef === taken);
  const run = runs.length === 1 ? runs[0] : undefined;
  let target: TakenTarget | null = null;
  if (runs.length === 0) {
    target = resolveTaken(taken, card.project, entries);
  } else if (run !== undefined && taken !== undefined && !card.project.inbox) {
    // An archived work can outlive its board slot. The dispatch still identifies its exact path.
    const ref = parseTaken(taken);
    if (ref !== null && ref.workId === run.workId) target = resolveTakenInPaths(ref, [run.workProjectPath], entries);
  }

  const reviewAt = Date.parse(card.item.review ?? '');
  const currentRun = run !== undefined && Date.parse(run.createdAt) <= reviewAt
    && (run.doneAt === null || Date.parse(run.doneAt) >= reviewAt)
    && (run.state === 'running' || run.state === 'needs-you' || run.state === 'capturing' || run.state === 'done') ? run : undefined;
  const author = authorReviewReport(target, card.item, currentRun);
  const reviewers = rows.filter(row => matchesCard(row) && row.trigger === 'rule:review' && row.runRef !== card.item.taken
    && Date.parse(row.createdAt) >= reviewAt);
  let reviewer: ReviewReport | null = null;
  const row = reviewers.length === 1 ? reviewers[0] : undefined;
  if (row !== undefined && row.runRef !== null) {
    const ref = parseTaken(row.runRef);
    const work = card.project.paths.includes(row.workProjectPath) || card.project.key === row.workProjectPath
      ? entries.find(entry => entry.projectPath === row.workProjectPath && entry.map.work.id === row.workId) : undefined;
    if (ref?.kind === 'session' && ref.workId === row.workId) {
      const session = work?.map.sessions.find(session => session.id === ref.targetId);
      if (session?.resultAt && Date.parse(session.resultAt) >= Date.parse(row.createdAt)) reviewer = latestReviewReport(session, 'reviewer');
    }
  }

  let source: ReviewChangesSource | null = null;
  if (target?.kind === 'session') {
    const { entry: { projectPath, map }, session } = target;
    const ref = { projectPath, workId: map.work.id, sessionId: session.id };
    const isCopy = run?.agent?.mode === 'own' || run?.filesChanged != null || run?.branch != null
      || session.workspace?.kind === 'clone';
    if (isCopy) {
      if (currentRun?.state === 'done') source = { kind: 'capture', rowId: currentRun.id };
    } else if ((author !== null || currentRun !== undefined) && session.workspace?.kind !== 'artifacts') {
      source = { kind: session.worktree === null ? 'project' : 'worktree', ref };
    }
  }
  return { target, author, reviewer, source };
}

export function cardKey(card: Pick<BoardCard, 'project' | 'item' | 'index'>): string {
  return `${card.project.projectPath}#${card.item.id ?? `@${card.index}`}`;
}

/**
 * Карточка Backlog, которую тащат: ищется заново по проекту и номеру. Без номера — по месту, но только если там карточка
 * с тем же заголовком: список мог сдвинуться за время перетаскивания, и на этом месте уже другая. `null` — пропала или не в Backlog.
 */
export function findBacklogCard(projects: readonly BoardProject[], projectPath: string, id: string | null, index: number, title: string): BoardCard | null {
  const project = projects.find(row => row.projectPath === projectPath);
  if (!project) return null;
  const at = id !== null ? project.snapshot.items.findIndex(row => row.id === id) : index;
  const item = project.snapshot.items[at];
  if (!item || (id === null && item.title !== title)) return null;
  const state = item.state ?? backlogState(item, { review: item.review });
  return state === 'backlog' ? { project, item, state, index: at } : null;
}
