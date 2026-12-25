import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { refKey } from '@parley/protocol';
import type { WorkEntry } from '@parley/core';
import type { EventName, ResponseMessage, SessionRef } from '@parley/protocol';
import type { ActivityService } from '../activity/activity-service.js';
import type { Client } from '../client.js';
import type { HostContext, RequestInfo } from '../context.js';
import { HostError } from '../errors.js';
import type { ExitInfo } from '../pty/pty-process.js';
import type { PtyHandle, PtyManager } from '../pty/pty-manager.js';
import type { WakeService } from '../wake/wake-service.js';
import type { WorksService } from '../works/works-service.js';
import { connectRaw, hello, removeHome, tempHome, waitConnected } from '../../test/helpers.js';
import type { RawMessage, TestClient } from '../../test/helpers.js';
import { fakePty } from '../../test/fake-pty.js';
import { startHost } from '../host.js';
import type { RunningHost } from '../host.js';
import { hostPaths } from '../paths.js';
import { createSwitchLock } from '../sessions/sessions-service.js';
import { createPtyHandlers } from './pty.js';
import type { PtyHandlers } from './pty.js';

type EventMessage = { event: EventName; data: unknown };

/** Клиент-заглушка: помнит все отправленные сообщения, `sendResult` решает, что вернуть. */
function fakeClient(sendResult: (message: ResponseMessage | EventMessage) => boolean = () => true): Client & {
  sent: Array<ResponseMessage | EventMessage>;
} {
  const sent: Array<ResponseMessage | EventMessage> = [];
  return {
    id: randomUUID(),
    name: 'test',
    sent,
    send(message) {
      sent.push(message);
      return sendResult(message);
    },
    writableLength: () => 0,
    close() {},
  };
}

function fakeHost(): HostContext {
  return {
    version: '0.0.0',
    startedAt: new Date().toISOString(),
    paths: { dir: '', socket: '', token: '', pid: '', log: '' },
    log: { info: () => {}, warn: () => {}, error: () => {} },
    clients: () => [],
    liveSessions: () => 0,
    broadcast: () => {},
    onShutdown: () => {},
    shutdown: async () => {},
    busy: () => {},
  };
}

function requestOf(client: Client): RequestInfo {
  return { client, host: fakeHost() };
}

/** `PtyManager`-заглушка: живые сессии и подписки эмулируются вручную из теста. */
function fakePtyManager() {
  const live = new Set<string>();
  const outputListeners = new Set<(ref: SessionRef, data: string) => void>();
  const exitListeners = new Set<(ref: SessionRef, exit: ExitInfo) => void>();
  const startListeners = new Set<(ref: SessionRef) => void>();
  const snapshotResult = { snapshot: 'SNAPSHOT', cols: 80, rows: 24 };
  const screens = new Map<string, string[]>();

  const manager: PtyManager = {
    start: (): PtyHandle => {
      throw new Error('в этом наборе тестов не используется');
    },
    get: (ref) =>
      live.has(refKey(ref))
        ? { ref, pid: 1, startedAt: 0, cols: 80, rows: 24, provider: 'codex', hasDraft: () => false, bracketedPaste: () => false }
        : undefined,
    list: () => [],
    write: vi.fn(),
    input: vi.fn(),
    resize: vi.fn(),
    snapshot: () => snapshotResult,
    screenText: vi.fn((ref: SessionRef, rows?: number) => screens.get(refKey(ref))?.slice(-(rows ?? 1000))),
    stop: async () => ({ exitCode: 0, signal: null }),
    setHostDraft: vi.fn(),
    on(event: 'output' | 'exit' | 'start' | 'draft' | 'host-draft', listener: never): () => void {
      if (event === 'output') {
        outputListeners.add(listener);
        return () => outputListeners.delete(listener);
      }
      if (event === 'exit') {
        exitListeners.add(listener);
        return () => exitListeners.delete(listener);
      }
      if (event === 'start') {
        startListeners.add(listener);
        return () => startListeners.delete(listener);
      }
      return () => {};
    },
  };

  return {
    manager,
    snapshotResult,
    /** Экран живой сессии для `screenText`: нет записи — нет сессии. */
    setScreen: (ref: SessionRef, lines: string[]) => screens.set(refKey(ref), lines),
    markLive: (ref: SessionRef) => live.add(refKey(ref)),
    emitOutput: (ref: SessionRef, data: string) => {
      for (const listener of outputListeners) listener(ref, data);
    },
    emitExit: (ref: SessionRef, exit: ExitInfo) => {
      live.delete(refKey(ref));
      for (const listener of exitListeners) listener(ref, exit);
    },
    /** Новый процесс на ref — как `sessions.resume`: сессия снова жива, слушатели `start` узнают. */
    emitStart: (ref: SessionRef) => {
      live.add(refKey(ref));
      for (const listener of startListeners) listener(ref);
    },
  };
}

function fakeActivity(): ActivityService & { markSeen: ReturnType<typeof vi.fn> } {
  return {
    start: async () => {},
    get: () => undefined,
    markSeen: vi.fn(),
    onChange: () => () => {},
    stop: async () => {},
    qwenBlocked: () => false,
  } as unknown as ActivityService & { markSeen: ReturnType<typeof vi.fn> };
}

/**
 * `WorksService`-заглушка: `entry` знает только работу w-01 проекта /tmp/project
 * с сессиями `sessions` — снимок работ хоста для проверки `activity.seen`.
 */
function fakeWorks(sessions: string[] = ['s-01']): WorksService {
  const entry = {
    projectPath: '/tmp/project',
    map: { work: { id: 'w-01' }, sessions: sessions.map((id) => ({ id })) },
  } as unknown as WorkEntry;
  return {
    entry: (projectPath: string, workId: string) =>
      projectPath === entry.projectPath && workId === 'w-01' ? entry : undefined,
  } as unknown as WorksService;
}

/** Будильник-заглушка: pty.send спрашивает только «указатель в полёте» и паузу Enter. */
function fakeWake(): Pick<WakeService, 'inFlight' | 'enterDelayMs'> {
  return { inFlight: () => false, enterDelayMs: 500 };
}

const ref = (id = 's-01'): SessionRef => ({ projectPath: '/tmp/project', workId: 'w-01', sessionId: id });

const outputEvents = (client: { sent: Array<ResponseMessage | EventMessage> }): EventMessage[] =>
  client.sent.filter((m): m is EventMessage => 'event' in m && m.event === 'pty.output');

const resyncEvents = (client: { sent: Array<ResponseMessage | EventMessage> }): EventMessage[] =>
  client.sent.filter((m): m is EventMessage => 'event' in m && m.event === 'pty.resync');

describe('createPtyHandlers', () => {
  it('guest raw input and unverified pty.send cannot bypass the conversation', async () => {
    const pty = fakePtyManager();
    pty.markLive(ref());
    const works = fakeWorks();
    works.entry('/tmp/project', 'w-01')!.map.sessions[0]!.guest = { state: 'shared' };
    const send = vi.fn(async () => ({ inserted: true, submitted: true, reason: null } as const));
    const handlers = createPtyHandlers({ pty: pty.manager, wake: fakeWake(), activity: fakeActivity(), works, send });
    const request = requestOf(fakeClient());
    handlers.ptyInput({ ref: ref(), data: '/compact\r' }, request);
    expect(pty.manager.input).not.toHaveBeenCalled();
    await expect(handlers.ptySend({ ref: ref(), text: 'unattributed', submit: true }, request))
      .resolves.toEqual({ inserted: false, submitted: false, reason: 'blocked' });
    expect(send).not.toHaveBeenCalled();
  });

  describe('guest terminal owner keyboard (G37)', () => {
    const generation = '3f6f9795-70b0-4b1d-8f1c-2a8e9f0d0001';
    let pty: ReturnType<typeof fakePtyManager>;
    let handlers: PtyHandlers;
    let activity: ReturnType<typeof fakeActivity>;

    beforeEach(() => {
      pty = fakePtyManager();
      pty.markLive(ref());
      const get = pty.manager.get;
      pty.manager.get = target => {
        const handle = get(target);
        return handle && { ...handle, guest: true, generation };
      };
      activity = fakeActivity();
      handlers = createPtyHandlers({ pty: pty.manager, wake: fakeWake(), activity, works: fakeWorks() });
    });

    it('attached local owner types into the guest PTY with a matching generation', async () => {
      const client = fakeClient();
      await handlers.ptyAttach({ ref: ref() }, requestOf(client));
      handlers.ptyInput({ ref: ref(), data: 'hello\r', generation }, requestOf(client));
      expect(pty.manager.input).toHaveBeenCalledWith(ref(), 'hello\r', expect.any(Symbol));
      expect(activity.markSeen).toHaveBeenCalledWith(ref());
    });

    it.each([
      ['a phone client', (client: Client) => ({ ...client, role: 'remote' as const }), generation, true],
      ['a guest-role client', (client: Client) => ({ ...client, role: 'guest' as const }), generation, true],
      ['a client that is not attached', (client: Client) => client, generation, false],
      ['a stale generation', (client: Client) => client, '3f6f9795-70b0-4b1d-8f1c-2a8e9f0d9999', true],
      ['an empty generation', (client: Client) => client, '', true],
    ] as const)('refuses %s', async (_label, clientOf, inputGeneration, attach) => {
      const client = fakeClient();
      if (attach) await handlers.ptyAttach({ ref: ref() }, requestOf(client));
      handlers.ptyInput({ ref: ref(), data: 'x', generation: inputGeneration }, requestOf(clientOf(client)));
      expect(pty.manager.input).not.toHaveBeenCalled();
      expect(activity.markSeen).not.toHaveBeenCalled();
    });

    it('refuses a headless guest process: no real terminal behind the handle', async () => {
      const get = pty.manager.get;
      pty.manager.get = target => {
        const handle = get(target);
        return handle && { ...handle, headless: true as const };
      };
      const client = fakeClient();
      await handlers.ptyAttach({ ref: ref() }, requestOf(client));
      handlers.ptyInput({ ref: ref(), data: 'x', generation }, requestOf(client));
      expect(pty.manager.input).not.toHaveBeenCalled();
    });

    it.each(['revoked', 'closed'] as const)('refuses a %s guest session even with a live guest PTY', async (state) => {
      const works = fakeWorks();
      works.entry('/tmp/project', 'w-01')!.map.sessions[0]!.guest = { state };
      const scoped = createPtyHandlers({ pty: pty.manager, wake: fakeWake(), activity, works });
      const client = fakeClient();
      await scoped.ptyAttach({ ref: ref() }, requestOf(client));
      scoped.ptyInput({ ref: ref(), data: 'x', generation }, requestOf(client));
      expect(pty.manager.input).not.toHaveBeenCalled();
    });

    it('refuses a guest-marked works map without the live PTY guest identity', async () => {
      // Одного снимка дерева мало: capability владельца даёт только флаг самого запуска.
      const works = fakeWorks();
      works.entry('/tmp/project', 'w-01')!.map.sessions[0]!.guest = { state: 'shared' };
      const plain = fakePtyManager();
      plain.markLive(ref());
      const get = plain.manager.get;
      plain.manager.get = target => {
        const handle = get(target);
        return handle && { ...handle, generation };
      };
      const localHandlers = createPtyHandlers({ pty: plain.manager, wake: fakeWake(), activity, works });
      const client = fakeClient();
      await localHandlers.ptyAttach({ ref: ref() }, requestOf(client));
      localHandlers.ptyInput({ ref: ref(), data: 'x', generation }, requestOf(client));
      expect(plain.manager.input).not.toHaveBeenCalled();
    });
  });

  it('guest local submits reach only the journal; phone, drafts and steer never do', async () => {
    const pty = fakePtyManager();
    pty.markLive(ref());
    const get = pty.manager.get;
    pty.manager.get = target => ({ ...get(target)!, guest: true });
    const guestSend = vi.fn(async () => ({ inserted: true, submitted: true, reason: null } as const));
    const send = vi.fn();
    const handlers = createPtyHandlers({ pty: pty.manager, wake: fakeWake(), activity: fakeActivity(), works: fakeWorks(), send, guestSend });
    const local = requestOf(fakeClient());
    const params = { ref: ref(), text: 'same message', submit: true };
    await expect(handlers.ptySend(params, local)).resolves.toMatchObject({ submitted: true });
    expect(guestSend).toHaveBeenCalledWith(params, local);
    await expect(handlers.ptySend(params, requestOf({ ...fakeClient(), role: 'remote' }))).resolves.toMatchObject({ inserted: false });
    await expect(handlers.ptySend({ ...params, submit: false }, local)).resolves.toMatchObject({ inserted: false });
    await expect(handlers.ptySend({ ...params, intent: 'steer' }, local)).resolves.toMatchObject({ inserted: false });
    expect(guestSend).toHaveBeenCalledTimes(1);
    expect(send).not.toHaveBeenCalled();
  });

  it('только сообщение местного окна может подтвердить просьбу человека; исход сообщается всегда', async () => {
    const pty = fakePtyManager();
    pty.markLive(ref());
    const settle = vi.fn();
    const sending = vi.fn(() => settle);
    const send = vi.fn(async (): Promise<SendResult> => ({ inserted: true, submitted: true, reason: null }));
    const handlers = createPtyHandlers({ pty: pty.manager, wake: fakeWake(), activity: fakeActivity(), works: fakeWorks(), send, humanRequests: { sending } });
    const local = requestOf(fakeClient());
    const params = { ref: ref(), text: 'create an agent', submit: true };
    await handlers.ptySend(params, requestOf({ ...fakeClient(), role: 'remote' }));
    await handlers.ptySend(params, requestOf({ ...fakeClient(), role: 'guest' }));
    await handlers.ptySend({ ...params, submit: false }, local);
    expect(sending).not.toHaveBeenCalled();
    await handlers.ptySend(params, local);
    expect(sending).toHaveBeenCalledWith(ref(), 'create an agent');
    expect(settle.mock.calls).toEqual([[true]]);
    send.mockResolvedValueOnce({ inserted: true, submitted: false, reason: 'input' });
    await handlers.ptySend(params, local);
    send.mockRejectedValueOnce(new Error('write failed'));
    await expect(handlers.ptySend(params, local)).rejects.toThrow('write failed');
    expect(settle.mock.calls).toEqual([[true], [false], [false]]);
  });

  it('guest terminal can be viewed locally but cannot be attached or read by phone', async () => {
    const pty = fakePtyManager();
    pty.markLive(ref());
    const get = pty.manager.get;
    pty.manager.get = target => ({ ...get(target)!, guest: true });
    const handlers = createPtyHandlers({ pty: pty.manager, wake: fakeWake(), activity: fakeActivity(), works: fakeWorks() });
    const remote = requestOf({ ...fakeClient(), role: 'remote' });
    await expect(handlers.ptyAttach({ ref: ref() }, remote)).rejects.toMatchObject({ code: 'conflict' });
    await expect(handlers.ptyScreenText({ ref: ref() }, remote)).rejects.toMatchObject({ code: 'conflict' });
    pty.emitOutput(ref(), 'synthetic private output');
    expect(handlers.attachedCount()).toBe(0);
    await expect(handlers.ptyAttach({ ref: ref() }, requestOf(fakeClient()))).resolves.toMatchObject({ snapshot: 'SNAPSHOT' });
  });

  it('pty.attach на несуществующую сессию — not_found', async () => {
    const pty = fakePtyManager();
    const handlers = createPtyHandlers({ wake: fakeWake(), pty: pty.manager, activity: fakeActivity(), works: fakeWorks() });
    const client = fakeClient();

    await expect(handlers.ptyAttach({ ref: ref() }, requestOf(client))).rejects.toBeInstanceOf(HostError);
    await expect(handlers.ptyAttach({ ref: ref() }, requestOf(client))).rejects.toMatchObject({
      code: 'not_found',
      message: 'no live PTY for session s-01',
    });
  });

  // Кусок 4.1 (спека 3.2): подключение — не просмотр. Невидимая, но подключённая
  // вкладка и окно не в фокусе больше не гасят «не просмотрено».
  it('pty.attach отдаёт снимок и «не просмотрено» не гасит', async () => {
    const pty = fakePtyManager();
    const activity = fakeActivity();
    const handlers = createPtyHandlers({ wake: fakeWake(), pty: pty.manager, activity, works: fakeWorks() });
    const sessionRef = ref();
    pty.markLive(sessionRef);
    const client = fakeClient();

    const result = await handlers.ptyAttach({ ref: sessionRef }, requestOf(client));

    expect(result).toEqual(pty.snapshotResult);
    expect(activity.markSeen).not.toHaveBeenCalled();
  });

  it('activity.seen зовёт markSeen ровно этой сессии', () => {
    const pty = fakePtyManager();
    const activity = fakeActivity();
    const handlers = createPtyHandlers({ wake: fakeWake(), pty: pty.manager, activity, works: fakeWorks(['s-01', 's-02']) });

    handlers.activitySeen({ ref: ref('s-02') }, requestOf(fakeClient()));

    expect(activity.markSeen).toHaveBeenCalledTimes(1);
    expect(activity.markSeen).toHaveBeenCalledWith(ref('s-02'));
  });

  it('activity.seen неизвестной сессии или работы — тихо, без markSeen и без исключения', () => {
    const pty = fakePtyManager();
    const activity = fakeActivity();
    const handlers = createPtyHandlers({ wake: fakeWake(), pty: pty.manager, activity, works: fakeWorks() });
    const client = fakeClient();

    expect(() => handlers.activitySeen({ ref: ref('s-09') }, requestOf(client))).not.toThrow();
    expect(() =>
      handlers.activitySeen({ ref: { ...ref(), workId: 'w-99' } }, requestOf(client)),
    ).not.toThrow();
    expect(activity.markSeen).not.toHaveBeenCalled();
    // Уведомление без ответа: клиенту ничего не ушло.
    expect(client.sent).toEqual([]);
  });

  it('поток идёт только клиенту, подключённому этой сессии — второй клиент без attach его не получает', async () => {
    const pty = fakePtyManager();
    const handlers = createPtyHandlers({ wake: fakeWake(), pty: pty.manager, activity: fakeActivity(), works: fakeWorks() });
    const sessionRef = ref();
    pty.markLive(sessionRef);

    const attached = fakeClient();
    const bystander = fakeClient();
    await handlers.ptyAttach({ ref: sessionRef }, requestOf(attached));

    pty.emitOutput(sessionRef, 'echo: hello');

    expect(outputEvents(attached)).toHaveLength(1);
    expect(outputEvents(attached)[0]?.data).toEqual({ ref: sessionRef, data: 'echo: hello' });
    expect(outputEvents(bystander)).toHaveLength(0);
  });

  it('pty.detach снимает подписку: после него клиент вывод не получает', async () => {
    const pty = fakePtyManager();
    const handlers = createPtyHandlers({ wake: fakeWake(), pty: pty.manager, activity: fakeActivity(), works: fakeWorks() });
    const sessionRef = ref();
    pty.markLive(sessionRef);
    const client = fakeClient();

    await handlers.ptyAttach({ ref: sessionRef }, requestOf(client));
    await handlers.ptyDetach({ ref: sessionRef }, requestOf(client));
    pty.emitOutput(sessionRef, 'после detach');

    expect(outputEvents(client)).toHaveLength(0);
  });

  it('dropClient снимает подписки клиента: attachedCount 0 и isAttached false', async () => {
    const pty = fakePtyManager();
    const handlers = createPtyHandlers({ wake: fakeWake(), pty: pty.manager, activity: fakeActivity(), works: fakeWorks() });
    const sessionRef = ref();
    pty.markLive(sessionRef);
    const gone = fakeClient();
    const stays = fakeClient();

    await handlers.ptyAttach({ ref: sessionRef }, requestOf(gone));
    expect(handlers.attachedCount()).toBe(1);
    expect(handlers.isAttached(sessionRef)).toBe(true);

    handlers.dropClient(gone);
    expect(handlers.attachedCount()).toBe(0);
    expect(handlers.isAttached(sessionRef)).toBe(false);

    // Второй клиент на той же сессии остаётся и после ухода первого.
    await handlers.ptyAttach({ ref: sessionRef }, requestOf(gone));
    await handlers.ptyAttach({ ref: sessionRef }, requestOf(stays));
    expect(handlers.attachedCount()).toBe(2);
    handlers.dropClient(gone);
    expect(handlers.attachedCount()).toBe(1);
    expect(handlers.isAttached(sessionRef)).toBe(true);
    pty.emitOutput(sessionRef, 'остался один');
    expect(outputEvents(stays)).toHaveLength(1);
    expect(outputEvents(gone)).toHaveLength(0);
  });

  it('backpressure: send()===false останавливает поток и шлёт pty.resync до нового attach', async () => {
    const pty = fakePtyManager();
    const handlers = createPtyHandlers({ wake: fakeWake(), pty: pty.manager, activity: fakeActivity(), works: fakeWorks() });
    const sessionRef = ref();
    pty.markLive(sessionRef);

    let deliverable = false;
    const client = fakeClient(() => deliverable);

    await handlers.ptyAttach({ ref: sessionRef }, requestOf(client));
    pty.emitOutput(sessionRef, 'кусок который не помещается');

    expect(outputEvents(client)).toHaveLength(1);
    expect(resyncEvents(client)).toHaveLength(1);

    // Поток остановлен: следующий кусок клиенту не уходит вовсе.
    pty.emitOutput(sessionRef, 'этот уже не придёт');
    expect(outputEvents(client)).toHaveLength(1);

    // Новый pty.attach восстанавливает подписку.
    deliverable = true;
    await handlers.ptyAttach({ ref: sessionRef }, requestOf(client));
    pty.emitOutput(sessionRef, 'снова течёт');
    expect(outputEvents(client)).toHaveLength(2);
  });

  it('недоставленный чанк пишет op pty.clientDropped с queuedBytes — один раз, поток остановлен', async () => {
    const pty = fakePtyManager();
    const log = { info: vi.fn(), warn: vi.fn(), error: vi.fn() };
    const handlers = createPtyHandlers({ wake: fakeWake(), pty: pty.manager, activity: fakeActivity(), works: fakeWorks(), log });
    const sessionRef = ref();
    pty.markLive(sessionRef);

    const client = { ...fakeClient(() => false), writableLength: () => 5_000_000 };
    await handlers.ptyAttach({ ref: sessionRef }, requestOf(client));
    pty.emitOutput(sessionRef, 'кусок который не помещается');
    pty.emitOutput(sessionRef, 'этот уже не придёт');

    expect(log.info).toHaveBeenCalledTimes(1);
    expect(log.info).toHaveBeenCalledWith('клиент PTY отброшен', {
      op: 'pty.clientDropped',
      ref: sessionRef,
      client: 'test',
      queuedBytes: 5_000_000,
    });
  });

  it('доставленные чанки журнал не пишут', async () => {
    const pty = fakePtyManager();
    const log = { info: vi.fn(), warn: vi.fn(), error: vi.fn() };
    const handlers = createPtyHandlers({ wake: fakeWake(), pty: pty.manager, activity: fakeActivity(), works: fakeWorks(), log });
    const sessionRef = ref();
    pty.markLive(sessionRef);
    await handlers.ptyAttach({ ref: sessionRef }, requestOf(fakeClient()));
    pty.emitOutput(sessionRef, 'доставлено');
    expect(log.info).not.toHaveBeenCalled();
  });

  it('без журнала в зависимостях отброс клиента не падает: pty.resync уходит как прежде', async () => {
    const pty = fakePtyManager();
    const handlers = createPtyHandlers({ wake: fakeWake(), pty: pty.manager, activity: fakeActivity(), works: fakeWorks() });
    const sessionRef = ref();
    pty.markLive(sessionRef);
    const client = fakeClient(() => false);
    await handlers.ptyAttach({ ref: sessionRef }, requestOf(client));
    expect(() => pty.emitOutput(sessionRef, 'не помещается')).not.toThrow();
    expect(resyncEvents(client)).toHaveLength(1);
  });

  it('выход процесса убирает подписчиков сессии', async () => {
    const pty = fakePtyManager();
    const handlers = createPtyHandlers({ wake: fakeWake(), pty: pty.manager, activity: fakeActivity(), works: fakeWorks() });
    const sessionRef = ref();
    pty.markLive(sessionRef);
    const client = fakeClient();

    await handlers.ptyAttach({ ref: sessionRef }, requestOf(client));
    pty.emitExit(sessionRef, { exitCode: 0, signal: null });
    pty.emitOutput(sessionRef, 'после выхода процесса подписки уже нет');

    expect(outputEvents(client)).toHaveLength(0);
  });

  // Раунд fix-host-resync (review-5.4-B, Critical): после sessions.resume открытая вкладка
  // молчала — подписчики ref пропадали на exit, и о новом процессе окно не узнавало.
  describe('оживление сессии: новый PTY на тот же ref', () => {
    it('attach → exit → start: клиент получает pty.resync, повторный attach даёт снимок и поток нового процесса', async () => {
      const pty = fakePtyManager();
      const handlers = createPtyHandlers({ wake: fakeWake(), pty: pty.manager, activity: fakeActivity(), works: fakeWorks() });
      const sessionRef = ref();
      pty.markLive(sessionRef);
      const client = fakeClient();

      await handlers.ptyAttach({ ref: sessionRef }, requestOf(client));
      pty.emitExit(sessionRef, { exitCode: 0, signal: null });
      expect(resyncEvents(client)).toHaveLength(0);

      pty.snapshotResult.snapshot = 'NEW PROCESS';
      pty.emitStart(sessionRef);

      expect(resyncEvents(client)).toHaveLength(1);
      expect(resyncEvents(client)[0]?.data).toEqual({ ref: sessionRef });

      const result = await handlers.ptyAttach({ ref: sessionRef }, requestOf(client));
      expect(result.snapshot).toBe('NEW PROCESS');
      pty.emitOutput(sessionRef, 'вывод нового процесса');
      expect(outputEvents(client).map((m) => m.data)).toEqual([{ ref: sessionRef, data: 'вывод нового процесса' }]);
    });

    it('после resync клиент из ожидания снят: следующий перезапуск без его attach второй resync не шлёт', async () => {
      const pty = fakePtyManager();
      const handlers = createPtyHandlers({ wake: fakeWake(), pty: pty.manager, activity: fakeActivity(), works: fakeWorks() });
      const sessionRef = ref();
      pty.markLive(sessionRef);
      const client = fakeClient();

      await handlers.ptyAttach({ ref: sessionRef }, requestOf(client));
      pty.emitExit(sessionRef, { exitCode: 0, signal: null });
      pty.emitStart(sessionRef);
      pty.emitExit(sessionRef, { exitCode: 0, signal: null });
      pty.emitStart(sessionRef);

      expect(resyncEvents(client)).toHaveLength(1);
    });

    it('pty.detach до оживления снимает клиента и из ожидания: resync ему не приходит', async () => {
      const pty = fakePtyManager();
      const handlers = createPtyHandlers({ wake: fakeWake(), pty: pty.manager, activity: fakeActivity(), works: fakeWorks() });
      const sessionRef = ref();
      pty.markLive(sessionRef);
      const stays = fakeClient();
      const leaves = fakeClient();

      await handlers.ptyAttach({ ref: sessionRef }, requestOf(stays));
      await handlers.ptyAttach({ ref: sessionRef }, requestOf(leaves));
      pty.emitExit(sessionRef, { exitCode: 0, signal: null });
      await handlers.ptyDetach({ ref: sessionRef }, requestOf(leaves));
      pty.emitStart(sessionRef);

      expect(resyncEvents(stays)).toHaveLength(1);
      expect(resyncEvents(leaves)).toHaveLength(0);
    });

    it('другой ref не затронут: его подписчик resync не получает и поток его сессии идёт дальше', async () => {
      const pty = fakePtyManager();
      const handlers = createPtyHandlers({ wake: fakeWake(), pty: pty.manager, activity: fakeActivity(), works: fakeWorks(['s-01', 's-02']) });
      const revived = ref('s-01');
      const other = ref('s-02');
      pty.markLive(revived);
      pty.markLive(other);
      const onRevived = fakeClient();
      const onOther = fakeClient();

      await handlers.ptyAttach({ ref: revived }, requestOf(onRevived));
      await handlers.ptyAttach({ ref: other }, requestOf(onOther));
      pty.emitExit(revived, { exitCode: 0, signal: null });
      pty.emitStart(revived);
      pty.emitOutput(other, 'соседняя сессия');

      expect(resyncEvents(onRevived)).toHaveLength(1);
      expect(resyncEvents(onOther)).toHaveLength(0);
      expect(outputEvents(onOther)).toHaveLength(1);
      expect(outputEvents(onRevived)).toHaveLength(0);
    });

    it('start ref, на котором никто не ждёт, — ничего никому не шлёт', async () => {
      const pty = fakePtyManager();
      const handlers = createPtyHandlers({ wake: fakeWake(), pty: pty.manager, activity: fakeActivity(), works: fakeWorks() });
      const sessionRef = ref();
      pty.markLive(sessionRef);
      const attachedLive = fakeClient();
      await handlers.ptyAttach({ ref: sessionRef }, requestOf(attachedLive));

      // Первый старт ref (sessions.create) при живом подписчике — не оживление: resync не нужен.
      pty.emitStart(ref('s-07'));

      expect(resyncEvents(attachedLive)).toHaveLength(0);
    });
  });

  it('pty.input: идёт в manager.input и помечает активность увиденной', () => {
    const pty = fakePtyManager();
    const activity = fakeActivity();
    const handlers = createPtyHandlers({ wake: fakeWake(), pty: pty.manager, activity, works: fakeWorks() });
    const sessionRef = ref();
    pty.markLive(sessionRef);

    handlers.ptyInput({ ref: sessionRef, data: 'hello\r' }, requestOf(fakeClient()));

    expect(pty.manager.input).toHaveBeenCalledWith(sessionRef, 'hello\r');
    expect(activity.markSeen).toHaveBeenCalledWith(sessionRef);
  });

  it('pty.resize: идёт в manager.resize с новыми размерами', () => {
    const pty = fakePtyManager();
    const handlers = createPtyHandlers({ wake: fakeWake(), pty: pty.manager, activity: fakeActivity(), works: fakeWorks() });
    const sessionRef = ref();
    pty.markLive(sessionRef);

    handlers.ptyResize({ ref: sessionRef, cols: 100, rows: 30 }, requestOf(fakeClient()));

    expect(pty.manager.resize).toHaveBeenCalledWith(sessionRef, 100, 30);
  });
});

describe('pty.send и замок смены модели и effort', () => {
  it('пока замок сессии взят (sessions.exclusive), pty.send отказывает blocked и ничего не пишет; соседняя сессия не страдает', async () => {
    const pty = fakePtyManager();
    pty.markLive(ref());
    const lock = createSwitchLock();
    const handlers = createPtyHandlers({
      wake: fakeWake(),
      pty: pty.manager,
      activity: fakeActivity(),
      works: fakeWorks(),
      sessions: { exclusive: lock },
    });
    let release: () => void = () => {};
    const holding = lock(ref(), () => new Promise<void>((resolve) => {
      release = resolve;
    }));

    await expect(handlers.ptySend({ ref: ref(), text: 'hi', submit: true }, requestOf(fakeClient()))).resolves.toEqual({
      inserted: false,
      submitted: false,
      reason: 'blocked',
    });
    expect(pty.manager.write).not.toHaveBeenCalled();
    release();
    await holding;
  });
});

describe('pty.screenText', () => {
  it('отдаёт строки экрана, спрошенные у менеджера с теми же ref и rows', async () => {
    const pty = fakePtyManager();
    pty.setScreen(ref(), ['a', 'b', 'c']);
    const handlers = createPtyHandlers({ wake: fakeWake(), pty: pty.manager, activity: fakeActivity(), works: fakeWorks() });

    await expect(handlers.ptyScreenText({ ref: ref(), rows: 2 }, requestOf(fakeClient()))).resolves.toEqual({
      lines: ['b', 'c'],
    });
    expect(pty.manager.screenText).toHaveBeenCalledWith(ref(), 2);
  });

  it('без rows отдаёт весь экран: screenText вызван без числа строк', async () => {
    const pty = fakePtyManager();
    pty.setScreen(ref(), ['a', 'b', 'c']);
    const handlers = createPtyHandlers({ wake: fakeWake(), pty: pty.manager, activity: fakeActivity(), works: fakeWorks() });

    await expect(handlers.ptyScreenText({ ref: ref() }, requestOf(fakeClient()))).resolves.toEqual({ lines: ['a', 'b', 'c'] });
    expect(pty.manager.screenText).toHaveBeenCalledTimes(1);
    expect((pty.manager.screenText as ReturnType<typeof vi.fn>).mock.calls[0]).toEqual([ref()]);
  });

  it('сессии нет — пустой список, без ошибки', async () => {
    const pty = fakePtyManager();
    const handlers = createPtyHandlers({ wake: fakeWake(), pty: pty.manager, activity: fakeActivity(), works: fakeWorks() });

    await expect(handlers.ptyScreenText({ ref: ref('s-09'), rows: 24 }, requestOf(fakeClient()))).resolves.toEqual({ lines: [] });
  });

  it('строки экрана не попадают в журнал хоста', async () => {
    const pty = fakePtyManager();
    pty.setScreen(ref(), ['SECRET-SCREEN-LINE']);
    const handlers = createPtyHandlers({ wake: fakeWake(), pty: pty.manager, activity: fakeActivity(), works: fakeWorks() });
    const log = { info: vi.fn(), warn: vi.fn(), error: vi.fn() };
    const request: RequestInfo = { client: fakeClient(), host: { ...fakeHost(), log } };

    await handlers.ptyScreenText({ ref: ref(), rows: 24 }, request);

    for (const method of [log.info, log.warn, log.error]) expect(JSON.stringify(method.mock.calls)).not.toContain('SECRET-SCREEN-LINE');
    expect(log.info).not.toHaveBeenCalled();
  });
});

describe('pty.send пишет журнал задержек в журнал хоста запроса', () => {
  it('отказ blocked (ни одного хука у сессии) пишет op pty.send с queueMs от requestedAt и enterMs null', async () => {
    const pty = fakePtyManager();
    pty.markLive(ref());
    const handlers = createPtyHandlers({ wake: fakeWake(), pty: pty.manager, activity: fakeActivity(), works: fakeWorks() });
    const log = { info: vi.fn(), warn: vi.fn(), error: vi.fn() };
    const request: RequestInfo = { client: fakeClient(), host: { ...fakeHost(), log } };

    await expect(
      handlers.ptySend({ ref: ref(), text: 'hi', submit: true, requestedAt: Date.now() - 400 }, request),
    ).resolves.toMatchObject({ inserted: false, reason: 'blocked' });

    expect(log.info).toHaveBeenCalledTimes(1);
    const [message, data] = log.info.mock.calls[0] as [string, Record<string, unknown>];
    expect(message).toBe('сообщение в сессию');
    expect(data).toMatchObject({ op: 'pty.send', ref: ref(), chars: 2, enterMs: null, outcome: 'blocked' });
    expect(data.queueMs as number).toBeGreaterThanOrEqual(400);
    expect(pty.manager.write).not.toHaveBeenCalled();
  });
});

describe('pty.send ставит метку ленты feed.markSent', () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  /** Обработчики с живой сессией, у которой хуки уже были после запуска процесса: отправка идёт до Enter. */
  function handlersWith(activityState: string) {
    const fake = fakePty();
    const feed = { markSent: vi.fn() };
    const activity = {
      ...fakeActivity(),
      get: () => ({ activity: { activity: activityState, lastEventAt: new Date(1000).toISOString() } }),
    } as unknown as ActivityService;
    const handlers = createPtyHandlers({ wake: fakeWake(), pty: fake.manager, activity, works: fakeWorks(), feed });
    return { handlers, feed };
  }

  it('submitted — markSent зовётся один раз с ref сессии', async () => {
    vi.useFakeTimers();
    const { handlers, feed } = handlersWith('idle');

    const sent = handlers.ptySend({ ref: ref(), text: 'hi', submit: true }, requestOf(fakeClient()));
    await vi.advanceTimersByTimeAsync(500);

    await expect(sent).resolves.toEqual({ inserted: true, submitted: true, reason: null });
    expect(feed.markSent).toHaveBeenCalledTimes(1);
    expect(feed.markSent).toHaveBeenCalledWith(ref());
  });

  it('отказ blocked и вставка без Enter — markSent не зовётся', async () => {
    vi.useFakeTimers();
    const blocked = handlersWith('blocked');
    await expect(
      blocked.handlers.ptySend({ ref: ref(), text: 'hi', submit: true }, requestOf(fakeClient())),
    ).resolves.toMatchObject({ inserted: false, submitted: false, reason: 'blocked' });
    expect(blocked.feed.markSent).not.toHaveBeenCalled();

    const typed = handlersWith('idle');
    await expect(
      typed.handlers.ptySend({ ref: ref(), text: 'hi', submit: false }, requestOf(fakeClient())),
    ).resolves.toEqual({ inserted: true, submitted: false, reason: null });
    expect(typed.feed.markSent).not.toHaveBeenCalled();
  });
});

describe('pty.send через сервер хоста (кусок 5.1)', () => {
  let hosts: RunningHost[] = [];
  let homes: string[] = [];

  afterEach(async () => {
    await Promise.all(hosts.map((h) => h.context.shutdown('test-cleanup').catch(() => {})));
    hosts = [];
    await Promise.all(homes.map((home) => removeHome(home)));
    homes = [];
  });

  async function connected(): Promise<TestClient> {
    const home = await tempHome();
    homes.push(home);
    hosts.push(await startHost({ home }));
    const token = await readFile(hostPaths(home).token, 'utf8');
    const client = connectRaw(hostPaths(home).socket);
    await waitConnected(client.socket);
    await hello(client, token);
    return client;
  }

  async function reply(client: TestClient, id: number): Promise<RawMessage> {
    for (;;) {
      const message = await client.next();
      if (message.id === id) return message;
    }
  }

  it('сессия без PTY — not_found; пустой text отвергает схема', async () => {
    const client = await connected();
    client.send({ id: 1, method: 'pty.send', params: { ref: ref(), text: 'hi', submit: true } });
    expect((await reply(client, 1)).error).toMatchObject({ code: 'not_found', message: 'session is not running' });

    client.send({ id: 2, method: 'pty.send', params: { ref: ref(), text: '', submit: true } });
    expect((await reply(client, 2)).error?.code).toBe('bad_request');
    client.close();
  });
});
