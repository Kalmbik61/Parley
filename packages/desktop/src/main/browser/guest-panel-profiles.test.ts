/** Профили панелей гостевых сессий (G46): один непостоянный профиль на сессию, запреты, закрытие по картам хоста. */
import { EventEmitter } from 'node:events';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { session, type Session } from 'electron';
import type { WorksSnapshot } from '@parley/protocol';
import { workKey } from '../../shared/work-keys.js';
import { createGuestPanelProfiles } from './guest-panel-profiles.js';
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
  return { log, state, made, snapshot, closing, profiles: createGuestPanelProfiles({ snapshot, closing }) };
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

  it('хост сессию не знает или не отвечает — отказ, а не основной раздел; признак потом берётся из памяти', async () => {
    const t = setup([guest('s-01')]);
    await expect(t.profiles.session(WORK, 's-09')).rejects.toThrow('does not know the session');
    t.state.down = true;
    await expect(t.profiles.isGuest(WORK, 's-01')).rejects.toThrow('not ready');
    t.state.down = false;
    await expect(t.profiles.isGuest(WORK, 's-01')).resolves.toBe(true);
    const asked = t.snapshot.mock.calls.length;
    await t.profiles.isGuest(WORK, 's-01');
    expect(t.snapshot.mock.calls.length).toBe(asked);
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
    expect(t.log).toEqual(['closing s-01', 'clearStorageData', 'clearAuthCache', 'closeAllConnections', 'clearCache']);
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
