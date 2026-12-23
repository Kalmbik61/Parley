// packages/desktop/src/main/browser/frame-docs.test.ts
import { EventEmitter } from 'node:events';
import type { WebContents } from 'electron';
import { describe, expect, it, vi } from 'vitest';
import { AGENT_LIMITS } from '@parley/protocol';
import { protectGuestDocuments } from './guard.js';
import { createInspector } from './inspector.js';

interface Tree {
  frame: { id: string; loaderId: string; url: string; parentId?: string };
  childFrames?: Tree[];
}

const tree = (id: string, parentId: string | undefined, ...childFrames: Tree[]): Tree => ({
  frame: { id, loaderId: `L-${id}`, url: `http://site.test/${id}`, ...(parentId === undefined ? {} : { parentId }) },
  childFrames,
});

const AUTO_ATTACH = { autoAttach: true, waitForDebuggerOnStart: false, flatten: true, filter: [{ type: 'iframe' }, { exclude: true }] };

/**
 * Подставной гость: деревья по сеансам (`''` — страница) и сеансы, которые сеанс объявляет в ответ на
 * `Target.setAutoAttach`. Как в замерах спайка: событие приходит раньше ответа команды, адрес цели пустой, сеанс без
 * дерева отвечает `Session with given id not found`.
 */
function guest(options: { capture?: boolean; attachError?: boolean } = {}) {
  const trees = new Map<string, Tree>([['', tree('top', undefined)]]);
  const announces = new Map<string, string[]>();
  const emit = (method: string, params: unknown, session = ''): void => {
    dbg.emit('message', {}, method, params, session);
  };
  const attached = (sessionId: string, from = '', type = 'iframe'): void => {
    emit('Target.attachedToTarget', { sessionId, targetInfo: { type, targetId: sessionId, url: '' } }, from);
  };
  const dbg = Object.assign(new EventEmitter(), {
    attach: vi.fn<(version: string) => void>(),
    detach: vi.fn<() => void>(),
    sendCommand: vi.fn(async (method: string, _params?: Record<string, unknown>, session = ''): Promise<unknown> => {
      if (method === 'Target.setAutoAttach') for (const child of announces.get(session) ?? []) attached(child, session);
      if (method !== 'Page.getFrameTree') return {};
      const found = trees.get(session);
      if (found === undefined) throw new Error('Session with given id not found.');
      return { frameTree: found };
    }),
  });
  const contents = Object.assign(new EventEmitter(), {
    id: 7,
    debugger: dbg,
    getURL: () => '',
    isDestroyed: () => false,
  });
  if (options.attachError === true) {
    dbg.attach.mockImplementation(() => {
      throw new Error('Another debugger is already attached');
    });
  }
  const inspector = createInspector({
    fromId: (id) => (id === 7 ? (contents as unknown as WebContents) : null),
    setTimer: () => () => {},
    ...(options.capture === undefined ? {} : { capture: options.capture }),
  });
  inspector.attach(contents as unknown as WebContents);
  const ids = async (): Promise<string[]> => (await inspector.frames(7)).map((doc) => doc.frameId);
  /** Команды, ушедшие в сеанс. */
  const sentTo = (session: string): unknown[][] => dbg.sendCommand.mock.calls.filter((call) => call[2] === session);
  return { contents, dbg, inspector, trees, announces, emit, attached, ids, sentTo };
}

/**
 * Фреймы спайка: f1 и f2 — в процессе страницы; f3 (и в нём f4) — свой сеанс; f5 и f6 внутри f3 — свои сеансы (f6 — сайт
 * страницы, но сеанс отдельный).
 */
function spike(options: { capture?: boolean } = {}) {
  const g = guest(options);
  g.trees.set('', tree('top', undefined, tree('f1', 'top'), tree('f2', 'top')));
  g.trees.set('s3', tree('f3', 'top', tree('f4', 'f3')));
  g.trees.set('s5', tree('f5', 'f3'));
  g.trees.set('s6', tree('f6', 'f3'));
  g.announces.set('', ['s3']);
  g.announces.set('s3', ['s5', 's6']);
  return g;
}

describe('frames: список документов (спека 3.2)', () => {
  it('порядок дерева; сеанс, владелец, loaderId и адрес — из Page.getFrameTree сеанса документа', async () => {
    const g = spike();
    const doc = (frameId: string, session: string | null, ownerSession: string | null) =>
      ({ session, frameId, loaderId: `L-${frameId}`, ownerSession, url: `http://site.test/${frameId}` });
    expect(await g.inspector.frames(7)).toEqual([
      doc('f1', null, null),
      doc('f2', null, null),
      doc('f3', 's3', null),
      doc('f4', 's3', 's3'),
      doc('f5', 's5', 's3'),
      doc('f6', 's6', 's3'),
    ]);
  });

  it('первый frames шлёт Target.setAutoAttach ровно один раз за подключение; сеансу фрейма — та же команда и Page.enable', async () => {
    const g = spike();
    expect(g.dbg.sendCommand).not.toHaveBeenCalledWith('Target.setAutoAttach', expect.anything());
    await Promise.all([g.inspector.frames(7), g.inspector.frames(7)]);
    await g.inspector.frames(7);
    const own = g.dbg.sendCommand.mock.calls.filter((call) => call[0] === 'Target.setAutoAttach' && call[2] === undefined);
    expect(own).toEqual([['Target.setAutoAttach', AUTO_ATTACH]]);
    for (const session of ['s3', 's5', 's6']) {
      expect(g.sentTo(session).filter((call) => call[0] !== 'Page.getFrameTree')).toEqual([
        ['Target.setAutoAttach', AUTO_ATTACH, session],
        ['Page.enable', {}, session],
      ]);
    }
  });

  it('не больше AGENT_LIMITS.frames: 21-й фрейм отброшен', async () => {
    const g = guest();
    const many = Array.from({ length: AGENT_LIMITS.frames + 1 }, (_, index) => tree(`c${index}`, 'top'));
    g.trees.set('', tree('top', undefined, ...many));
    const docs = await g.ids();
    expect(docs).toHaveLength(AGENT_LIMITS.frames);
    expect(docs.at(-1)).toBe(`c${AGENT_LIMITS.frames - 1}`);
  });

  it('не глубже frameDepth: четвёртый уровень отброшен, переход в другой сеанс — тоже уровень', async () => {
    const g = guest();
    g.trees.set('', tree('top', undefined, tree('a', 'top', tree('b', 'a'))));
    g.trees.set('other', tree('c', 'b', tree('d', 'c')));
    g.announces.set('', ['other']);
    expect(await g.ids()).toEqual(['a', 'b', 'c']);
  });

  it('CDP не подключён или гостя нет — пустой список без исключения', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const g = guest({ attachError: true });
    await expect(g.inspector.frames(7)).resolves.toEqual([]);
    await expect(g.inspector.frames(8)).resolves.toEqual([]);
    expect(g.dbg.sendCommand).not.toHaveBeenCalled();
    vi.restoreAllMocks();
  });
});

describe('сеансы фреймов других процессов (спека 3.2)', () => {
  it.each([true, false])('attachedToTarget из сеанса страницы записывает сеанс (capture: %s); журнал событий фрейма не видит', async (capture) => {
    const g = guest({ capture });
    g.trees.set('s1', tree('f', 'top'));
    g.attached('s1');
    expect(g.sentTo('s1').map((call) => call[0])).toEqual(['Target.setAutoAttach', 'Page.enable']);
    g.emit('Runtime.consoleAPICalled', { type: 'log', args: [{ type: 'string', value: 'inside frame' }] }, 's1');
    g.emit('Page.frameNavigated', { frame: { id: 'f', parentId: 'top', loaderId: 'L2', url: 'http://site.test/f' } }, 's1');
    expect(g.inspector.snapshot(7)?.console ?? []).toEqual([]);
    expect(g.inspector.snapshot(7)?.epoch ?? 0).toBe(0);
    expect(await g.inspector.frames(7)).toEqual([{ session: 's1', frameId: 'f', loaderId: 'L-f', ownerSession: null, url: 'http://site.test/f' }]);
  });

  it('вложенный из записанного сеанса записывает внука; цель другого вида и чужой сеанс в учёт не идут', async () => {
    const g = guest();
    g.trees.set('s1', tree('a', 'top'));
    g.trees.set('s2', tree('b', 'a'));
    g.attached('s1');
    g.attached('s2', 's1');
    g.attached('cast', '', 'page');
    g.attached('stray', 'unknown');
    expect(g.sentTo('cast')).toEqual([]);
    expect(g.sentTo('stray')).toEqual([]);
    expect((await g.inspector.frames(7)).map((doc) => [doc.frameId, doc.session, doc.ownerSession])).toEqual([
      ['a', 's1', null],
      ['b', 's2', 's1'],
    ]);
  });

  it('detachedFromTarget верхнего сеанса забывает и вложенные, без их событий (так при перезагрузке страницы)', async () => {
    const g = spike();
    await g.inspector.frames(7);
    g.emit('Target.detachedFromTarget', { sessionId: 's3' });
    const sent = g.dbg.sendCommand.mock.calls.length;
    for (const session of ['s3', 's5', 's6']) {
      await expect(g.inspector.send(7, 'Page.getFrameTree', {}, session)).rejects.toThrow('unknown frame session');
    }
    expect(g.dbg.sendCommand).toHaveBeenCalledTimes(sent);
    expect(await g.ids()).toEqual(['f1', 'f2']);
  });

  it('новый документ главного кадра забывает все сеансы, переход фрейма — нет', async () => {
    const g = spike();
    await g.inspector.frames(7);
    g.emit('Page.frameNavigated', { frame: { id: 'f1', parentId: 'top', loaderId: 'L2' } });
    g.emit('Page.frameNavigated', { frame: { id: 'f3', parentId: 'top', loaderId: 'L2' } }, 's3');
    expect(await g.ids()).toHaveLength(6);
    g.emit('Page.frameNavigated', { frame: { id: 'top', loaderId: 'L2' } });
    expect(await g.ids()).toEqual(['f1', 'f2']);
  });

  it('команда в сеанс ответила «Session with given id not found»: сеанс забыт, frames отдаёт остальные', async () => {
    const g = spike();
    await g.inspector.frames(7);
    g.trees.delete('s5');
    expect(await g.ids()).toEqual(['f1', 'f2', 'f3', 'f4', 'f6']);
    await expect(g.inspector.send(7, 'Page.getFrameTree', {}, 's5')).rejects.toThrow('unknown frame session');
  });

  it('frameDetached reason=swap — не удаление: фрейм в списке под новым сеансом', async () => {
    const g = guest();
    g.trees.set('', tree('top', undefined, tree('f1', 'top')));
    await g.inspector.frames(7);
    const changed = vi.fn();
    g.inspector.onFrames(7, changed);
    g.trees.set('', tree('top', undefined));
    g.trees.set('s1', tree('f1', 'top'));
    g.attached('s1');
    g.emit('Page.frameDetached', { frameId: 'f1', reason: 'swap' });
    expect(changed).toHaveBeenCalledTimes(2);
    expect((await g.inspector.frames(7)).map((doc) => [doc.frameId, doc.session])).toEqual([['f1', 's1']]);
  });

  it('отладчик переподключился: сеансы забыты, следующий frames включает их заново', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const g = spike();
    await g.inspector.frames(7);
    g.dbg.emit('detach', {}, 'target closed');
    await expect(g.inspector.frames(7)).resolves.toEqual([]);
    g.contents.emit('did-start-navigation', { isMainFrame: true, isSameDocument: false });
    await expect(g.inspector.send(7, 'Page.getFrameTree', {}, 's3')).rejects.toThrow('unknown frame session');
    g.dbg.sendCommand.mockClear();
    expect(await g.ids()).toHaveLength(6);
    expect(g.dbg.sendCommand).toHaveBeenCalledWith('Target.setAutoAttach', AUTO_ATTACH);
    vi.restoreAllMocks();
  });
});

describe('onFrames (спека 3.2)', () => {
  it('срабатывает на каждом источнике; отписка работает; у уничтоженного гостя слушателей нет', () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const g = guest();
    const changed = vi.fn();
    const off = g.inspector.onFrames(7, changed);
    const fires = (source: () => void): void => {
      changed.mockClear();
      source();
      expect(changed).toHaveBeenCalledOnce();
    };
    fires(() => g.attached('s1'));
    fires(() => g.attached('s2', 's1'));
    fires(() => g.emit('Page.frameNavigated', { frame: { id: 'a', parentId: 'top' } }));
    fires(() => g.emit('Page.frameNavigated', { frame: { id: 'a', parentId: 'top' } }, 's1'));
    fires(() => g.emit('Page.frameDetached', { frameId: 'a', reason: 'remove' }));
    fires(() => g.emit('Page.frameDetached', { frameId: 'b', reason: 'remove' }, 's1'));
    fires(() => g.emit('Target.detachedFromTarget', { sessionId: 's2' }, 's1'));
    fires(() => g.emit('Target.detachedFromTarget', { sessionId: 's1' }));
    fires(() => g.dbg.emit('detach', {}, 'target closed'));
    fires(() => g.contents.emit('did-start-navigation', { isMainFrame: true, isSameDocument: false }));

    changed.mockClear();
    g.emit('Page.frameNavigated', { frame: { id: 'top' } });
    g.emit('Page.frameAttached', { frameId: 'a' });
    g.attached('cast', '', 'page');
    g.emit('Target.detachedFromTarget', { sessionId: 'cast' });
    expect(changed).not.toHaveBeenCalled();

    off();
    g.attached('s3');
    expect(changed).not.toHaveBeenCalled();

    g.inspector.onFrames(7, changed);
    g.contents.emit('destroyed');
    g.attached('s4');
    g.dbg.emit('detach', {}, 'target closed');
    expect(changed).not.toHaveBeenCalled();
    vi.restoreAllMocks();
  });
});

describe('страница под protectGuestDocuments (спека 3.2)', () => {
  it('свою Target.setAutoAttach инспектор не шлёт и сеансов стража не ведёт; фреймы процесса страницы в списке есть', async () => {
    const g = guest();
    g.trees.set('', tree('top', undefined, tree('f1', 'top')));
    await protectGuestDocuments(g.contents as unknown as WebContents, vi.fn(), 1_000, () => true);
    g.dbg.sendCommand.mockClear();
    g.attached('child');
    expect((await g.inspector.frames(7)).map((doc) => doc.frameId)).toEqual(['f1']);
    await g.inspector.frames(7);
    // Команды в `child` — только барьеры стража, инспектор своих не добавил.
    expect(g.dbg.sendCommand.mock.calls.filter((call) => call[0] === 'Target.setAutoAttach' && call[2] === undefined)).toEqual([]);
    expect(g.sentTo('child').filter((call) => call[0] === 'Page.enable')).toHaveLength(1);
    await expect(g.inspector.send(7, 'Page.getFrameTree', {}, 'child')).rejects.toThrow('unknown frame session');
    g.contents.emit('destroyed');
  });
});
