import { mkdir, mkdtemp, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { BrowserOwner } from '../../shared/layout-types.js';
import { desktopPagesPath, openPageStore, type OpenPageStoreOptions, type PageStore, type StoredPage } from './page-store.js';

const SESSION: BrowserOwner = { kind: 'session', sessionId: 's-01' };
const ROOM: BrowserOwner = { kind: 'room', roomId: 'r-01' };
const SITE = 'http://127.0.0.1:5173';

describe('openPageStore', () => {
  let home: string;
  let file: string;
  let layoutsFile: string;

  beforeEach(async () => {
    home = await mkdtemp(path.join(tmpdir(), 'hh-pages-'));
    file = desktopPagesPath(home);
    layoutsFile = path.join(home, 'desktop', 'layouts.json');
  });

  afterEach(async () => {
    await rm(home, { recursive: true, force: true });
  });

  const open = (extra: Partial<OpenPageStoreOptions> = {}): Promise<PageStore> => openPageStore({ file, layoutsFile, ...extra });

  /** Новый запуск поверх того же файла: прежнее хранилище сначала дописывает своё. */
  async function reopen(store: PageStore): Promise<PageStore> {
    await store.flushed();
    return open();
  }

  async function writeText(target: string, text: string): Promise<void> {
    await mkdir(path.dirname(target), { recursive: true });
    await writeFile(target, text, 'utf8');
  }

  const writeLayouts = (works: Record<string, unknown>): Promise<void> => writeText(layoutsFile, JSON.stringify({ version: 2, works }));

  const readStored = async (): Promise<unknown> => JSON.parse(await readFile(file, 'utf8')) as unknown;

  function added(store: PageStore, workKey: string, owner: BrowserOwner, page: Parameters<PageStore['add']>[2]): StoredPage {
    const result = store.add(workKey, owner, page);
    if (!result.ok) throw new Error(`страница не добавлена: ${result.reason}`);
    return result.page;
  }

  const layoutWith = (id: string): unknown => ({ panels: { 'session:s-01': { open: true, width: 400, active: id, pages: [{ id, url: `${SITE}/${id}` }] } } });

  it('файл лежит в desktop дома Parley', () => {
    expect(desktopPagesPath(home)).toBe(path.join(home, 'desktop', 'browser-pages.json'));
  });

  describe('onChange', () => {
    /** Хранилище и ключи работ, о которых оно сообщило с прошлого вызова `take`. */
    async function watched() {
      const store = await open();
      const seen: string[] = [];
      const off = store.onChange((workKey) => seen.push(workKey));
      return { store, off, take: (): string[] => seen.splice(0) };
    }

    it('зовётся с ключом работы после каждого изменения', async () => {
      const { store, take } = await watched();

      const page = added(store, 'w-01', SESSION, { url: `${SITE}/a` });
      expect(take()).toEqual(['w-01']);
      store.patch('w-01', page.id, { url: `${SITE}/b` });
      expect(take()).toEqual(['w-01']);
      store.setPaused('w-01', SESSION, true);
      expect(take()).toEqual(['w-01']);
      store.remove('w-01', page.id);
      expect(take()).toEqual(['w-01']);

      added(store, 'w-01', ROOM, { url: '' });
      take();
      store.dropPanel('w-01', ROOM);
      expect(take()).toEqual(['w-01']);
      store.removeWork('w-01');
      expect(take()).toEqual(['w-01']);

      for (const work of ['w-02', 'w-03', 'w-04']) added(store, work, SESSION, { url: '' });
      take();
      store.retainWorks(['w-03']);
      expect(take()).toEqual(['w-02', 'w-04']);
      await store.flushed();
    });

    it('не зовётся, когда ничего не изменилось', async () => {
      const { store, take } = await watched();
      const page = added(store, 'w-01', SESSION, { url: `${SITE}/a` });
      take();

      store.patch('w-01', page.id, { url: `${SITE}/a` });
      store.patch('w-01', 'bp-000000', { url: `${SITE}/b` });
      store.add('w-01', SESSION, { url: 'file:///etc/hosts' });
      store.setPaused('w-01', SESSION, false);
      store.setPaused('w-01', ROOM, true);
      store.remove('w-01', 'bp-000000');
      store.dropPanel('w-01', ROOM);
      store.removeWork('w-09');
      store.retainWorks(['w-01']);
      expect(take()).toEqual([]);
      await store.flushed();
    });

    it('слушатель видит уже изменённое хранилище; после отписки не зовётся', async () => {
      const store = await open();
      const counts: number[] = [];
      const off = store.onChange((workKey) => counts.push(store.panels(workKey)['session:s-01']?.pages.length ?? 0));

      added(store, 'w-01', SESSION, { url: '' });
      expect(counts).toEqual([1]);
      off();
      added(store, 'w-01', SESSION, { url: '' });
      expect(counts).toEqual([1]);
      await store.flushed();
    });

    it('исключение слушателя не ломает ни изменение, ни запись, ни других слушателей', async () => {
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
      const store = await open();
      const second = vi.fn();
      store.onChange(() => {
        throw new Error('слушатель сломан');
      });
      store.onChange(second);

      const page = added(store, 'w-01', SESSION, { url: '' });
      expect(second.mock.calls).toEqual([['w-01']]);
      await store.flushed();
      expect((await open()).page('w-01', page.id)?.page).toStrictEqual(page);
      warn.mockRestore();
    });
  });

  describe('импорт из layouts.json', () => {
    it('переносит страницы и паузы, id сохраняет, agentId выдаёт по порядку на работу; файл записан к возврату', async () => {
      const viewport = { preset: 'tablet', rotated: false, dpr: 2 };
      await writeLayouts({
        'w-01': {
          root: {},
          panels: {
            'session:s-01': {
              open: true,
              width: 500,
              active: 'bp-aaaaaa',
              paused: true,
              pages: [
                { id: 'bp-aaaaaa', url: `${SITE}/a` },
                { id: 'bp-bbbbbb', url: '', openedBy: 'agent' },
              ],
            },
            'room:r-01': { open: false, width: 400, active: null, pages: [{ id: 'bp-cccccc', url: `${SITE}/c`, viewport }] },
          },
        },
        // id страницы, уже занятый первой работой, второй раз не берётся.
        'w-02': {
          panels: {
            'session:s-01': {
              pages: [
                { id: 'bp-aaaaaa', url: `${SITE}/dup` },
                { id: 'bp-dddddd', url: `${SITE}/d` },
              ],
            },
          },
        },
        'w-03': { root: {} },
      });

      const store = await open();

      const first = [
        { id: 'bp-aaaaaa', agentId: 't1', url: `${SITE}/a` },
        { id: 'bp-bbbbbb', agentId: 't2', url: '', openedBy: 'agent' },
      ];
      const room = [{ id: 'bp-cccccc', agentId: 't3', url: `${SITE}/c`, viewport }];
      const second = [{ id: 'bp-dddddd', agentId: 't1', url: `${SITE}/d` }];
      expect(await readStored()).toStrictEqual({
        version: 1,
        imported: true,
        works: {
          'w-01': { counter: 3, panels: { 'session:s-01': { paused: true, pages: first }, 'room:r-01': { pages: room } } },
          'w-02': { counter: 1, panels: { 'session:s-01': { pages: second } } },
        },
      });
      expect(store.panels('w-01')).toStrictEqual({ 'session:s-01': { paused: true, pages: first }, 'room:r-01': { paused: false, pages: room } });
      expect(store.panels('w-02')).toStrictEqual({ 'session:s-01': { paused: false, pages: second } });
      expect(store.panels('w-03')).toStrictEqual({});
    });

    it.each([
      ['файла нет', null],
      ['версия 1', JSON.stringify({ version: 1, works: { 'w-01': { panels: { 'session:s-01': { pages: [{ id: 'bp-aaaaaa', url: '' }] } } } } })],
      ['битый JSON', '{ этот json нарочно битый'],
      ['не объект', 'null'],
    ])('%s — переносить нечего, свой файл всё равно пишется', async (_name, text) => {
      if (text !== null) await writeText(layoutsFile, text);

      const store = await open();

      expect(store.panels('w-01')).toStrictEqual({});
      expect(await readStored()).toStrictEqual({ version: 1, imported: true, works: {} });
    });

    it('layouts.json не читается по другой причине — хранилище не открывается и импорт не считается сделанным', async () => {
      await mkdir(layoutsFile, { recursive: true });

      await expect(open()).rejects.toMatchObject({ code: 'EISDIR' });
      await expect(readFile(file, 'utf8')).rejects.toMatchObject({ code: 'ENOENT' });
    });

    it('второй запуск не импортирует: изменённый layouts.json не влияет', async () => {
      await writeLayouts({ 'w-01': layoutWith('bp-aaaaaa') });
      const store = await open();

      await writeLayouts({ 'w-01': layoutWith('bp-bbbbbb'), 'w-02': layoutWith('bp-cccccc') });
      const again = await reopen(store);

      expect(again.panels('w-01')['session:s-01']?.pages.map((page) => page.id)).toEqual(['bp-aaaaaa']);
      expect(again.panels('w-02')).toStrictEqual({});
    });

    it('работа без панелей остаётся пустой и после изменения layouts.json', async () => {
      await writeLayouts({ 'w-01': { root: {} } });
      const store = await open();

      await writeLayouts({ 'w-01': layoutWith('bp-aaaaaa') });
      const again = await reopen(store);

      expect(again.panels('w-01')).toStrictEqual({});
    });

    it('add в работу, которой не было в layouts.json, не запускает импорт', async () => {
      const store = await open();
      await writeLayouts({ 'w-09': layoutWith('bp-aaaaaa') });

      const page = added(store, 'w-09', SESSION, { url: `${SITE}/new` });
      const again = await reopen(store);

      expect(page.agentId).toBe('t1');
      expect(again.panels('w-09')).toStrictEqual({ 'session:s-01': { paused: false, pages: [page] } });
    });
  });

  describe('свой файл', () => {
    it('битый файл читается как пустой и цел до первого изменения; layouts.json при нём не читается', async () => {
      const broken = '{ этот json нарочно битый';
      await writeText(file, broken);
      await writeLayouts({ 'w-01': layoutWith('bp-aaaaaa') });

      const store = await open();
      expect(store.panels('w-01')).toStrictEqual({});

      // Вызовы, которым менять нечего, файл не переписывают.
      store.setPaused('w-01', SESSION, true);
      store.dropPanel('w-01', SESSION);
      store.removeWork('w-01');
      store.retainWorks([]);
      expect(store.remove('w-01', 'bp-aaaaaa')).toBe(false);
      expect(store.patch('w-01', 'bp-aaaaaa', { url: '' })).toBe(false);
      await store.flushed();
      expect(await readFile(file, 'utf8')).toBe(broken);

      const page = added(store, 'w-01', SESSION, { url: '' });
      await store.flushed();
      expect(await readStored()).toStrictEqual({ version: 1, imported: true, works: { 'w-01': { counter: 1, panels: { 'session:s-01': { pages: [page] } } } } });
    });

    it('свой файл не читается по другой причине — хранилище не открывается', async () => {
      await mkdir(file, { recursive: true });

      await expect(open()).rejects.toMatchObject({ code: 'EISDIR' });
    });

    it('разбор берёт только свои поля и пропускает чужого хозяина, страницу без id, повтор id и лишние страницы', async () => {
      const many = [1, 2, 3, 4, 5, 6].map((n) => ({ id: `bp-00001${n}`, agentId: `t${n}`, url: '' }));
      await writeText(
        file,
        JSON.stringify({
          version: 1,
          imported: true,
          works: {
            'w-01': {
              counter: 1,
              junk: true,
              panels: {
                'session:s-01': {
                  paused: true,
                  junk: 1,
                  pages: [
                    { id: 'bp-000001', agentId: 't7', url: `${SITE}/1`, junk: 'x', size: { width: 500, height: 800, junk: 1 } },
                    { agentId: 't20', url: `${SITE}/no-id` },
                    { id: 'bp-000001', agentId: 't8', url: `${SITE}/dup` },
                    // Негодные поля отбрасываются, адрес становится пустым, номера нет — выдаётся следующий.
                    { id: 'bp-000002', url: 'file:///nowhere', viewport: { preset: 'нет' }, openedBy: 'human', size: { width: 0, height: 5 } },
                  ],
                },
                'tab:other': { pages: [{ id: 'bp-000003', agentId: 't30', url: '' }] },
                'room:r-01': { pages: [] },
              },
            },
            'w-02': { counter: 0, panels: { 'session:s-02': { pages: [{ id: 'bp-000001', agentId: 't1', url: '' }, ...many] } } },
          },
        }),
      );

      const store = await open();

      expect(store.panels('w-01')).toStrictEqual({
        'session:s-01': {
          paused: true,
          pages: [
            { id: 'bp-000001', agentId: 't7', url: `${SITE}/1`, size: { width: 500, height: 800 } },
            { id: 'bp-000002', agentId: 't31', url: '' },
          ],
        },
      });
      expect(store.panels('w-02')).toStrictEqual({ 'session:s-02': { paused: false, pages: many.slice(0, 5) } });
      // Счётчик не меньше наибольшего номера работы, даже у пропущенных страниц.
      expect(added(store, 'w-01', ROOM, { url: '' }).agentId).toBe('t32');
      expect(added(store, 'w-02', ROOM, { url: '' }).agentId).toBe('t7');
      await store.flushed();
    });

    it('ключ работы "__proto__" переживает повторное открытие', async () => {
      const store = await open();
      const page = added(store, '__proto__', SESSION, { url: '' });

      const again = await reopen(store);

      expect(again.panels('__proto__')).toStrictEqual({ 'session:s-01': { paused: false, pages: [page] } });
    });
  });

  describe('страницы', () => {
    it('add отдаёт страницу без лишних полей; panels и page видят её, чужая работа — нет', async () => {
      const store = await open({ random: () => 0 });
      const viewport = { width: 800, height: 600, mobile: false, dpr: 1 as const };

      const plain = added(store, 'w-01', SESSION, { url: `${SITE}/a` });
      const agent = added(store, 'w-01', ROOM, { id: 'bp-0a1b2c', url: '', viewport, openedBy: 'agent' });

      expect(plain).toStrictEqual({ id: 'bp-000000', agentId: 't1', url: `${SITE}/a` });
      expect(agent).toStrictEqual({ id: 'bp-0a1b2c', agentId: 't2', url: '', viewport, openedBy: 'agent' });
      expect(store.page('w-01', 'bp-0a1b2c')).toStrictEqual({ owner: ROOM, page: agent });
      expect(store.page('w-01', 'bp-ffffff')).toBeNull();
      expect(store.page('w-02', 'bp-0a1b2c')).toBeNull();
      expect(store.panels('w-02')).toStrictEqual({});
      await store.flushed();
    });

    it('чтение отдаёт копии: правка ответа хранилище не меняет', async () => {
      const store = await open();
      const viewport = { width: 800, height: 600, mobile: false, dpr: 1 as const };
      const input = { url: `${SITE}/a`, viewport: { ...viewport } };
      const page = added(store, 'w-01', SESSION, input);
      const expected = structuredClone(page);

      input.viewport.width = 1;
      page.url = 'changed';
      const panels = store.panels('w-01');
      const panel = panels['session:s-01'];
      if (panel === undefined) throw new Error('панели нет');
      panel.paused = true;
      panel.pages.push({ ...expected, id: 'bp-ffffff' });
      const found = store.page('w-01', expected.id);
      if (found?.page.viewport === undefined) throw new Error('страницы нет');
      Object.assign(found.page.viewport, { width: 2 });
      const same = store.sameUrl('w-01', SESSION, `${SITE}/a`);
      if (same === null) throw new Error('страницы нет');
      same.agentId = 't99';

      expect(store.panels('w-01')).toStrictEqual({ 'session:s-01': { paused: false, pages: [expected] } });
      await store.flushed();
    });

    it('в панели не больше пяти страниц; у другого хозяина свой счёт, после закрытия место освобождается', async () => {
      const store = await open();
      const pages = [1, 2, 3, 4, 5].map((n) => added(store, 'w-01', SESSION, { url: `${SITE}/${n}` }));

      expect(store.add('w-01', SESSION, { url: `${SITE}/6` })).toStrictEqual({ ok: false, reason: 'limit' });
      expect(store.panels('w-01')['session:s-01']?.pages).toHaveLength(5);
      expect(added(store, 'w-01', ROOM, { url: '' }).agentId).toBe('t6');

      expect(store.remove('w-01', pages[0]?.id ?? '')).toBe(true);
      expect(added(store, 'w-01', SESSION, { url: `${SITE}/6` }).agentId).toBe('t7');
      await store.flushed();
    });

    it('agentId не переиспользуется после закрытия последней страницы работы и после повторного открытия', async () => {
      const store = await open();
      const first = added(store, 'w-01', SESSION, { url: '' });
      const second = added(store, 'w-01', SESSION, { url: '' });
      expect([first.agentId, second.agentId]).toEqual(['t1', 't2']);
      store.remove('w-01', first.id);
      store.remove('w-01', second.id);

      const third = added(store, 'w-01', SESSION, { url: '' });
      expect(third.agentId).toBe('t3');
      store.remove('w-01', third.id);
      const again = await reopen(store);

      expect(again.panels('w-01')).toStrictEqual({});
      expect(added(again, 'w-01', SESSION, { url: '' }).agentId).toBe('t4');
      expect(added(again, 'w-02', SESSION, { url: '' }).agentId).toBe('t1');
      await again.flushed();
    });

    it('занятый в любой работе и чужого вида id отклонён, работа от отказа не заводится', async () => {
      const store = await open();
      added(store, 'w-01', SESSION, { id: 'bp-0a1b2c', url: '' });

      for (const id of ['bp-0a1b2c', 'bp-123', 'bp-0a1b2c3', 'bp-ABCDEF', 'tab-0a1b2c', '']) {
        expect(store.add('w-02', ROOM, { id, url: '' })).toStrictEqual({ ok: false, reason: 'bad-id' });
      }
      expect(store.panels('w-02')).toStrictEqual({});
      expect(added(store, 'w-02', ROOM, { url: '' }).agentId).toBe('t1');
      await store.flushed();
    });

    it('без id берётся случайный, пока не найдётся свободный во всём файле', async () => {
      // Первые шесть цифр дают занятый bp-000000, следующие шесть — bp-888888.
      let calls = 0;
      const store = await open({ random: () => (calls++ < 6 ? 0 : 0.5) });
      added(store, 'w-01', SESSION, { id: 'bp-000000', url: '' });

      expect(added(store, 'w-02', SESSION, { url: '' }).id).toBe('bp-888888');
      await store.flushed();
    });

    it('адрес с user:pass@ хранится без пары; file: и прочие не-http(s) отклонены', async () => {
      const store = await open();

      const page = added(store, 'w-01', SESSION, { url: 'http://user:secret@127.0.0.1:5173/a' });
      expect(page.url).toBe(`${SITE}/a`);
      for (const url of ['file:///nowhere', 'about:blank', 'не адрес']) {
        expect(store.add('w-01', SESSION, { url })).toStrictEqual({ ok: false, reason: 'bad-url' });
        expect(store.patch('w-01', page.id, { url, size: { width: 10, height: 10 } })).toBe(false);
      }
      expect(store.page('w-01', page.id)?.page).toStrictEqual(page);

      expect(store.patch('w-01', page.id, { url: 'https://user:secret@127.0.0.1/b' })).toBe(true);
      expect(store.page('w-01', page.id)?.page.url).toBe('https://127.0.0.1/b');
      await store.flushed();
      expect(await readFile(file, 'utf8')).not.toContain('secret');
    });

    it('sameUrl не различает фрагмент и не находит пустую страницу', async () => {
      const store = await open();
      added(store, 'w-01', SESSION, { url: '' });
      const page = added(store, 'w-01', SESSION, { url: `${SITE}/a#one` });

      expect(store.sameUrl('w-01', SESSION, `${SITE}/a#two`)).toStrictEqual(page);
      expect(store.sameUrl('w-01', SESSION, `${SITE}/a`)).toStrictEqual(page);
      expect(store.sameUrl('w-01', SESSION, 'http://user:secret@127.0.0.1:5173/a')).toStrictEqual(page);
      expect(store.sameUrl('w-01', SESSION, `${SITE}/b`)).toBeNull();
      expect(store.sameUrl('w-01', SESSION, '')).toBeNull();
      expect(store.sameUrl('w-01', ROOM, `${SITE}/a`)).toBeNull();
      expect(store.sameUrl('w-02', SESSION, `${SITE}/a`)).toBeNull();
      await store.flushed();
    });

    it('patch меняет адрес, размер и область показа; viewport: null снимает размер без следа в файле', async () => {
      const store = await open();
      const page = added(store, 'w-01', SESSION, { url: `${SITE}/a` });
      const viewport = { preset: 'laptop' as const, rotated: false, dpr: 1 as const };

      expect(store.patch('w-01', page.id, { url: `${SITE}/b`, viewport, size: { width: 400, height: 900 } })).toBe(true);
      const patched = { id: page.id, agentId: 't1', url: `${SITE}/b`, viewport, size: { width: 400, height: 900 } };
      expect(store.page('w-01', page.id)?.page).toStrictEqual(patched);
      const again = await reopen(store);
      expect(again.page('w-01', page.id)?.page).toStrictEqual(patched);

      expect(again.patch('w-01', page.id, { viewport: null })).toBe(true);
      await again.flushed();
      const kept = { id: page.id, agentId: 't1', url: `${SITE}/b`, size: { width: 400, height: 900 } };
      expect(again.page('w-01', page.id)?.page).toStrictEqual(kept);
      expect(await readStored()).toStrictEqual({ version: 1, imported: true, works: { 'w-01': { counter: 1, panels: { 'session:s-01': { pages: [kept] } } } } });
      expect(again.patch('w-01', 'bp-ffffff', { url: '' })).toBe(false);
      expect(again.patch('w-02', page.id, { url: '' })).toBe(false);
    });

    it('patch без изменений файл не переписывает', async () => {
      let writes = 0;
      const store = await open({
        rename: (...args) => {
          writes += 1;
          return rename(...args);
        },
      });
      const page = added(store, 'w-01', SESSION, { url: `${SITE}/a` });
      await store.flushed();
      const before = writes;

      expect(store.patch('w-01', page.id, { url: `${SITE}/a`, viewport: null })).toBe(true);
      expect(store.patch('w-01', page.id, {})).toBe(true);
      await store.flushed();

      expect(writes).toBe(before);
    });
  });

  describe('панели и работы', () => {
    it('пауза переживает повторное открытие, не снимается новой страницей и уходит с последней страницей панели', async () => {
      const store = await open();
      const first = added(store, 'w-01', SESSION, { url: '' });
      store.setPaused('w-01', SESSION, true);

      const again = await reopen(store);
      expect(again.panels('w-01')['session:s-01']?.paused).toBe(true);
      const second = added(again, 'w-01', SESSION, { url: '' });
      again.remove('w-01', first.id);
      expect(again.panels('w-01')['session:s-01']?.paused).toBe(true);

      again.remove('w-01', second.id);
      expect(again.panels('w-01')).toStrictEqual({});
      added(again, 'w-01', SESSION, { url: '' });
      expect(again.panels('w-01')['session:s-01']?.paused).toBe(false);
      await again.flushed();
    });

    it('пауза снимается и это переживает повторное открытие; панели нет — setPaused ничего не делает', async () => {
      const store = await open();
      added(store, 'w-01', SESSION, { url: '' });
      store.setPaused('w-01', SESSION, true);
      store.setPaused('w-01', SESSION, false);
      store.setPaused('w-01', ROOM, true);
      store.setPaused('w-02', SESSION, true);

      const again = await reopen(store);

      expect(Object.keys(again.panels('w-01'))).toEqual(['session:s-01']);
      expect(again.panels('w-01')['session:s-01']?.paused).toBe(false);
      expect(again.panels('w-02')).toStrictEqual({});
    });

    it('dropPanel убирает панель одного хозяина, счётчик работы остаётся', async () => {
      const store = await open();
      added(store, 'w-01', SESSION, { url: '' });
      const room = added(store, 'w-01', ROOM, { url: '' });

      store.dropPanel('w-01', SESSION);
      const again = await reopen(store);

      expect(again.panels('w-01')).toStrictEqual({ 'room:r-01': { paused: false, pages: [room] } });
      expect(added(again, 'w-01', SESSION, { url: '' }).agentId).toBe('t3');
      await again.flushed();
    });

    it('removeWork и retainWorks убирают записи вместе со счётчиком', async () => {
      const store = await open();
      for (const key of ['w-01', 'w-02', 'w-03', 'w-04']) added(store, key, SESSION, { url: '' });
      // Работа без страниц, но со счётчиком — её тоже убирает только removeWork и retainWorks.
      store.dropPanel('w-04', SESSION);

      store.removeWork('w-01');
      store.retainWorks(['w-02', 'w-09']);
      const again = await reopen(store);

      expect(Object.keys((await readStored() as { works: Record<string, unknown> }).works)).toEqual(['w-02']);
      expect(again.panels('w-01')).toStrictEqual({});
      expect(again.panels('w-02')['session:s-01']?.pages).toHaveLength(1);
      expect(again.panels('w-03')).toStrictEqual({});
      for (const key of ['w-01', 'w-03', 'w-04']) expect(added(again, key, SESSION, { url: '' }).agentId).toBe('t1');
      await again.flushed();
    });
  });

  describe('источники владельца (G51, S1)', () => {
    it('переживают перезапуск и удаление последней вкладки, уходят с панелью; чужое и повторы не пишутся', async () => {
      const store = await open();
      const page = added(store, 'w-01', SESSION, { url: '' });
      expect(store.addOrigin('w-01', SESSION, 'http://localhost:5173')).toBe(true);
      expect(store.addOrigin('w-01', SESSION, 'http://localhost:5173')).toBe(false);
      for (const bad of ['http://localhost:5173/path', 'file:///etc', 'about:blank', 'nonsense']) expect(store.addOrigin('w-01', SESSION, bad)).toBe(false);
      for (let port = 1; port <= 70; port++) store.addOrigin('w-02', SESSION, `http://127.0.0.1:${port}`);
      store.remove('w-01', page.id);
      const again = await reopen(store);
      expect(again.origins('w-01', SESSION)).toEqual(['http://localhost:5173']);
      expect(again.origins('w-01', ROOM)).toEqual([]);
      expect(again.origins('w-02', SESSION)).toHaveLength(64);
      again.dropPanel('w-01', SESSION);
      expect((await reopen(again)).origins('w-01', SESSION)).toEqual([]);
    });
  });

  describe('вкладки бывшего гостя', () => {
    it('forgetGuest убирает страницы и источники один раз на панель и помнит это после перезапуска', async () => {
      const store = await open();
      const theirs = added(store, 'w-01', SESSION, { url: `${SITE}/theirs` });
      store.addOrigin('w-01', SESSION, 'http://localhost:5173');
      expect(store.guestForgotten('w-01', SESSION)).toBe(false);
      expect(store.forgetGuest('w-01', SESSION)).toBe(true);
      expect(store.panels('w-01')).toEqual({});
      expect(store.origins('w-01', SESSION)).toEqual([]);
      const mine = added(store, 'w-01', SESSION, { url: `${SITE}/mine` });
      expect(mine.agentId).not.toBe(theirs.agentId);
      expect(store.forgetGuest('w-01', SESSION)).toBe(false);
      const again = await reopen(store);
      expect(again.guestForgotten('w-01', SESSION)).toBe(true);
      expect(again.guestForgotten('w-01', ROOM)).toBe(false);
      expect(again.forgetGuest('w-01', SESSION)).toBe(false);
      expect(again.panels('w-01')['session:s-01']?.pages.map((page) => page.url)).toEqual([`${SITE}/mine`]);
    });
  });

  describe('отложенный набор панели (общий браузер по ссылке)', () => {
    const urls = (store: PageStore): string[] => (store.panels('w-01')['session:s-01']?.pages ?? []).map((page) => page.url);

    it('shelve прячет страницы и источники, unshelve возвращает их и удаляет всё, открытое за это время', async () => {
      const store = await open();
      const mine = added(store, 'w-01', SESSION, { url: `${SITE}/mine` });
      store.setPaused('w-01', SESSION, true);
      store.addOrigin('w-01', SESSION, 'http://localhost:5173');
      expect(store.sharedLink('w-01', SESSION)).toBeNull();
      const changed: string[] = [];
      store.onChange((key) => changed.push(key));

      store.shelve('w-01', SESSION, 'link-1');
      expect(changed).toEqual(['w-01']);
      expect(store.sharedLink('w-01', SESSION)).toBe('link-1');
      expect(store.panels('w-01')).toStrictEqual({});
      expect(store.origins('w-01', SESSION)).toEqual([]);
      expect(store.page('w-01', mine.id)).toBeNull();
      expect(store.remove('w-01', mine.id)).toBe(false);
      expect(store.patch('w-01', mine.id, { url: `${SITE}/other` })).toBe(false);
      // Id отложенной страницы занят, номер tN не переиспользуется.
      expect(store.add('w-01', ROOM, { id: mine.id, url: '' })).toEqual({ ok: false, reason: 'bad-id' });
      const theirs = added(store, 'w-01', SESSION, { url: `${SITE}/theirs` });
      expect(theirs.agentId).toBe('t2');
      store.addOrigin('w-01', SESSION, 'http://localhost:6000');
      // Повтор с тем же id ничего не меняет.
      changed.length = 0;
      store.shelve('w-01', SESSION, 'link-1');
      expect(changed).toEqual([]);
      expect(urls(store)).toEqual([`${SITE}/theirs`]);

      store.unshelve('w-01', SESSION);
      expect(changed).toEqual(['w-01']);
      expect(store.sharedLink('w-01', SESSION)).toBeNull();
      expect(urls(store)).toEqual([`${SITE}/mine`]);
      expect(store.panels('w-01')['session:s-01']?.paused).toBe(true);
      expect(store.origins('w-01', SESSION)).toEqual(['http://localhost:5173']);
      store.unshelve('w-01', SESSION);
      expect(changed).toEqual(['w-01']);
      expect(urls(store)).toEqual([`${SITE}/mine`]);
      await store.flushed();
    });

    it('другой id убирает нынешние страницы, запас остаётся прежним; dropPanel запас не трогает', async () => {
      const store = await open();
      added(store, 'w-01', SESSION, { url: `${SITE}/mine` });
      store.shelve('w-01', SESSION, 'link-1');
      added(store, 'w-01', SESSION, { url: `${SITE}/first` });
      store.addOrigin('w-01', SESSION, 'http://localhost:6000');
      store.shelve('w-01', SESSION, 'link-2');
      expect(store.sharedLink('w-01', SESSION)).toBe('link-2');
      expect(urls(store)).toEqual([]);
      expect(store.origins('w-01', SESSION)).toEqual([]);
      added(store, 'w-01', SESSION, { url: `${SITE}/second` });
      store.dropPanel('w-01', SESSION);
      expect(store.sharedLink('w-01', SESSION)).toBe('link-2');
      store.unshelve('w-01', SESSION);
      expect(urls(store)).toEqual([`${SITE}/mine`]);
      await store.flushed();
    });

    it('переживает перезапуск: пометка, запас, его id и номера; пустой запас — только пометка', async () => {
      const store = await open();
      const mine = added(store, 'w-01', SESSION, { url: `${SITE}/mine` });
      store.addOrigin('w-01', SESSION, 'http://localhost:5173');
      store.shelve('w-01', SESSION, 'link-1');
      added(store, 'w-01', SESSION, { url: `${SITE}/theirs` });
      store.shelve('w-02', SESSION, 'link-9');

      const again = await reopen(store);
      expect(again.sharedLink('w-01', SESSION)).toBe('link-1');
      expect(again.sharedLink('w-02', SESSION)).toBe('link-9');
      expect(urls(again)).toEqual([`${SITE}/theirs`]);
      expect(again.add('w-03', SESSION, { id: mine.id, url: '' })).toEqual({ ok: false, reason: 'bad-id' });
      expect(added(again, 'w-01', ROOM, { url: '' }).agentId).toBe('t3');
      again.unshelve('w-01', SESSION);
      again.unshelve('w-02', SESSION);
      const last = await reopen(again);
      expect(urls(last)).toEqual([`${SITE}/mine`]);
      expect(last.origins('w-01', SESSION)).toEqual(['http://localhost:5173']);
      expect(last.sharedLink('w-02', SESSION)).toBeNull();
      expect(last.panels('w-02')).toStrictEqual({});
    });
  });

  describe('запись файла', () => {
    it('два изменения подряд без ожидания оба попадают в файл', async () => {
      const store = await open();

      const first = added(store, 'w-01', SESSION, { url: `${SITE}/1` });
      const second = added(store, 'w-02', ROOM, { url: `${SITE}/2` });
      await store.flushed();

      expect(await readStored()).toStrictEqual({
        version: 1,
        imported: true,
        works: {
          'w-01': { counter: 1, panels: { 'session:s-01': { pages: [first] } } },
          'w-02': { counter: 1, panels: { 'room:r-01': { pages: [second] } } },
        },
      });
    });

    it('сбой записи уходит в onWriteError, память остаётся верной, следующая запись проходит', async () => {
      const failure = new Error('диск полон');
      const errors: unknown[] = [];
      let broken = false;
      const store = await open({
        rename: (...args) => (broken ? Promise.reject(failure) : rename(...args)),
        onWriteError: (error) => errors.push(error),
      });

      broken = true;
      const first = added(store, 'w-01', SESSION, { url: '' });
      await store.flushed();
      expect(errors).toEqual([failure]);
      expect(store.panels('w-01')).toStrictEqual({ 'session:s-01': { paused: false, pages: [first] } });
      expect(await readStored()).toStrictEqual({ version: 1, imported: true, works: {} });

      broken = false;
      const second = added(store, 'w-01', SESSION, { url: '' });
      await store.flushed();
      expect(errors).toHaveLength(1);
      expect(await readStored()).toStrictEqual({ version: 1, imported: true, works: { 'w-01': { counter: 2, panels: { 'session:s-01': { pages: [first, second] } } } } });
    });

    it('сбой первой записи не мешает открыть хранилище; следующий запуск импортирует заново', async () => {
      await writeLayouts({ 'w-01': layoutWith('bp-aaaaaa') });
      const errors: unknown[] = [];

      const store = await open({ rename: () => Promise.reject(new Error('диск полон')), onWriteError: (error) => errors.push(error) });

      expect(errors).toHaveLength(1);
      expect(store.page('w-01', 'bp-aaaaaa')?.page.agentId).toBe('t1');
      expect((await open()).page('w-01', 'bp-aaaaaa')?.page.agentId).toBe('t1');
    });
  });
});
