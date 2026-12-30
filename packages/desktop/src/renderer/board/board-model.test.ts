import { describe, expect, it } from 'vitest';
import type { WindowWorkEntry } from '@parley/core';
import type { BacklogSnapshot } from '@parley/protocol';
import { S } from '../../shared/strings.js';
import { boardProjectPaths, boardProjects, cardKey, findBacklogCard, resolveTaken, reviewCount } from './board-model.js';
import type { BacklogRow, BoardProject } from './board-model.js';
import type { BoardSlot } from './board-store.js';

const snap = (projectPath: string, items: Partial<BacklogRow>[] = [], shared = projectPath): BacklogSnapshot => ({
  projectPath, sharedProjectPath: shared, version: 'v1', file: { relativePath: '.parley/backlog.md', exists: true }, rule: 'problems',
  diagnostics: [], suggestions: [],
  items: items.map((item, i) => ({ id: `b-${String(i + 1).padStart(3, '0')}`, title: `Item ${i + 1}`, details: '', checked: false, section: null, ...item })),
});
const slots = (rows: [string, BacklogSnapshot | null, boolean?][]): Map<string, BoardSlot> =>
  new Map(rows.map(([path, snapshot, live]) => [path, { snapshot, live: live ?? true }]));
const entry = (projectPath: string, workId: string, status = 'active', sessions: string[] = [], rooms: string[] = []): WindowWorkEntry =>
  ({ projectPath, map: { work: { id: workId, status }, sessions: sessions.map(id => ({ id })), rooms: rooms.map(id => ({ id })) } }) as unknown as WindowWorkEntry;
const projects = (...rows: [string, BacklogSnapshot][]): BoardProject[] => boardProjects(slots(rows), null);

describe('board-model', () => {
  it('проекты доски — пути работ без архивных, без повторов', () => {
    const entries = [entry('/a', 'w-01'), entry('/a', 'w-02'), entry('/b', 'w-01', 'archived'), entry('/c', 'w-01', 'done')];
    expect(boardProjectPaths(entries)).toEqual(['/a', '/c']);
  });

  it('worktree и основная копия — один проект доски', () => {
    const result = boardProjects(slots([
      ['/repo/wt', snap('/repo/wt', [{ title: 'A' }], '/repo')],
      ['/repo', snap('/repo', [{ title: 'A' }], '/repo')],
    ]), null);
    expect(result.length).toBe(1);
    expect(result[0]!.projectPath).toBe('/repo');
    expect(result[0]!.key).toBe('/repo');
    expect([...result[0]!.paths]).toEqual(['/repo', '/repo/wt']);
    expect(result[0]!.title).toBe('repo');
  });

  it('Входящие — последними, слот без снимка пропускается', () => {
    const result = boardProjects(slots([['/z', snap('/z')], ['/inbox', snap('/inbox')], ['/a', snap('/a')], ['/none', null]]), '/inbox');
    expect(result.map(p => p.title)).toEqual(['a', 'z', S.board.noProject]);
    expect(result[2]!.inbox).toBe(true);
  });

  it('reviewCount считает Review всех проектов', () => {
    const list = projects(['/a', snap('/a', [{ state: 'review' }, {}])], ['/b', snap('/b', [{ state: 'review' }, { state: 'review' }])]);
    expect(reviewCount(list)).toBe(3);
  });

  it('cardKey — путь проекта и номер, без номера — позиция', () => {
    const list = projects(['/p', snap('/p', [{}, { id: null }])]);
    const project = list[0]!;
    expect(project.snapshot.items.map((item, index) => cardKey({ project, item, index }))).toEqual(['/p#b-001', '/p#@1']);
  });

  describe('findBacklogCard', () => {
    it('по номеру — там, где карточка стоит сейчас', () => {
      const list = projects(['/p', snap('/p', [{ id: 'b-009', title: 'New' }, { id: 'b-001', title: 'Old' }])]);
      const card = findBacklogCard(list, '/p', 'b-001', 0, 'Old');
      expect(card?.item.title).toBe('Old');
      expect(card?.index).toBe(1);
    });

    it('без номера — по месту, если там карточка с тем же заголовком', () => {
      const list = projects(['/p', snap('/p', [{ id: null, title: 'A' }, { id: null, title: 'B' }])]);
      const card = findBacklogCard(list, '/p', null, 1, 'B');
      expect(card?.item.title).toBe('B');
      expect(card?.index).toBe(1);
    });

    it('карточка без номера, список сдвинулся — не найдена', () => {
      // Была второй ('B'); пока тащили, перед ней встала другая карточка без номера.
      const list = projects(['/p', snap('/p', [{ id: null, title: 'A' }, { id: null, title: 'N' }, { id: null, title: 'B' }])]);
      expect(findBacklogCard(list, '/p', null, 1, 'B')).toBeNull();
      // Список стал короче места — тоже не найдена.
      expect(findBacklogCard(projects(['/p', snap('/p', [{ id: null, title: 'A' }])]), '/p', null, 1, 'B')).toBeNull();
    });

    it('не в Backlog и проекта нет — null', () => {
      const list = projects(['/p', snap('/p', [{ state: 'review' }])]);
      expect(findBacklogCard(list, '/p', 'b-001', 0, 'Item 1')).toBeNull();
      expect(findBacklogCard(list, '/other', 'b-001', 0, 'Item 1')).toBeNull();
    });
  });

  describe('resolveTaken', () => {
    const entries = [entry('/repo', 'w-01', 'active', ['s-02'], ['r-03']), entry('/repo/wt', 'w-05', 'active', ['s-01'])];
    const list = boardProjects(slots([['/repo', snap('/repo', [], '/repo')], ['/repo/wt', snap('/repo/wt', [], '/repo')]]), null);
    const project = list[0]!;

    it('сессия и комната', () => {
      const session = resolveTaken('w-01/s-02', project, entries);
      expect(session?.kind === 'session' && session.session.id).toBe('s-02');
      const room = resolveTaken('w-01/r-03', project, entries);
      expect(room?.kind === 'room' && room.room.id).toBe('r-03');
      expect(resolveTaken('w-01/s-99', project, entries)).toBeNull();
    });
    it('работа в worktree-пути группы', () => {
      const target = resolveTaken('w-05/s-01', project, entries);
      expect(target?.kind === 'session' && target.entry.projectPath).toBe('/repo/wt');
    });
    it('две работы с одним номером в группе — null', () => {
      expect(resolveTaken('w-01/s-02', project, [...entries, entry('/repo/wt', 'w-01', 'active', ['s-02'])])).toBeNull();
    });
    it('Входящие, мусор и пустой taken — null', () => {
      const inbox = boardProjects(slots([['/inbox', snap('/inbox')]]), '/inbox')[0]!;
      expect(resolveTaken('w-01/s-02', inbox, entries)).toBeNull();
      expect(resolveTaken('garbage', project, entries)).toBeNull();
      expect(resolveTaken(undefined, project, entries)).toBeNull();
    });
  });
});
