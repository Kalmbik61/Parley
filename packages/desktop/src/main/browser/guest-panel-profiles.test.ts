/** Профили панелей гостевых сессий (G46): один непостоянный профиль на сессию, запреты, закрытие по картам хоста. */
import { EventEmitter } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { beforeEach, describe, expect, it, vi, type Mock } from 'vitest';
import { session, type Session } from 'electron';
import type { WorksSnapshot } from '@parley/protocol';
import { workKey } from '../../shared/work-keys.js';
import { createGuestPanelProfiles } from './guest-panel-profiles.js';
import type { GuestCage } from './guest-network.js';
import { openPageStore } from './page-store.js';
import { ownerKey } from '../../shared/browser-panels.js';
import type { BrowserOwner } from '../../shared/layout-types.js';
import { protectGuestSession } from './guard.js';

vi.mock('electron', () => ({ session: { fromPartition: vi.fn() } }));

const WORK = workKey('/p', 'w-01');

function fakeSession(log: string[]) {
  return Object.assign(new EventEmitter(), {
    setPermissionRequestHandler: vi.fn(),
    setPermissionCheckHandler: vi.fn(),
    setDevicePermissionHandler: vi.fn(),
    setDisplayMediaRequestHandler: vi.fn(),
    clearStorageData: vi.fn(async () => void log.push('clearStorageData')),
    clearAuthCache: vi.fn(async () => void log.push('clearAuthCache')),
    closeAllConnections: vi.fn(async () => void log.push('closeAllConnections')),
    clearCache: vi.fn(async () => void log.push('clearCache')),
  });
}

interface Row {
  id: string;
  lifecycle: string;
  guest?: { state: string };
  guestLaunch?: object;
}

function setup(rows: Row[]) {
  const log: string[] = [];
  const state = { rows, down: false };
  const made: Array<ReturnType<typeof fakeSession>> = [];
  vi.mocked(session.fromPartition).mockImplementation(() => {
    const ses = fakeSession(log);
    made.push(ses);
    return ses as unknown as Session;
  });
  const snapshot = vi.fn(async () => {
    if (state.down) throw new Error('works sync not ready');
    return { entries: [{ projectPath: '/p', map: { work: { id: 'w-01' }, sessions: state.rows } }], branches: {} } as unknown as WorksSnapshot;
  });
  const closing = vi.fn((_work: string, sessionId: string) => void log.push(`closing ${sessionId}`));
  const cages: Array<{ apply: Mock<GuestCage['apply']>; seal: Mock<GuestCage['seal']> }> = [];
  const cage = () => {
    const made = { apply: vi.fn<GuestCage['apply']>(async () => {}), seal: vi.fn<GuestCage['seal']>(async () => void log.push('seal')) };
    cages.push(made);
    return made;
  };
  const kept = new Map<string, string[]>();
  const store = {
    // Общего браузера по ссылке у этих сессий нет.
    sharedLink: () => null,
    shelve: () => {},
    unshelve: () => {},
    origins: (work: string, owner: BrowserOwner) => [...(kept.get(`${work} ${ownerKey(owner)}`) ?? [])],
    addOrigin: (work: string, owner: BrowserOwner, origin: string) => {
      const list = kept.get(`${work} ${ownerKey(owner)}`) ?? [];
      if (list.includes(origin)) return false;
      kept.set(`${work} ${ownerKey(owner)}`, [...list, origin]);
      return true;
    },
  };
  return { log, state, made, cages, snapshot, closing, store, profiles: createGuestPanelProfiles({ store, snapshot, closing, cage }) };
}

const guest = (id: string, state = 'prepared'): Row => ({ id, lifecycle: 'active', guest: { state } });
const settle = (): Promise<void> => new Promise((resolve) => setImmediate(resolve));

beforeEach(() => {
  vi.mocked(session.fromPartition).mockReset();
});

describe('профиль панели гостевой сессии', () => {
  it('гостевой сессии — один непостоянный профиль на сессию, обычной — null', async () => {
    const t = setup([guest('s-01'), { id: 's-02', lifecycle: 'active', guestLaunch: {} }, { id: 's-03', lifecycle: 'active' }]);

    const [first, again] = await Promise.all([t.profiles.session(WORK, 's-01'), t.profiles.session(WORK, 's-01')]);
    expect(again).toBe(first);
    const other = await t.profiles.session(WORK, 's-02');
    expect(other).not.toBe(first);
    await expect(t.profiles.session(WORK, 's-03')).resolves.toBeNull();

    expect(t.profiles.sessions()).toEqual([first, other]);
    const partitions = vi.mocked(session.fromPartition).mock.calls.map(([partition]) => partition);
    expect(partitions).toHaveLength(2);
    expect(new Set(partitions).size).toBe(2);
    expect(partitions.every((partition) => partition.startsWith('guest-panel:'))).toBe(true);
    expect(t.profiles.known(WORK, 's-01')).toBe(true);
    expect(t.profiles.known(WORK, 's-03')).toBe(false);
    expect(t.profiles.known(WORK, 's-04')).toBeUndefined();
  });

  it('разрешения, устройства, показ экрана, файловая система и загрузки — отказ', async () => {
    const t = setup([guest('s-01')]);
    await t.profiles.session(WORK, 's-01');
    const ses = t.made[0]!;

    const allow = vi.fn();
    ses.setPermissionRequestHandler.mock.calls[0]![0](null, 'media', allow);
    expect(allow).toHaveBeenCalledWith(false);
    expect(ses.setPermissionCheckHandler.mock.calls[0]![0]()).toBe(false);
    expect(ses.setDevicePermissionHandler.mock.calls[0]![0]()).toBe(false);
    const media = vi.fn();
    ses.setDisplayMediaRequestHandler.mock.calls[0]![0]({}, media);
    expect(media).toHaveBeenCalledWith({});
    const preventDefault = vi.fn();
    const cancel = vi.fn();
    ses.emit('will-download', { preventDefault }, { cancel });
    expect(preventDefault).toHaveBeenCalled();
    expect(cancel).toHaveBeenCalled();
    const files = vi.fn();
    ses.emit('file-system-access-restricted', {}, {}, files);
    expect(files).toHaveBeenCalledWith('deny');
  });

  it('хост сессию не знает или не отвечает — отказ, а не основной раздел; признак следует нынешней строке', async () => {
    const t = setup([guest('s-01')]);
    await expect(t.profiles.session(WORK, 's-09')).rejects.toThrow('does not know the session');
    t.state.down = true;
    await expect(t.profiles.isGuest(WORK, 's-01')).rejects.toThrow('not ready');
    t.state.down = false;
    await expect(t.profiles.isGuest(WORK, 's-01')).resolves.toBe(true);
    await t.profiles.session(WORK, 's-01');
    t.state.down = true;
    await expect(t.profiles.session(WORK, 's-01')).rejects.toThrow('not ready');
    // Молчащий хост прежний ответ не отменяет: агентов в гостевую панель по-прежнему не пускают.
    expect(t.profiles.known(WORK, 's-01')).toBe(true);
  });

  it('гостевая метка снята при работающем Desktop: профиль перестаёт быть нынешним, страницы уходят, затем очистка', async () => {
    const t = setup([guest('s-01', 'shared')]);
    await t.profiles.session(WORK, 's-01');
    let atClosing: Session | null | undefined;
    t.closing.mockImplementationOnce(() => {
      atClosing = t.profiles.current(WORK, 's-01');
      t.log.push('closing s-01');
    });
    t.state.rows = [{ id: 's-01', lifecycle: 'active' }];

    await expect(t.profiles.isGuest(WORK, 's-01')).resolves.toBe(false);
    await settle();
    expect(atClosing).toBeNull();
    expect(t.log).toEqual(['closing s-01', 'seal', 'clearStorageData', 'clearAuthCache', 'closeAllConnections', 'clearCache']);
    expect(t.profiles.known(WORK, 's-01')).toBe(false);
    expect(t.profiles.sessions()).toEqual([]);
  });

  it.each([
    ['завершение гостя', [guest('s-01', 'closed')]],
    ['Close сессии', [{ ...guest('s-01'), lifecycle: 'closed' }]],
    ['удаление сессии', []],
  ])('%s: сначала уходят страницы, затем очищается профиль', async (_name, after: Row[]) => {
    const t = setup([guest('s-01')]);
    await t.profiles.session(WORK, 's-01');
    await t.profiles.reconcile();
    expect(t.closing).not.toHaveBeenCalled();

    t.state.rows = after;
    await t.profiles.reconcile();
    await settle();
    expect(t.log).toEqual(['closing s-01', 'seal', 'clearStorageData', 'clearAuthCache', 'closeAllConnections', 'clearCache']);
    expect(t.profiles.sessions()).toEqual([]);
  });

  it('смена допуска профиль не трогает; снимок недоступен — профиль остаётся', async () => {
    const t = setup([guest('s-01')]);
    const first = await t.profiles.session(WORK, 's-01');
    for (const state of ['issued', 'shared', 'revoked', 'prepared']) {
      t.state.rows = [guest('s-01', state)];
      await t.profiles.reconcile();
    }
    t.state.down = true;
    await t.profiles.reconcile();
    expect(t.profiles.sessions()).toEqual([first]);
    expect(t.closing).not.toHaveBeenCalled();
  });

  it('профиль, заведённый после завершения, живёт до следующего завершения', async () => {
    const t = setup([guest('s-01', 'closed')]);
    await t.profiles.session(WORK, 's-01');
    await t.profiles.reconcile();
    expect(t.closing).not.toHaveBeenCalled();

    t.state.rows = [guest('s-01')];
    await t.profiles.reconcile();
    t.state.rows = [guest('s-01', 'closed')];
    await t.profiles.reconcile();
    expect(t.closing).toHaveBeenCalledWith(WORK, 's-01');
  });
});

it('запреты временной сессии: разрешения, устройства, показ экрана, файлы и загрузки — отказ; снятие убирает слушателей', () => {
  const ses = fakeSession([]);
  const release = protectGuestSession(ses as unknown as Session);
  const answer = vi.fn();
  ses.setPermissionRequestHandler.mock.calls[0]![0](null, 'media', answer);
  expect(answer).toHaveBeenLastCalledWith(false);
  expect(ses.setPermissionCheckHandler.mock.calls[0]![0]()).toBe(false);
  expect(ses.setDevicePermissionHandler.mock.calls[0]![0]()).toBe(false);
  ses.setDisplayMediaRequestHandler.mock.calls[0]![0]({}, answer);
  expect(answer).toHaveBeenLastCalledWith({});
  ses.emit('file-system-access-restricted', {}, {}, answer);
  expect(answer).toHaveBeenLastCalledWith('deny');
  const event = { preventDefault: vi.fn() };
  const item = { cancel: vi.fn() };
  ses.emit('will-download', event, item);
  expect(event.preventDefault).toHaveBeenCalledOnce();
  expect(item.cancel).toHaveBeenCalledOnce();
  release();
  expect(ses.listenerCount('will-download') + ses.listenerCount('file-system-access-restricted')).toBe(0);
});

describe('сетевая клетка профиля панели (G48, G51b)', () => {
  const policy = { allowedOrigins: ['https://invited.example'] };
  const open = { allowedOrigins: ['https://other.example'], allowPublicSites: true };
  const caged = { allowedOrigins: ['https://invited.example'], allowPublicSites: false };
  const shared = () => setup([guest('s-01', 'shared')]);
  const to = async (t: ReturnType<typeof setup>, rows: Row[]): Promise<void> => {
    t.state.rows = rows;
    await t.profiles.reconcile();
    await settle();
  };

  it('отключение и переподключение в любом порядке клетку не снимают; новый допуск меняет правила на месте', async () => {
    const t = shared();
    const first = await t.profiles.grant(WORK, 's-01', policy);
    const apply = t.cages[0]!.apply;
    await first();
    await to(t, [guest('s-01', 'shared')]);
    expect(apply.mock.calls.map(([rules]) => rules)).toEqual([caged]);
    const second = await t.profiles.grant(WORK, 's-01', policy);
    const third = await t.profiles.grant(WORK, 's-01', open);
    await second();
    await third();
    await third();
    // Перевыпуск приглашения состояние «issued» — доступ всё ещё открыт.
    await to(t, [guest('s-01', 'issued')]);
    expect(apply.mock.calls.map(([rules]) => rules)).toEqual([caged, caged, { allowedOrigins: ['https://other.example'], allowPublicSites: true }]);
  });

  it.each(['revoked', 'prepared'])('доступ по снимку стал %s — клетка снимается; следующий допуск ставит её заново', async (state) => {
    const t = shared();
    const release = await t.profiles.grant(WORK, 's-01', policy);
    await release();
    const apply = t.cages[0]!.apply;
    await to(t, [guest('s-01', state)]);
    expect(apply).toHaveBeenLastCalledWith(null);
    await to(t, [guest('s-01', state)]);
    expect(apply).toHaveBeenCalledTimes(2);
    expect(t.profiles.allows(WORK, 's-01', 'https://invited.example/')).toBe(false);
    await to(t, [guest('s-01', 'shared')]);
    await t.profiles.grant(WORK, 's-01', policy);
    expect(apply).toHaveBeenLastCalledWith(caged);
  });

  it('отзыв при идущем показе: клетка снимается только после его остановки', async () => {
    const t = shared();
    const release = await t.profiles.grant(WORK, 's-01', policy);
    const apply = t.cages[0]!.apply;
    await to(t, [guest('s-01', 'revoked')]);
    expect(apply).toHaveBeenCalledOnce();
    await release();
    expect(apply).toHaveBeenLastCalledWith(null);
  });

  it('отставший снимок, ещё не видевший доступ открытым, клетку не снимает', async () => {
    const t = setup([guest('s-01', 'revoked')]);
    const release = await t.profiles.grant(WORK, 's-01', policy);
    await release();
    await to(t, [guest('s-01', 'revoked')]);
    expect(t.cages[0]!.apply).toHaveBeenCalledOnce();
    await to(t, [guest('s-01', 'shared')]);
    await to(t, [guest('s-01', 'revoked')]);
    expect(t.cages[0]!.apply).toHaveBeenLastCalledWith(null);
  });

  it('добавляет источники, открытые владельцем до и во время доступа; служебные адреса не открывает', async () => {
    const t = shared();
    await t.profiles.opened(WORK, 's-01', 'http://localhost:5173/page?q=1');
    expect(t.cages).toEqual([]);
    const release = await t.profiles.grant(WORK, 's-01', policy);
    const apply = t.cages[0]!.apply;
    expect(apply).toHaveBeenLastCalledWith({ allowedOrigins: ['https://invited.example', 'http://localhost:5173'], allowPublicSites: false });
    await release();
    // Участник отключён, доступ открыт: клетка стоит и расширяется адресом владельца.
    await t.profiles.opened(WORK, 's-01', 'https://user:secret@docs.example/start');
    expect(apply).toHaveBeenLastCalledWith({ allowedOrigins: ['https://invited.example', 'http://localhost:5173', 'https://docs.example'], allowPublicSites: false });
    for (const url of ['http://169.254.169.254/', 'file:///etc/hosts', 'about:blank', 'not an address', 'http://localhost:5173/again']) {
      await t.profiles.opened(WORK, 's-01', url);
    }
    expect(apply).toHaveBeenCalledTimes(2);
    expect(t.profiles.ownerAllows(WORK, 's-01', 'ws://localhost:5173/socket')).toBe(true);
    expect(t.profiles.ownerAllows(WORK, 's-01', 'http://localhost:5174/')).toBe(false);
    expect(t.profiles.ownerAllows(WORK, 's-02', 'http://localhost:5173/')).toBe(false);
    await to(t, [guest('s-01', 'revoked')]);
    await t.profiles.opened(WORK, 's-01', 'http://localhost:6000/');
    expect(apply).toHaveBeenLastCalledWith(null);
  });

  it('клетка не встала — возвращаются прежние правила, а без них клетки нет', async () => {
    const t = shared();
    await t.profiles.session(WORK, 's-01');
    const apply = t.cages[0]!.apply;
    apply.mockRejectedValueOnce(new Error('synthetic proxy failure'));
    await expect(t.profiles.grant(WORK, 's-01', policy)).rejects.toThrow('synthetic proxy failure');
    expect(apply).toHaveBeenLastCalledWith(null);
    await t.profiles.grant(WORK, 's-01', policy);
    apply.mockRejectedValueOnce(new Error('synthetic proxy failure'));
    await expect(t.profiles.grant(WORK, 's-01', open)).rejects.toThrow('synthetic proxy failure');
    expect(apply).toHaveBeenLastCalledWith(caged);
    await expect(t.profiles.grant(WORK, 's-03', policy)).rejects.toThrow();
  });

  it('конец сессии запечатывает клетку до очистки профиля', async () => {
    const t = shared();
    const release = await t.profiles.grant(WORK, 's-01', policy);
    await to(t, [guest('s-01', 'closed')]);
    expect(t.log.indexOf('seal')).toBeGreaterThanOrEqual(0);
    expect(t.log.indexOf('seal')).toBeLessThan(t.log.indexOf('clearStorageData'));
    await release();
    expect(t.cages[0]!.apply).toHaveBeenCalledOnce();
  });
});

describe('исправления по R3 (G51)', () => {
  const policy = { allowedOrigins: ['https://invited.example'] };

  it('S1: после перезапуска допуск берёт из хранилища панели origin, открытый владельцем раньше', async () => {
    const home = await mkdtemp(path.join(tmpdir(), 'hh-origins-'));
    try {
      const files = { file: path.join(home, 'pages.json'), layoutsFile: path.join(home, 'layouts.json') };
      const t = setup([guest('s-01'), { id: 's-02', lifecycle: 'active' }]);
      const first = await openPageStore(files);
      const before = createGuestPanelProfiles({ store: first, snapshot: t.snapshot, closing: t.closing });
      await before.opened(WORK, 's-01', 'http://localhost:5173/page');
      // Обычной сессии гость не грозит: её адреса не копятся.
      await before.opened(WORK, 's-02', 'http://localhost:6000/');
      first.add(WORK, { kind: 'session', sessionId: 's-01' }, { url: 'http://localhost:5173/page' });
      await first.flushed();

      const second = await openPageStore(files);
      expect(second.origins(WORK, { kind: 'session', sessionId: 's-02' })).toEqual([]);
      const apply = vi.fn<GuestCage['apply']>(async () => {});
      const after = createGuestPanelProfiles({ store: second, snapshot: t.snapshot, closing: t.closing, cage: () => ({ apply, seal: async () => {} }) });
      await after.grant(WORK, 's-01', policy);
      expect(apply).toHaveBeenCalledWith({ allowedOrigins: ['https://invited.example', 'http://localhost:5173'], allowPublicSites: false });
      expect(after.ownerAllows(WORK, 's-01', 'http://localhost:5173/next')).toBe(true);
    } finally {
      await rm(home, { recursive: true, force: true });
    }
  });

  it('N1: allows — приглашения допуска и источники владельца, без клетки ничего', async () => {
    const t = setup([guest('s-01', 'shared')]);
    await t.profiles.opened(WORK, 's-01', 'http://localhost:5173/');
    expect(t.profiles.allows(WORK, 's-01', 'http://localhost:5173/')).toBe(false);
    const release = await t.profiles.grant(WORK, 's-01', policy);
    expect(t.profiles.allows(WORK, 's-01', 'https://invited.example/popup')).toBe(true);
    expect(t.profiles.allows(WORK, 's-01', 'http://localhost:5173/popup')).toBe(true);
    expect(t.profiles.allows(WORK, 's-01', 'https://other.example/popup')).toBe(false);
    await release();
    t.state.rows = [guest('s-01', 'revoked')];
    await t.profiles.reconcile();
    expect(t.profiles.allows(WORK, 's-01', 'https://invited.example/popup')).toBe(false);
  });

  it('N7: профиль, созданный для уже завершённой сессии, закрывается при её удалении', async () => {
    const t = setup([guest('s-01', 'closed')]);
    await t.profiles.session(WORK, 's-01');
    await t.profiles.reconcile();
    await settle();
    expect(t.profiles.sessions()).toHaveLength(1);
    t.state.rows = [];
    await t.profiles.reconcile();
    await settle();
    expect(t.profiles.sessions()).toEqual([]);
    expect(t.log).toEqual(['closing s-01', 'seal', 'clearStorageData', 'clearAuthCache', 'closeAllConnections', 'clearCache']);
  });
});
