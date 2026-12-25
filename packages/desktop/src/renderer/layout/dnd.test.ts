/**
 * Кусок 2.6 (спека 5.4): чистые части перетаскивания — зона по точке,
 * `applyDrop`, разбор `onDragEnd` и `layoutCollision`. Тесты 1–5, 7, 9, 11
 * (часть про столкновения) и 14 брифа.
 */

import { describe, expect, it } from 'vitest';
import type { Active, ClientRect, DragEndEvent, DroppableContainer, Over } from '@dnd-kit/core';
import type { GroupNode, TabSpec, WorkLayout } from '../../shared/layout-types.js';
import {
  acceptsTerminal,
  cardDropFromDragEnd,
  applyDrop,
  centerOverlayOnCursor,
  dndId,
  dragItemOf,
  dropFromDragEnd,
  layoutCollision,
  sidebarDropFromDragEnd,
  zoneForPoint,
  type DragItem,
  type DragSourceData,
  type DropTargetData,
} from './dnd.js';
import { tabId } from './ids.js';
import { emptyLayout, groups, openTab, splitGroup, type GroupSizes } from './tree.js';

function term(sessionId: string): TabSpec {
  return { kind: 'terminal', id: tabId.terminal(sessionId), sessionId };
}

function groupById(layout: WorkLayout, id: string): GroupNode {
  const found = groups(layout).find((group) => group.id === id);
  if (found === undefined) throw new Error(`группа не найдена: ${id}`);
  return found;
}

/** Две группы рядом: слева s-1, s-2; справа s-3. */
function twoGroups(): { layout: WorkLayout; left: string; right: string } {
  let layout = openTab(openTab(emptyLayout(), term('s-1')), term('s-2'));
  const left = layout.activeGroupId;
  const result = splitGroup(layout, left, 'row', term('s-3'));
  if (result.error !== null) throw new Error(result.error);
  layout = result.layout;
  return { layout, left, right: layout.activeGroupId };
}

/** `n` групп по одной вкладке. */
function nGroups(n: number): WorkLayout {
  let layout = openTab(emptyLayout(), term('g-0'));
  for (let i = 1; i < n; i += 1) {
    const result = splitGroup(
      layout,
      layout.activeGroupId,
      i % 2 === 0 ? 'column' : 'row',
      term(`g-${i}`),
    );
    if (result.error !== null) throw new Error(result.error);
    layout = result.layout;
  }
  return layout;
}

const BIG: GroupSizes = new Proxy({}, { get: () => ({ width: 2000, height: 2000 }) }) as GroupSizes;

describe('zoneForPoint (тест 1)', () => {
  const body = { left: 100, top: 50, width: 1000, height: 400 };

  it('точка в центре — center', () => {
    expect(zoneForPoint({ x: 600, y: 250 }, body, 'g-a')).toEqual({
      kind: 'center',
      groupId: 'g-a',
    });
  });

  it('x на 24% ширины — край left, на 26% — center', () => {
    expect(zoneForPoint({ x: 100 + 240, y: 250 }, body, 'g-a')).toEqual({
      kind: 'edge',
      groupId: 'g-a',
      edge: 'left',
    });
    expect(zoneForPoint({ x: 100 + 260, y: 250 }, body, 'g-a')).toEqual({
      kind: 'center',
      groupId: 'g-a',
    });
    expect(zoneForPoint({ x: 100 + 740, y: 250 }, body, 'g-a')).toEqual({
      kind: 'center',
      groupId: 'g-a',
    });
    expect(zoneForPoint({ x: 100 + 770, y: 250 }, body, 'g-a')).toEqual({
      kind: 'edge',
      groupId: 'g-a',
      edge: 'right',
    });
  });

  it('y у верха и низа — top и bottom', () => {
    expect(zoneForPoint({ x: 600, y: 50 + 90 }, body, 'g-a')).toEqual({
      kind: 'edge',
      groupId: 'g-a',
      edge: 'top',
    });
    expect(zoneForPoint({ x: 600, y: 50 + 310 }, body, 'g-a')).toEqual({
      kind: 'edge',
      groupId: 'g-a',
      edge: 'bottom',
    });
  });

  it('угол (5%, 5%) — ближайшая сторона в пикселях', () => {
    // 5% ширины 1000 = 50 px до левого края, 5% высоты 400 = 20 px до верхнего.
    expect(zoneForPoint({ x: 100 + 50, y: 50 + 20 }, body, 'g-a')).toEqual({
      kind: 'edge',
      groupId: 'g-a',
      edge: 'top',
    });
    // Высокое тело: теперь ближе левый край.
    const tall = { left: 0, top: 0, width: 400, height: 1000 };
    expect(zoneForPoint({ x: 20, y: 50 }, tall, 'g-a')).toEqual({
      kind: 'edge',
      groupId: 'g-a',
      edge: 'left',
    });
    // Правый нижний угол.
    expect(zoneForPoint({ x: 380, y: 950 }, tall, 'g-a')).toEqual({
      kind: 'edge',
      groupId: 'g-a',
      edge: 'right',
    });
  });
});

describe('applyDrop — вкладки (тесты 2, 3)', () => {
  it('тест 2: вкладка в строку другой группы на индекс 0 — первая там', () => {
    const { layout, left, right } = twoGroups();
    const result = applyDrop(
      layout,
      { kind: 'tab', tabId: 'terminal:s-1' },
      { kind: 'strip', groupId: right, index: 0 },
      BIG,
    );
    expect(result.error).toBeNull();
    expect(groupById(result.layout, right).tabs.map((tab) => tab.id)).toEqual([
      'terminal:s-1',
      'terminal:s-3',
    ]);
    expect(groupById(result.layout, left).tabs.map((tab) => tab.id)).toEqual(['terminal:s-2']);
  });

  it('индекс строки — место вставки: вправо в своей группе встаёт перед вкладкой цели', () => {
    const layout = openTab(openTab(openTab(emptyLayout(), term('a')), term('b')), term('c'));
    const groupId = layout.activeGroupId;
    // Место 2 — между b и c: a уходит туда, итог b, a, c.
    const result = applyDrop(
      layout,
      { kind: 'tab', tabId: 'terminal:a' },
      { kind: 'strip', groupId, index: 2 },
      BIG,
    );
    expect(groupById(result.layout, groupId).tabs.map((tab) => tab.id)).toEqual([
      'terminal:b',
      'terminal:a',
      'terminal:c',
    ]);
    // Место 0 для c — в начало.
    const back = applyDrop(
      layout,
      { kind: 'tab', tabId: 'terminal:c' },
      { kind: 'strip', groupId, index: 0 },
      BIG,
    );
    expect(groupById(back.layout, groupId).tabs.map((tab) => tab.id)).toEqual([
      'terminal:c',
      'terminal:a',
      'terminal:b',
    ]);
  });

  it('вкладка в центр тела — последней в группе', () => {
    const { layout, right } = twoGroups();
    const result = applyDrop(
      layout,
      { kind: 'tab', tabId: 'terminal:s-1' },
      { kind: 'center', groupId: right },
      BIG,
    );
    expect(groupById(result.layout, right).tabs.map((tab) => tab.id)).toEqual([
      'terminal:s-3',
      'terminal:s-1',
    ]);
  });

  it('тест 3: вкладка к правому краю — сплит row, новая группа второй', () => {
    const layout = openTab(openTab(emptyLayout(), term('a')), term('b'));
    const groupId = layout.activeGroupId;
    const result = applyDrop(
      layout,
      { kind: 'tab', tabId: 'terminal:b' },
      { kind: 'edge', groupId, edge: 'right' },
      BIG,
    );
    expect(result.error).toBeNull();
    const root = result.layout.root;
    if (root.type !== 'split') throw new Error('ожидался сплит');
    expect(root.direction).toBe('row');
    expect(root.children[0].id).toBe(groupId);
    const second = root.children[1];
    if (second.type !== 'group') throw new Error('ожидалась группа');
    expect(second.tabs.map((tab) => tab.id)).toEqual(['terminal:b']);
    expect(result.layout.activeGroupId).toBe(second.id);
  });
});

describe('applyDrop — сессии (тесты 4, 5, 14)', () => {
  it('тест 4: сессия в центр — вкладка терминала создана в группе; уже открытая в другой группе переносится', () => {
    const { layout, left, right } = twoGroups();
    const opened = applyDrop(
      layout,
      { kind: 'session', sessionId: 's-9' },
      { kind: 'center', groupId: right },
      BIG,
    );
    expect(opened.error).toBeNull();
    expect(groupById(opened.layout, right).tabs.map((tab) => tab.id)).toEqual([
      'terminal:s-3',
      'terminal:s-9',
    ]);
    expect(groupById(opened.layout, right).activeTabId).toBe('terminal:s-9');

    const moved = applyDrop(
      layout,
      { kind: 'session', sessionId: 's-1' },
      { kind: 'center', groupId: right },
      BIG,
    );
    expect(groupById(moved.layout, right).tabs.map((tab) => tab.id)).toEqual([
      'terminal:s-3',
      'terminal:s-1',
    ]);
    expect(groupById(moved.layout, left).tabs.map((tab) => tab.id)).toEqual(['terminal:s-2']);
  });

  it('сессия в строку — на место', () => {
    const { layout, right } = twoGroups();
    const result = applyDrop(
      layout,
      { kind: 'session', sessionId: 's-9' },
      { kind: 'strip', groupId: right, index: 0 },
      BIG,
    );
    expect(groupById(result.layout, right).tabs.map((tab) => tab.id)).toEqual([
      'terminal:s-9',
      'terminal:s-3',
    ]);
  });

  it('тест 5: к краю при 8 группах — too-many-groups', () => {
    const layout = nGroups(8);
    const target = groups(layout)[0]!.id;
    const tab = applyDrop(
      layout,
      { kind: 'tab', tabId: 'terminal:g-3' },
      { kind: 'edge', groupId: target, edge: 'right' },
      BIG,
    );
    // Исходная группа g-3 пустеет и исчезает — число групп не растёт.
    expect(tab.error).toBeNull();
    const session = applyDrop(
      layout,
      { kind: 'session', sessionId: 'new' },
      { kind: 'edge', groupId: target, edge: 'right' },
      BIG,
    );
    expect(session.error).toBe('too-many-groups');
    expect(session.layout).toBe(layout);
  });

  it('тест 14: сессия к левому краю — слева новая группа с её терминалом и она активна; при 8 группах отказ той же ссылкой', () => {
    const { layout, right } = twoGroups();
    const result = applyDrop(
      layout,
      { kind: 'session', sessionId: 's-9' },
      { kind: 'edge', groupId: right, edge: 'left' },
      BIG,
    );
    expect(result.error).toBeNull();
    const all = groups(result.layout);
    expect(all).toHaveLength(3);
    const index = all.findIndex((group) => group.id === right);
    const newGroup = all[index - 1]!;
    expect(newGroup.tabs.map((tab) => tab.id)).toEqual(['terminal:s-9']);
    expect(result.layout.activeGroupId).toBe(newGroup.id);
    // Активная вкладка цели — прежняя.
    expect(groupById(result.layout, right).activeTabId).toBe('terminal:s-3');
    expect(groupById(result.layout, right).tabs.map((tab) => tab.id)).toEqual(['terminal:s-3']);

    const full = nGroups(8);
    const target = groups(full)[2]!;
    const refused = applyDrop(
      full,
      { kind: 'session', sessionId: 's-9' },
      { kind: 'edge', groupId: target.id, edge: 'left' },
      BIG,
    );
    expect(refused.error).toBe('too-many-groups');
    expect(refused.layout).toBe(full);
    expect(groupById(refused.layout, target.id).activeTabId).toBe(target.activeTabId);
  });

  it('уже открытая сессия к краю — сразу moveTab', () => {
    const { layout, left, right } = twoGroups();
    const result = applyDrop(
      layout,
      { kind: 'session', sessionId: 's-1' },
      { kind: 'edge', groupId: right, edge: 'bottom' },
      BIG,
    );
    expect(result.error).toBeNull();
    expect(groupById(result.layout, left).tabs.map((tab) => tab.id)).toEqual(['terminal:s-2']);
    expect(groupById(result.layout, result.layout.activeGroupId).tabs.map((tab) => tab.id)).toEqual(
      ['terminal:s-1'],
    );
  });

  it('too-small от moveTab второй операции — прежняя раскладка', () => {
    const { layout, right } = twoGroups();
    const small: GroupSizes = { [right]: { width: 300, height: 300 } };
    const result = applyDrop(
      layout,
      { kind: 'session', sessionId: 's-9' },
      { kind: 'edge', groupId: right, edge: 'left' },
      small,
    );
    expect(result.error).toBe('too-small');
    expect(result.layout).toBe(layout);
  });
});

describe('acceptsTerminal', () => {
  it('терминал не принимает ни вкладку, ни сессию; файл — принимает (7.2)', () => {
    expect(acceptsTerminal({ kind: 'tab', tabId: 'mail' })).toBe(false);
    expect(acceptsTerminal({ kind: 'session', sessionId: 's-1' })).toBe(false);
    expect(acceptsTerminal(FILE)).toBe(true);
  });
});

const FILE: DragItem = { kind: 'file', root: { workKey: '/p w-01', spec: { kind: 'worktree', sessionId: 's-02' } }, path: 'src/a.ts' };
const FILE_TAB: TabSpec = { kind: 'file', id: 'file:w:s-02:src/a.ts', root: { kind: 'worktree', sessionId: 's-02' }, path: 'src/a.ts' };

describe('файл из «Файлов» (кусок 7.2)', () => {
  it('dndId.file — с ключом корня; dragItemOf узнаёт файл и отбрасывает неполный', () => {
    expect(dndId.file('/p w-01 project', 'a.ts')).not.toBe(dndId.file('/p w-02 project', 'a.ts'));
    expect(dragItemOf({ item: FILE })).toEqual(FILE);
    expect(dragItemOf({ item: { kind: 'file', path: 'a.ts' } })).toBeNull();
  });

  it('в центр — вкладка файла последней в группе; уже открытая — переносится', () => {
    const { layout, left, right } = twoGroups();
    const opened = applyDrop(layout, FILE, { kind: 'center', groupId: left }, BIG);
    expect(opened.error).toBeNull();
    expect(groupById(opened.layout, left).tabs.map((tab) => tab.id)).toEqual([tabId.terminal('s-1'), tabId.terminal('s-2'), FILE_TAB.id]);
    expect(groupById(opened.layout, left).tabs[2]).toEqual(FILE_TAB);
    const moved = applyDrop(opened.layout, FILE, { kind: 'strip', groupId: right, index: 0 }, BIG);
    expect(groupById(moved.layout, right).tabs.map((tab) => tab.id)).toEqual([FILE_TAB.id, tabId.terminal('s-3')]);
    expect(groupById(moved.layout, left).tabs.map((tab) => tab.id)).not.toContain(FILE_TAB.id);
  });

  it('над терминалом файл берёт терминал; accepts без pty.send — тело группы', () => {
    const body = container(dndId.body('A', 'g-a'), { workKey: 'A', kind: 'body', groupId: 'g-a' });
    const surface = container(dndId.terminal('A', 'terminal:s-1'), { workKey: 'A', kind: 'terminal', sessionId: 's-1' });
    const rects = { [body.id]: RECT, [surface.id]: RECT };
    expect(collide('A', FILE, [body, surface], rects, { x: 500, y: 200 })[0]?.id).toBe(surface.id);
    expect(collide('A', FILE, [body, surface], rects, { x: 500, y: 200 }, () => false)[0]?.id).toBe(body.id);
  });

  it('к краю — новый сплит с вкладкой файла', () => {
    const { layout, right } = twoGroups();
    const result = applyDrop(layout, FILE, { kind: 'edge', groupId: right, edge: 'bottom' }, BIG);
    expect(result.error).toBeNull();
    expect(groups(result.layout)).toHaveLength(3);
    expect(groupById(result.layout, result.layout.activeGroupId).tabs).toEqual([FILE_TAB]);
  });
});

const RECT: ClientRect = { left: 0, top: 0, width: 1000, height: 400, right: 1000, bottom: 400 };

function activeOf(item: DragItem): Active {
  const data: DragSourceData = { item };
  return {
    id: 'drag',
    data: { current: data },
    rect: { current: { initial: null, translated: null } },
  } as Active;
}

function overOf(data: DropTargetData, rect: ClientRect = RECT): Over {
  return { id: 'over', rect, disabled: false, data: { current: data } } as Over;
}

function endEvent(
  item: DragItem,
  over: Over | null,
  point: { x: number; y: number },
): DragEndEvent {
  return {
    active: activeOf(item),
    over,
    delta: { x: point.x - 10, y: point.y - 10 },
    activatorEvent: new MouseEvent('pointerdown', { clientX: 10, clientY: 10 }),
    collisions: null,
  } as DragEndEvent;
}

describe('dropFromDragEnd (тест 7)', () => {
  it('active строки сессии и over края тела — session и edge', () => {
    const drop = dropFromDragEnd(
      endEvent(
        { kind: 'session', sessionId: 's-1' },
        overOf({ workKey: 'A', kind: 'body', groupId: 'g-a' }),
        { x: 990, y: 200 },
      ),
    );
    expect(drop).toEqual({
      item: { kind: 'session', sessionId: 's-1' },
      zone: { kind: 'edge', groupId: 'g-a', edge: 'right' },
    });
  });

  it('over: null — null', () => {
    expect(
      dropFromDragEnd(endEvent({ kind: 'session', sessionId: 's-1' }, null, { x: 5, y: 5 })),
    ).toBeNull();
  });

  it('вкладка строки: правая половина — место после неё, левая — перед', () => {
    const tabRect: ClientRect = {
      left: 100,
      top: 0,
      width: 100,
      height: 32,
      right: 200,
      bottom: 32,
    };
    const data = {
      workKey: 'A',
      kind: 'strip',
      groupId: 'g-a',
      index: 3,
      item: { kind: 'tab', tabId: 'mail' },
    } as DropTargetData;
    const right = dropFromDragEnd(
      endEvent({ kind: 'tab', tabId: 'x' }, overOf(data, tabRect), { x: 170, y: 10 }),
    );
    expect(right?.zone).toEqual({ kind: 'strip', groupId: 'g-a', index: 4 });
    const left = dropFromDragEnd(
      endEvent({ kind: 'tab', tabId: 'x' }, overOf(data, tabRect), { x: 120, y: 10 }),
    );
    expect(left?.zone).toEqual({ kind: 'strip', groupId: 'g-a', index: 3 });
  });

  it('хвост строки — индекс как есть', () => {
    const drop = dropFromDragEnd(
      endEvent(
        { kind: 'tab', tabId: 'x' },
        overOf({ workKey: 'A', kind: 'strip', groupId: 'g-a', index: 2 }),
        { x: 990, y: 10 },
      ),
    );
    expect(drop?.zone).toEqual({ kind: 'strip', groupId: 'g-a', index: 2 });
  });

  it('тест 10 (часть): over поверхности терминала — zone terminal с sessionId', () => {
    const drop = dropFromDragEnd(
      endEvent(
        { kind: 'tab', tabId: 'x' },
        overOf({ workKey: 'A', kind: 'terminal', sessionId: 's-7' }),
        { x: 500, y: 200 },
      ),
    );
    expect(drop?.zone).toEqual({ kind: 'terminal', sessionId: 's-7' });
  });

  it('active без предмета — null', () => {
    const event = endEvent(
      { kind: 'tab', tabId: 'x' },
      overOf({ workKey: 'A', kind: 'body', groupId: 'g' }),
      { x: 5, y: 5 },
    );
    const bare = {
      ...event,
      active: { ...event.active, data: { current: undefined } },
    } as DragEndEvent;
    expect(dropFromDragEnd(bare)).toBeNull();
  });
});

function container(id: string, data: DropTargetData, disabled = false): DroppableContainer {
  return {
    id,
    key: id,
    data: { current: data },
    disabled,
    node: { current: null },
    rect: { current: null },
  } as DroppableContainer;
}

function collide(
  activeWorkKey: string | null,
  item: DragItem,
  containers: DroppableContainer[],
  rects: Record<string, ClientRect>,
  point: { x: number; y: number },
  accepts?: (item: DragItem) => boolean,
) {
  const detect =
    accepts === undefined
      ? layoutCollision(activeWorkKey)
      : layoutCollision(activeWorkKey, accepts);
  return detect({
    active: activeOf(item),
    collisionRect: { ...RECT, width: 10, height: 10, right: 10, bottom: 10 },
    droppableRects: new Map(Object.entries(rects)),
    droppableContainers: containers,
    pointerCoordinates: point,
  });
}

describe('layoutCollision (тесты 9, 11)', () => {
  const body = container(dndId.body('A', 'g-a'), { workKey: 'A', kind: 'body', groupId: 'g-a' });
  const surface = container(dndId.terminal('A', 'terminal:s-1'), {
    workKey: 'A',
    kind: 'terminal',
    sessionId: 's-1',
  });
  const rects = { [body.id]: RECT, [surface.id]: RECT };

  it('тест 9: над поверхностью в центре тела вкладка и сессия видят тело, принимаемый предмет — терминал', () => {
    for (const item of [
      { kind: 'tab', tabId: 'mail' },
      { kind: 'session', sessionId: 's-2' },
    ] as DragItem[]) {
      const hits = collide('A', item, [surface, body], rects, { x: 500, y: 200 });
      expect(hits[0]?.id).toBe(body.id);
      const data = hits[0]?.data?.droppableContainer.data.current as DropTargetData;
      expect(data.kind).toBe('body');
      expect(zoneForPoint({ x: 500, y: 200 }, RECT, 'g-a')).toEqual({
        kind: 'center',
        groupId: 'g-a',
      });
    }
    const fake = { kind: 'file', path: '/tmp/x' } as unknown as DragItem;
    const hits = collide('A', fake, [body, surface], rects, { x: 500, y: 200 }, () => true);
    expect(hits[0]?.id).toBe(surface.id);
    expect(hits[0]?.data?.droppableContainer.data.current).toEqual({
      workKey: 'A',
      kind: 'terminal',
      sessionId: 's-1',
    });
  });

  it('тест 11: тела работ A и B на одном прямоугольнике — layoutCollision(A) отдаёт тело A', () => {
    const bodyB = container(dndId.body('B', 'g-b'), { workKey: 'B', kind: 'body', groupId: 'g-b' });
    const both = { [body.id]: RECT, [bodyB.id]: RECT };
    expect(
      collide('A', { kind: 'tab', tabId: 'mail' }, [bodyB, body], both, { x: 500, y: 200 }).map(
        (hit) => hit.id,
      ),
    ).toEqual([body.id]);
    expect(
      collide('B', { kind: 'tab', tabId: 'mail' }, [bodyB, body], both, { x: 500, y: 200 }).map(
        (hit) => hit.id,
      ),
    ).toEqual([bodyB.id]);
    expect(
      collide(null, { kind: 'tab', tabId: 'mail' }, [bodyB, body], both, { x: 500, y: 200 }),
    ).toEqual([]);
  });

  it('вкладка строки важнее хвоста строки; вне прямоугольников — пусто', () => {
    const tail = container(dndId.strip('A', 'g-a'), {
      workKey: 'A',
      kind: 'strip',
      groupId: 'g-a',
      index: 2,
    });
    const tab = container(dndId.tab('A', 'mail'), {
      workKey: 'A',
      kind: 'strip',
      groupId: 'g-a',
      index: 0,
    });
    const stripRects = {
      [tail.id]: { left: 0, top: 0, width: 600, height: 32, right: 600, bottom: 32 },
      [tab.id]: { left: 0, top: 0, width: 100, height: 32, right: 100, bottom: 32 },
    };
    expect(
      collide('A', { kind: 'tab', tabId: 'x' }, [tail, tab], stripRects, { x: 50, y: 10 })[0]?.id,
    ).toBe(tab.id);
    expect(
      collide('A', { kind: 'tab', tabId: 'x' }, [tail, tab], stripRects, { x: 300, y: 10 })[0]?.id,
    ).toBe(tail.id);
    expect(
      collide('A', { kind: 'tab', tabId: 'x' }, [tail, tab], stripRects, { x: 300, y: 100 }),
    ).toEqual([]);
  });

  it('выключенные контейнеры пропускаются', () => {
    const off = container(
      dndId.terminal('A', 'terminal:s-2'),
      { workKey: 'A', kind: 'terminal', sessionId: 's-2' },
      true,
    );
    const hits = collide(
      'A',
      { kind: 'file' } as unknown as DragItem,
      [off, surface, body],
      { ...rects, [off.id]: RECT },
      { x: 500, y: 200 },
      () => true,
    );
    expect(hits[0]?.id).toBe(surface.id);
  });
});

describe('строки сайдбара — цели броска сессии (кусок 7, спека окна 2026-09-29, 2.5)', () => {
  const sessionRow = container(dndId.sessionRow('A', 's-2'), { workKey: 'A', kind: 'session-row', sessionId: 's-2' });
  const roomRow = container(dndId.roomRow('A', 'r-1'), { workKey: 'A', kind: 'room-row', roomId: 'r-1' });
  const foreignRow = container(dndId.roomRow('B', 'r-1'), { workKey: 'B', kind: 'room-row', roomId: 'r-1' });
  const body = container(dndId.body('A', 'g-a'), { workKey: 'A', kind: 'body', groupId: 'g-a' });
  const SIDE: ClientRect = { left: 0, top: 100, width: 288, height: 26, right: 288, bottom: 126 };
  const ROOM: ClientRect = { left: 0, top: 140, width: 288, height: 90, right: 288, bottom: 230 };
  // Сайдбар — слева от центра, их прямоугольники не пересекаются, как в окне.
  const CENTER: ClientRect = { left: 300, top: 0, width: 700, height: 400, right: 1000, bottom: 400 };
  const rects = { [sessionRow.id]: SIDE, [roomRow.id]: ROOM, [foreignRow.id]: ROOM, [body.id]: CENTER };
  const session: DragItem = { kind: 'session', sessionId: 's-1' };

  it('сессия над строкой сессии видит её, над строкой комнаты — комнату', () => {
    const over = collide('A', session, [body, sessionRow, roomRow], rects, { x: 100, y: 110 });
    expect(over.map((hit) => hit.id)).toEqual([sessionRow.id]);
    const room = collide('A', session, [body, sessionRow, roomRow], rects, { x: 100, y: 200 });
    expect(room.map((hit) => hit.id)).toEqual([roomRow.id]);
    expect(room[0]?.data?.droppableContainer.data.current).toEqual({ workKey: 'A', kind: 'room-row', roomId: 'r-1' });
  });

  it('вкладка и файл строки сайдбара не видят: им там бросать нечего', () => {
    for (const item of [{ kind: 'tab', tabId: 'mail' }, { kind: 'file', path: '/tmp/x' }] as DragItem[]) {
      expect(collide('A', item, [sessionRow, roomRow], rects, { x: 100, y: 110 }, () => true)).toEqual([]);
      expect(collide('A', item, [sessionRow, roomRow], rects, { x: 100, y: 200 }, () => true)).toEqual([]);
    }
  });

  it('строка чужой работы — не цель (чужая работа — отказ), выключенная — тоже', () => {
    expect(collide('A', session, [foreignRow], rects, { x: 100, y: 200 })).toEqual([]);
    expect(collide('B', session, [roomRow], rects, { x: 100, y: 200 })).toEqual([]);
    const off = container(dndId.roomRow('A', 'r-1'), { workKey: 'A', kind: 'room-row', roomId: 'r-1' }, true);
    expect(collide('A', session, [off], rects, { x: 100, y: 200 })).toEqual([]);
  });

  it('вне прямоугольников строк — пусто', () => {
    expect(collide('A', session, [sessionRow, roomRow], rects, { x: 100, y: 500 })).toEqual([]);
  });

  it('id строк несут ключ работы: одна и та же комната или сессия двух работ — разные цели', () => {
    expect(dndId.roomRow('A', 'r-1')).not.toBe(dndId.roomRow('B', 'r-1'));
    expect(dndId.sessionRow('A', 's-1')).not.toBe(dndId.sessionRow('B', 's-1'));
    expect(dndId.sessionRow('A', 's-1')).not.toBe(dndId.session('A', 's-1'));
    expect(dndId.roomRow('A', 'x')).not.toBe(dndId.sessionRow('A', 'x'));
  });
});

describe('sidebarDropFromDragEnd — бросок сессии на строку сайдбара (кусок 7)', () => {
  it('на строку сессии — сессия, цель и работа цели', () => {
    const drop = sidebarDropFromDragEnd(
      endEvent({ kind: 'session', sessionId: 's-1' }, overOf({ workKey: 'A', kind: 'session-row', sessionId: 's-2' }), { x: 100, y: 110 }),
    );
    expect(drop).toEqual({ workKey: 'A', sessionId: 's-1', target: { kind: 'session-row', sessionId: 's-2' } });
  });

  it('на строку комнаты — комната', () => {
    const drop = sidebarDropFromDragEnd(
      endEvent({ kind: 'session', sessionId: 's-1' }, overOf({ workKey: 'A', kind: 'room-row', roomId: 'r-3' }), { x: 100, y: 200 }),
    );
    expect(drop).toEqual({ workKey: 'A', sessionId: 's-1', target: { kind: 'room-row', roomId: 'r-3' } });
  });

  it('вкладка и файл, тело группы, полосу вкладок, мимо целей — не бросок на сайдбар', () => {
    const target = overOf({ workKey: 'A', kind: 'room-row', roomId: 'r-3' });
    expect(sidebarDropFromDragEnd(endEvent({ kind: 'tab', tabId: 'x' }, target, { x: 5, y: 5 }))).toBeNull();
    expect(sidebarDropFromDragEnd(endEvent({ kind: 'file' } as unknown as DragItem, target, { x: 5, y: 5 }))).toBeNull();
    expect(
      sidebarDropFromDragEnd(endEvent({ kind: 'session', sessionId: 's-1' }, overOf({ workKey: 'A', kind: 'body', groupId: 'g' }), { x: 5, y: 5 })),
    ).toBeNull();
    expect(
      sidebarDropFromDragEnd(endEvent({ kind: 'session', sessionId: 's-1' }, overOf({ workKey: 'A', kind: 'strip', groupId: 'g', index: 0 }), { x: 5, y: 5 })),
    ).toBeNull();
    expect(sidebarDropFromDragEnd(endEvent({ kind: 'session', sessionId: 's-1' }, null, { x: 5, y: 5 }))).toBeNull();
  });

  it('dropFromDragEnd такой бросок в раскладку не берёт: раскладка не меняется', () => {
    for (const data of [
      { workKey: 'A', kind: 'session-row', sessionId: 's-2' },
      { workKey: 'A', kind: 'room-row', roomId: 'r-3' },
    ] as DropTargetData[]) {
      expect(dropFromDragEnd(endEvent({ kind: 'session', sessionId: 's-1' }, overOf(data), { x: 5, y: 5 }))).toBeNull();
    }
  });
});

describe('оверлей под указателем (раунд исправлений 1, ревью B)', () => {
  // Обёртка `DragOverlay` стоит на прямоугольнике исходного узла и сдвигается
  // на `transform`: центр обёртки = левый-верхний угол источника + сдвиг + половина размера.
  type Args = Parameters<typeof centerOverlayOnCursor>[0];
  const source: ClientRect = { left: 146, top: 90, width: 271, height: 24, right: 417, bottom: 114 };
  function args(over: Partial<Args>): Args {
    return {
      activatorEvent: { clientX: 243.5, clientY: 101 } as unknown as Event,
      active: null,
      activeNodeRect: source,
      draggingNodeRect: source,
      containerNodeRect: null,
      over: null,
      overlayNodeRect: source,
      scrollableAncestors: [],
      scrollableAncestorRects: [],
      transform: { x: 0, y: 0, scaleX: 1, scaleY: 1 },
      windowRect: null,
      ...over,
    };
  }

  it('центр оверлея совпадает с указателем при любом сдвиге (строка схвачена не за центр)', () => {
    for (const delta of [
      { x: 0, y: 0 },
      { x: 456.5, y: 30 },
      { x: 1056.5, y: -60 },
    ]) {
      const result = centerOverlayOnCursor(args({ transform: { ...delta, scaleX: 1, scaleY: 1 } }));
      const pointer = { x: 243.5 + delta.x, y: 101 + delta.y };
      expect(source.left + result.x + source.width / 2).toBe(pointer.x);
      expect(source.top + result.y + source.height / 2).toBe(pointer.y);
      expect(result.scaleX).toBe(1);
      expect(result.scaleY).toBe(1);
    }
  });

  it('вкладка схвачена на 75% ширины — центр тоже под указателем', () => {
    const tab: ClientRect = { left: 1098, top: 4, width: 125, height: 28, right: 1223, bottom: 32 };
    const result = centerOverlayOnCursor(
      args({
        activatorEvent: { clientX: 1191.75, clientY: 18 } as unknown as Event,
        activeNodeRect: tab,
        draggingNodeRect: tab,
        transform: { x: -291.75, y: 400, scaleX: 1, scaleY: 1 },
      }),
    );
    expect(tab.left + result.x + tab.width / 2).toBe(900);
    expect(tab.top + result.y + tab.height / 2).toBe(418);
  });

  it('без события или прямоугольника источника — сдвиг как есть', () => {
    const transform = { x: 7, y: 9, scaleX: 1, scaleY: 1 };
    expect(centerOverlayOnCursor(args({ activatorEvent: null, transform }))).toEqual(transform);
    expect(centerOverlayOnCursor(args({ activeNodeRect: null, transform }))).toEqual(transform);
  });
});

describe('карточка доски (задача 8)', () => {
  const card: DragItem = { kind: 'card', projectPath: '/p', id: 'b-001', index: 0, title: 'Task' };
  const sessionRow = container(dndId.sessionRow('B', 's-2'), { workKey: 'B', kind: 'session-row', sessionId: 's-2' });
  const feed = container(dndId.feed('A', 'r-1'), { workKey: 'A', kind: 'feed', roomId: 'r-1' });
  const body = container(dndId.body('A', 'g-a'), { workKey: 'A', kind: 'body', groupId: 'g-a' });
  const SIDE: ClientRect = { left: 0, top: 100, width: 288, height: 26, right: 288, bottom: 126 };
  const FEED: ClientRect = { left: 300, top: 50, width: 400, height: 300, right: 700, bottom: 350 };
  const rects = { [sessionRow.id]: SIDE, [feed.id]: FEED, [body.id]: RECT };

  it('card — DragItem: dragItemOf читает его, а без projectPath или заголовка — нет', () => {
    expect(dragItemOf({ item: card })).toEqual(card);
    expect(dragItemOf({ item: { kind: 'card', id: 'b-001', index: 0, title: 'Task' } })).toBeNull();
    expect(dragItemOf({ item: { kind: 'card', projectPath: '/p', id: 'b-001', index: 0 } })).toBeNull();
    // Карточка без номера — это `id: null`, а не отсутствие поля.
    expect(dragItemOf({ item: { kind: 'card', projectPath: '/p', id: null, index: 2, title: 'Task' } })).not.toBeNull();
  });

  it('card не меняет раскладку', () => {
    const { layout, left } = twoGroups();
    const result = applyDrop(layout, card, { kind: 'center', groupId: left }, BIG);
    expect(result.error).toBeNull();
    expect(result.layout).toBe(layout);
  });

  it('card принимает терминал', () => {
    expect(acceptsTerminal(card)).toBe(true);
  });

  it('card видит строку сайдбара чужой работы и ленту активной, но не тело группы', () => {
    expect(collide('A', card, [body, sessionRow], rects, { x: 100, y: 110 }).map((hit) => hit.id)).toEqual([sessionRow.id]);
    expect(collide('A', card, [body, feed], rects, { x: 400, y: 100 }).map((hit) => hit.id)).toEqual([feed.id]);
    expect(collide('A', card, [body], rects, { x: 500, y: 200 })).toEqual([]);
  });

  it('ленту сессия и вкладка не видят', () => {
    expect(collide('A', { kind: 'session', sessionId: 's-1' }, [feed], rects, { x: 400, y: 100 })).toEqual([]);
    expect(collide('A', { kind: 'tab', tabId: 'mail' }, [feed], rects, { x: 400, y: 100 })).toEqual([]);
  });

  it('cardDropFromDragEnd разбирает строку, ленту, терминал; dropFromDragEnd карточку в раскладку не берёт', () => {
    const row = cardDropFromDragEnd(endEvent(card, overOf({ workKey: 'B', kind: 'session-row', sessionId: 's-2' }), { x: 1, y: 1 }));
    expect(row).toEqual({ workKey: 'B', card, target: { kind: 'session-row', sessionId: 's-2' } });
    const room = cardDropFromDragEnd(endEvent(card, overOf({ workKey: 'A', kind: 'feed', roomId: 'r-1' }), { x: 1, y: 1 }));
    expect(room?.target).toEqual({ kind: 'feed', roomId: 'r-1' });
    const chat = cardDropFromDragEnd(endEvent(card, overOf({ workKey: 'A', kind: 'feed', sessionId: 's-1' }), { x: 1, y: 1 }));
    expect(chat?.target).toEqual({ kind: 'feed', sessionId: 's-1' });
    const term = cardDropFromDragEnd(endEvent(card, overOf({ workKey: 'A', kind: 'terminal', sessionId: 's-1' }), { x: 1, y: 1 }));
    expect(term?.target).toEqual({ kind: 'terminal', sessionId: 's-1' });
    expect(cardDropFromDragEnd(endEvent(card, overOf({ workKey: 'A', kind: 'body', groupId: 'g' }), { x: 1, y: 1 }))).toBeNull();
    expect(cardDropFromDragEnd(endEvent({ kind: 'session', sessionId: 's-1' }, overOf({ workKey: 'A', kind: 'feed', roomId: 'r-1' }), { x: 1, y: 1 }))).toBeNull();
    for (const data of [
      { workKey: 'A', kind: 'feed', roomId: 'r-1' },
      { workKey: 'A', kind: 'terminal', sessionId: 's-1' },
      { workKey: 'A', kind: 'body', groupId: 'g' },
    ] as DropTargetData[]) {
      expect(dropFromDragEnd(endEvent(card, overOf(data), { x: 1, y: 1 }))).toBeNull();
    }
  });
});

describe('поле ввода — цель броска карточки (задача 9)', () => {
  const card: DragItem = { kind: 'card', projectPath: '/p', id: 'b-001', index: 0, title: 'Task' };
  const feed = container(dndId.feed('A', 'r-1'), { workKey: 'A', kind: 'feed', roomId: 'r-1' });
  const composer = container(dndId.composer('A', 'r-1'), { workKey: 'A', kind: 'composer', roomId: 'r-1' });
  const otherWork = container(dndId.composer('B', 'r-1'), { workKey: 'B', kind: 'composer', roomId: 'r-1' });
  const FEED: ClientRect = { left: 300, top: 50, width: 400, height: 300, right: 700, bottom: 350 };
  const COMPOSER: ClientRect = { left: 300, top: 300, width: 400, height: 50, right: 700, bottom: 350 };
  const rects = { [feed.id]: FEED, [composer.id]: COMPOSER, [otherWork.id]: COMPOSER };

  it('поле меньше ленты и выигрывает у неё; вне поля остаётся лента', () => {
    expect(collide('A', card, [feed, composer], rects, { x: 400, y: 320 }).map((hit) => hit.id)).toEqual([composer.id, feed.id]);
    expect(collide('A', card, [feed, composer], rects, { x: 400, y: 100 }).map((hit) => hit.id)).toEqual([feed.id]);
  });

  it('поле видит только карточка и только активной работы', () => {
    expect(collide('A', { kind: 'session', sessionId: 's-1' }, [composer], rects, { x: 400, y: 320 })).toEqual([]);
    expect(collide('A', { kind: 'tab', tabId: 'mail' }, [composer], rects, { x: 400, y: 320 })).toEqual([]);
    expect(collide('A', card, [otherWork], rects, { x: 400, y: 320 })).toEqual([]);
  });

  it('cardDropFromDragEnd разбирает поле комнаты и Chat; dropFromDragEnd поле в раскладку не берёт', () => {
    const room = cardDropFromDragEnd(endEvent(card, overOf({ workKey: 'A', kind: 'composer', roomId: 'r-1' }), { x: 1, y: 1 }));
    expect(room).toEqual({ workKey: 'A', card, target: { kind: 'composer', roomId: 'r-1' } });
    const chat = cardDropFromDragEnd(endEvent(card, overOf({ workKey: 'A', kind: 'composer', sessionId: 's-1' }), { x: 1, y: 1 }));
    expect(chat?.target).toEqual({ kind: 'composer', sessionId: 's-1' });
    expect(cardDropFromDragEnd(endEvent({ kind: 'session', sessionId: 's-1' }, overOf({ workKey: 'A', kind: 'composer', roomId: 'r-1' }), { x: 1, y: 1 }))).toBeNull();
    expect(dropFromDragEnd(endEvent(card, overOf({ workKey: 'A', kind: 'composer', roomId: 'r-1' }), { x: 1, y: 1 }))).toBeNull();
    expect(dropFromDragEnd(endEvent({ kind: 'file', root: { workKey: 'A', spec: { kind: 'project' } }, path: 'a.ts' }, overOf({ workKey: 'A', kind: 'composer', roomId: 'r-1' }), { x: 1, y: 1 }))).toBeNull();
  });
});

describe('колонка доски задач — цель броска карточки (этап 6, 6.3б)', () => {
  const column = (projectPath: string) =>
    container('flow', { kind: 'flow-column', projectPath, column: 'done' } as unknown as DropTargetData);
  const row = container(dndId.sessionRow('A', 's-1'), { workKey: 'A', kind: 'session-row', sessionId: 's-1' });
  const card = (from: 'backlog' | 'review'): DragItem =>
    ({ kind: 'card', projectPath: '/p', id: 'b-001', index: 0, title: 'Task', flow: { taskId: 't-1', column: from } });
  const hits = (item: DragItem, target: DroppableContainer): number =>
    collide('A', item, [target], { [target.id]: RECT }, { x: 500, y: 200 }).length;

  it('берёт карточку задачи своего проекта и ничего другого', () => {
    expect(hits(card('review'), column('/p'))).toBe(1);
    expect(hits(card('review'), column('/other'))).toBe(0);
    expect(hits({ kind: 'card', projectPath: '/p', id: 'b-001', index: 0, title: 'Task' }, column('/p'))).toBe(0);
    expect(hits({ kind: 'session', sessionId: 's-1' }, column('/p'))).toBe(0);
  });

  it('сессии и комнаты берут карточку задачи только из Backlog', () => {
    expect(hits(card('backlog'), row)).toBe(1);
    expect(hits(card('review'), row)).toBe(0);
  });
});
