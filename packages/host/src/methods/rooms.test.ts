import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  addRoom,
  addSession,
  createWork,
  HUMAN,
  PARLEY,
  readStoredMap,
  roomLead,
  setProposal,
  SYSTEM,
  transitionSession,
  unreadFor,
  updateMap,
  type WindowWorkMap,
} from '@parley/core';
import type { EventData, EventName, SessionRef } from '@parley/protocol';
import { connectRaw, hello, removeHome, tempHome, waitConnected } from '../../test/helpers.js';
import type { RawMessage, TestClient } from '../../test/helpers.js';
import type { ActivityService } from '../activity/activity-service.js';
import type { HostContext, RequestInfo } from '../context.js';
import { startHost } from '../host.js';
import type { RunningHost } from '../host.js';
import { hostPaths } from '../paths.js';
import { createPtyManager } from '../pty/pty-manager.js';
import { sendHumanLetter } from '../rooms/rooms-service.js';
import { createSessionsService } from '../sessions/sessions-service.js';
import type { WorksService } from '../works/works-service.js';
import { createRoomsArchive, roomsCreate, roomsSend } from './rooms.js';

// Каждый тест поднимает хост и ждёт письма настоящих сессий: под нагрузкой машины пяти секунд по умолчанию мало.
vi.setConfig({ testTimeout: 30_000 });

let hosts: RunningHost[] = [];
let homes: string[] = [];
let projects: string[] = [];
let clients: TestClient[] = [];

afterEach(async () => {
  for (const client of clients) client.close();
  clients = [];
  await Promise.all(hosts.map((h) => h.context.shutdown('test-cleanup').catch(() => {})));
  hosts = [];
  await Promise.all(homes.map((home) => removeHome(home)));
  homes = [];
  await Promise.all(projects.map((dir) => rm(dir, { recursive: true, force: true })));
  projects = [];
});

/**
 * Хост, клиент после `hello` и работа с тремя живыми сессиями TUI: у них нет
 * PTY хоста, и будильник их не трогает — здесь проверяются только правила
 * записи в карту и коды ответа.
 */
async function setup(): Promise<{ client: TestClient; dir: string; workId: string; ids: string[] }> {
  const home = await tempHome();
  homes.push(home);
  const running = await startHost({ home });
  hosts.push(running);
  const token = await readFile(hostPaths(home).token, 'utf8');
  const dir = await mkdtemp(path.join(tmpdir(), 'parley-rooms-project-'));
  projects.push(dir);

  const map = await createWork(dir, { title: 'Работа' });
  const ids: string[] = [];
  await updateMap(dir, map.work.id, (current) => {
    for (const label of ['один', 'два', 'три']) {
      const session = addSession(current, { provider: 'claude', label, task: 't' });
      session.launchedBy = 'tui';
      transitionSession(current, session.id, 'active');
      ids.push(session.id);
    }
  });

  const client = connectRaw(hostPaths(home).socket);
  clients.push(client);
  await waitConnected(client.socket);
  await hello(client, token);
  return { client, dir, workId: map.work.id, ids };
}

let nextId = 1;
/**
 * Чтение сокета, общее для параллельных `call()` одного клиента: ответы разбираются по id и откладываются
 * в `stash`, а не достаются чужому вызову (иначе два `call` без ожидания съедают ответы друг друга и один виснет).
 */
const readers = new WeakMap<TestClient, { stash: Map<number, RawMessage>; reading: Promise<void> | null }>();
function readerOf(client: TestClient): { stash: Map<number, RawMessage>; reading: Promise<void> | null } {
  let reader = readers.get(client);
  if (reader === undefined) {
    reader = { stash: new Map(), reading: null };
    readers.set(client, reader);
  }
  return reader;
}

/** Ответ на свой запрос: события хоста (`works.changed` и др.) идут тем же сокетом. */
async function call(client: TestClient, method: string, params: unknown): Promise<RawMessage> {
  const id = nextId;
  nextId += 1;
  const reader = readerOf(client);
  client.send({ id, method, params });
  for (;;) {
    const answer = reader.stash.get(id);
    if (answer !== undefined) {
      reader.stash.delete(id);
      return answer;
    }
    // Одно чтение за раз: остальные вызовы ждут его же и перепроверяют свой id.
    reader.reading ??= client.next().then((message) => {
      if (typeof message.id === 'number') reader.stash.set(message.id, message);
    }).finally(() => { reader.reading = null; });
    await reader.reading;
  }
}

describe('rooms.create / rooms.send', () => {
  it('rooms.create: создатель human, участники — заданные, им приглашение', async () => {
    const { client, dir, workId, ids } = await setup();
    const [a, b] = ids as [string, string];

    const response = await call(client, 'rooms.create', {
      projectPath: dir,
      workId,
      title: 'Ревью «схемы»',
      members: [a, b, a, HUMAN],
    });
    expect(response.result).toEqual({ roomId: 'r-01' });

    const map = readStoredMap(dir, workId);
    expect(map.rooms[0]).toMatchObject({ id: 'r-01', title: 'Ревью «схемы»', creator: HUMAN, members: [a, b] });
    const invites = map.messages.filter((message) => message.roomId === 'r-01');
    expect(invites.map((message) => message.to)).toEqual([[a], [b]]);
    expect(invites.every((message) => message.from === HUMAN)).toBe(true);
  });

  it('rooms.send replyTo: сохраняется у письма комнаты; чужой id, другая комната и прямое письмо — bad_request', async () => {
    const { client, dir, workId, ids } = await setup();
    const [a, b] = ids as [string, string];
    const created = await call(client, 'rooms.create', { projectPath: dir, workId, title: 'Ответы', members: [a, b] });
    expect(created.error).toBeUndefined();
    const base = { projectPath: dir, workId, kind: 'note' as const };
    const original = await call(client, 'rooms.send', { ...base, roomId: 'r-01', to: [a], text: 'исходное' });
    const originalId = (original.result as { messageId: string }).messageId;

    const ok = await call(client, 'rooms.send', { ...base, roomId: 'r-01', to: [a], text: 'ответ', replyTo: originalId });
    expect(ok.error).toBeUndefined();
    const stored = readStoredMap(dir, workId).messages.find((message) => message.id === (ok.result as { messageId: string }).messageId);
    expect(stored?.replyTo).toBe(originalId);

    const missing = await call(client, 'rooms.send', { ...base, roomId: 'r-01', to: [a], text: 'x', replyTo: 'm-9999' });
    expect(missing.error).toMatchObject({ code: 'bad_request', message: 'message m-9999 is not in room r-01' });

    const other = await call(client, 'rooms.create', { projectPath: dir, workId, title: 'Другая', members: [a] });
    expect(other.error).toBeUndefined();
    const foreign = await call(client, 'rooms.send', { ...base, roomId: 'r-02', to: [a], text: 'x', replyTo: originalId });
    expect(foreign.error).toMatchObject({ code: 'bad_request' });

    const direct = await call(client, 'rooms.send', { ...base, roomId: null, to: [a], text: 'x', replyTo: originalId });
    expect(direct.error).toMatchObject({ code: 'bad_request', message: 'replyTo works only together with a room' });
  });

  it('rooms.send: письмо от human, без лимита; без комнаты — ровно один адресат', async () => {
    const { client, dir, workId, ids } = await setup();
    const [a, b] = ids as [string, string];

    // Лимит агента — 20 писем в час; человеку он не указ.
    for (let i = 0; i < 25; i += 1) {
      const sent = await call(client, 'rooms.send', {
        projectPath: dir,
        workId,
        roomId: null,
        to: [a],
        text: `письмо ${i}`,
        kind: 'note',
      });
      expect(sent.error).toBeUndefined();
    }
    const map = readStoredMap(dir, workId);
    expect(map.messages).toHaveLength(25);
    expect(map.messages.every((message) => message.from === HUMAN && message.roomId === null)).toBe(true);

    const two = await call(client, 'rooms.send', {
      projectPath: dir,
      workId,
      roomId: null,
      to: [a, b],
      text: 'двоим',
      kind: 'note',
    });
    expect(two.error).toMatchObject({
      code: 'bad_request',
      message: 'without a room, exactly one addressee in to is required',
    });
    const none = await call(client, 'rooms.send', {
      projectPath: dir,
      workId,
      roomId: null,
      to: [],
      text: 'никому',
      kind: 'note',
    });
    expect(none.error).toMatchObject({
      code: 'bad_request',
      message: 'without a room, exactly one addressee in to is required',
    });
  });

  it('rooms.send: письмо человека на 5000 знаков проходит целиком — потолок send_message касается только агентов', async () => {
    const { client, dir, workId, ids } = await setup();
    const [a] = ids as [string];
    const text = 'ж'.repeat(5000);

    const sent = await call(client, 'rooms.send', { projectPath: dir, workId, roomId: null, to: [a], text, kind: 'note' });
    expect(sent.error).toBeUndefined();
    expect(sent.result).not.toHaveProperty('warning');

    const map = readStoredMap(dir, workId);
    expect(map.messages).toHaveLength(1);
    expect(map.messages[0]).toMatchObject({ from: HUMAN, to: [a], text });
    expect(map.messages[0]?.text).toHaveLength(5000);
  });

  it('5: rooms.send в комнату, где адресат не участник, — bad_request, письма нет', async () => {
    const { client, dir, workId, ids } = await setup();
    const [a, b, outsider] = ids as [string, string, string];
    await call(client, 'rooms.create', { projectPath: dir, workId, title: 'Двое', members: [a, b] });
    const before = (readStoredMap(dir, workId)).messages.length;

    const response = await call(client, 'rooms.send', {
      projectPath: dir,
      workId,
      roomId: 'r-01',
      to: [outsider],
      text: 'тебе',
      kind: 'question',
    });
    expect(response.error).toMatchObject({
      code: 'bad_request',
      message: `session ${outsider} is not a participant of room r-01`,
    });
    expect((readStoredMap(dir, workId)).messages).toHaveLength(before);

    const missingRoom = await call(client, 'rooms.send', {
      projectPath: dir,
      workId,
      roomId: 'r-09',
      to: [],
      text: 'в пустоту',
      kind: 'note',
    });
    expect(missingRoom.error).toMatchObject({ code: 'bad_request', message: 'room r-09 is not in the map' });

    const missingWork = await call(client, 'rooms.send', {
      projectPath: dir,
      workId: 'w-9999',
      roomId: null,
      to: [a],
      text: 'в пустоту',
      kind: 'note',
    });
    expect(missingWork.error).toMatchObject({ code: 'bad_request', message: 'workspace w-9999 does not exist' });
  });

  it('rooms.create с закрытой сессией — bad_request, комнаты нет', async () => {
    const { client, dir, workId, ids } = await setup();
    const [a, b] = ids as [string, string];
    await updateMap(dir, workId, (map) => transitionSession(map, b, 'closed'));

    const response = await call(client, 'rooms.create', {
      projectPath: dir,
      workId,
      title: 'С закрытой',
      members: [a, b],
    });
    expect(response.error).toMatchObject({ code: 'bad_request', message: `session ${b} is closed` });
    expect((readStoredMap(dir, workId)).rooms).toEqual([]);
  });

  it('sendHumanLetter: с via кладёт его в письмо, без второго параметра — без ключа', async () => {
    const { dir, workId, ids } = await setup();
    const [a] = ids as [string];
    const input = { projectPath: dir, workId, roomId: null, to: [a], text: 'письмо', kind: 'note' as const };

    await sendHumanLetter(input, { via: 'assistant' });
    await sendHumanLetter(input);

    const [first, second] = (readStoredMap(dir, workId)).messages;
    expect(first?.via).toBe('assistant');
    expect(second).toBeDefined();
    expect(second).not.toHaveProperty('via');
  });
});

/** Ещё одна живая сессия TUI в той же работе: `setup()` заводит только три. */
async function addLiveSession(dir: string, workId: string, label: string): Promise<string> {
  let id = '';
  await updateMap(dir, workId, (map) => {
    const session = addSession(map, { provider: 'claude', label, task: 't' });
    session.launchedBy = 'tui';
    transitionSession(map, session.id, 'active');
    id = session.id;
  });
  return id;
}

describe('журнал задержек: op room.create и op rooms.send', () => {
  const makeLog = () => ({ info: vi.fn(), warn: vi.fn(), error: vi.fn() });
  /** Обработчики зовутся напрямую: им нужен только журнал хоста запроса. */
  const requestWith = (log: ReturnType<typeof makeLog>): RequestInfo =>
    ({ client: {}, host: { log } }) as unknown as RequestInfo;

  it('rooms.create пишет op room.create с числом участников и ms — без названия комнаты', async () => {
    const { dir, workId, ids } = await setup();
    const [a, b] = ids as [string, string];
    const log = makeLog();

    const { roomId } = await roomsCreate({ projectPath: dir, workId, title: 'Секретное название', members: [a, b] }, requestWith(log));

    expect(log.info).toHaveBeenCalledTimes(1);
    const [message, data] = log.info.mock.calls[0] as [string, Record<string, unknown>];
    expect(message).toBe('комната создана');
    expect(data).toEqual({ op: 'room.create', roomId, members: 2, ms: expect.any(Number) });
    expect(data.ms as number).toBeGreaterThanOrEqual(0);
    expect(JSON.stringify(data)).not.toContain('Секретное');
  });

  it('rooms.send пишет op rooms.send с queueMs от requestedAt — без текста письма', async () => {
    const { dir, workId, ids } = await setup();
    const [a] = ids as [string];
    const log = makeLog();

    const { messageId } = await roomsSend(
      { projectPath: dir, workId, roomId: null, to: [a], text: 'секретный текст письма', kind: 'note', requestedAt: Date.now() - 700 },
      requestWith(log),
    );

    expect(log.info).toHaveBeenCalledTimes(1);
    const [message, data] = log.info.mock.calls[0] as [string, Record<string, unknown>];
    expect(message).toBe('письмо принято');
    expect(data).toEqual({ op: 'rooms.send', messageId, to: 1, roomId: null, queueMs: expect.any(Number), ms: expect.any(Number) });
    expect(data.queueMs as number).toBeGreaterThanOrEqual(700);
    expect(JSON.stringify(data)).not.toContain('секретный');
  });

  it('rooms.send без requestedAt — queueMs null, из будущего — 0; отказ правил комнаты записи не пишет', async () => {
    const { dir, workId, ids } = await setup();
    const [a, b] = ids as [string, string];
    const log = makeLog();

    await roomsSend({ projectPath: dir, workId, roomId: null, to: [a], text: 'x', kind: 'note' }, requestWith(log));
    expect(log.info).toHaveBeenCalledTimes(1);
    expect((log.info.mock.calls[0] as [string, Record<string, unknown>])[1].queueMs).toBeNull();

    // Метка из будущего (расхождение часов окна и хоста) даёт 0, а не отрицательное ожидание.
    log.info.mockClear();
    await roomsSend(
      { projectPath: dir, workId, roomId: null, to: [a], text: 'x', kind: 'note', requestedAt: Date.now() + 5_000 },
      requestWith(log),
    );
    expect(log.info).toHaveBeenCalledTimes(1);
    expect((log.info.mock.calls[0] as [string, Record<string, unknown>])[1].queueMs).toBe(0);

    log.info.mockClear();
    await expect(
      roomsSend({ projectPath: dir, workId, roomId: null, to: [a, b], text: 'x', kind: 'note' }, requestWith(log)),
    ).rejects.toMatchObject({ code: 'bad_request' });
    expect(log.info).not.toHaveBeenCalled();
  });
});

describe('rooms.create: ведущий и правило одной комнаты (дизайн комнат, 3.2, решение 4)', () => {
  it('ведущий по умолчанию — первый участник; повторы и человек в счёт не идут', async () => {
    const { client, dir, workId, ids } = await setup();
    const [a, b] = ids as [string, string];

    await call(client, 'rooms.create', { projectPath: dir, workId, title: 'Двое', members: [HUMAN, b, a, b] });

    const room = (readStoredMap(dir, workId)).rooms[0];
    expect(room).toMatchObject({ members: [b, a], lead: b, proposal: null });
  });

  it('явный ведущий записывается', async () => {
    const { client, dir, workId, ids } = await setup();
    const [a, b] = ids as [string, string];

    const response = await call(client, 'rooms.create', {
      projectPath: dir,
      workId,
      title: 'Двое',
      members: [a, b],
      lead: b,
    });

    expect(response.result).toEqual({ roomId: 'r-01' });
    expect((readStoredMap(dir, workId)).rooms[0]?.lead).toBe(b);
  });

  it('ведущий не из участников или человек — bad_request, комнаты нет', async () => {
    const { client, dir, workId, ids } = await setup();
    const [a, b, outsider] = ids as [string, string, string];

    for (const lead of [outsider, HUMAN, 's-99']) {
      const response = await call(client, 'rooms.create', {
        projectPath: dir,
        workId,
        title: 'Двое',
        members: [a, b],
        lead,
      });
      expect(response.error).toMatchObject({
        code: 'bad_request',
        message: `lead ${lead} is not a participant of the room`,
      });
    }
    expect((readStoredMap(dir, workId)).rooms).toEqual([]);
  });

  it('участники нового круга уходят из прочих комнат работы; ушедший ведущий оставляет lead: null', async () => {
    const { client, dir, workId, ids } = await setup();
    const [a, b, c] = ids as [string, string, string];
    await call(client, 'rooms.create', { projectPath: dir, workId, title: 'Первая', members: [a, b], lead: b });

    await call(client, 'rooms.create', { projectPath: dir, workId, title: 'Вторая', members: [b, c] });

    const map = readStoredMap(dir, workId);
    expect(map.rooms[0]).toMatchObject({ id: 'r-01', members: [a], lead: null });
    expect(roomLead(map.rooms[0] as NonNullable<(typeof map.rooms)[0]>)).toBe(a);
    expect(map.rooms[1]).toMatchObject({ id: 'r-02', members: [b, c], lead: b });
  });

  it('приглашения участникам уходят, как прежде, и правило комнат их не отменяет', async () => {
    const { client, dir, workId, ids } = await setup();
    const [a, b] = ids as [string, string];
    await call(client, 'rooms.create', { projectPath: dir, workId, title: 'Двое', members: [a, b] });

    const map = readStoredMap(dir, workId);
    expect(unreadFor(map, a)).toHaveLength(1);
    expect(unreadFor(map, b)).toHaveLength(1);
  });

  it('origin: первой строкой ленты — системное «Room created from @s02 and @s01», следом приглашения', async () => {
    const { client, dir, workId, ids } = await setup();
    const [a, b] = ids as [string, string];

    const response = await call(client, 'rooms.create', {
      projectPath: dir,
      workId,
      title: 'Двое',
      members: [a, b],
      lead: b,
      origin: [b, a],
    });

    expect(response.error).toBeUndefined();
    const map = readStoredMap(dir, workId);
    const feed = map.messages.filter((message) => message.roomId === 'r-01');
    expect(feed[0]).toMatchObject({ from: SYSTEM, to: [HUMAN], kind: 'note', text: 'Room created from @s02 and @s01' });
    expect(feed.slice(1).map((message) => [message.from, message.to])).toEqual([
      [HUMAN, [a]],
      [HUMAN, [b]],
    ]);
    // Строка никого не будит: у сессий непрочитанным остаётся одно приглашение.
    expect(unreadFor(map, a)).toHaveLength(1);
    expect(unreadFor(map, b)).toHaveLength(1);
  });

  it('origin не из участников, из одной сессии дважды или с человеком — bad_request, комнаты нет', async () => {
    const { client, dir, workId, ids } = await setup();
    const [a, b, outsider] = ids as [string, string, string];

    for (const origin of [[a, outsider], [a, a], [a, HUMAN], ['s-99', b]]) {
      const response = await call(client, 'rooms.create', {
        projectPath: dir,
        workId,
        title: 'Двое',
        members: [a, b],
        origin,
      });
      expect(response.error).toMatchObject({
        code: 'bad_request',
        message: 'origin: two different sessions among the room participants',
      });
    }
    const map = readStoredMap(dir, workId);
    expect(map.rooms).toEqual([]);
    expect(map.messages).toEqual([]);
  });

  it('quiet: приглашений нет, лента комнаты пуста, участникам читать нечего — тихий старт', async () => {
    const { client, dir, workId, ids } = await setup();
    const [a, b] = ids as [string, string];

    const response = await call(client, 'rooms.create', {
      projectPath: dir,
      workId,
      title: 'Двое',
      members: [a, b],
      quiet: true,
    });

    expect(response.result).toEqual({ roomId: 'r-01' });
    const map = readStoredMap(dir, workId);
    expect(map.rooms[0]).toMatchObject({ id: 'r-01', members: [a, b], lead: a });
    expect(map.messages.filter((message) => message.roomId === 'r-01')).toEqual([]);
    expect(unreadFor(map, a)).toEqual([]);
    expect(unreadFor(map, b)).toEqual([]);

    // Комната работает и без приглашений: задача «всем» доходит до каждого.
    await call(client, 'rooms.send', { projectPath: dir, workId, roomId: 'r-01', to: [], text: 'задача', kind: 'note' });
    const after = readStoredMap(dir, workId);
    expect(unreadFor(after, a)).toHaveLength(1);
    expect(unreadFor(after, b)).toHaveLength(1);
  });

  it('quiet вместе с origin: строка происхождения есть, приглашений нет; quiet: false — приглашения как прежде', async () => {
    const { client, dir, workId, ids } = await setup();
    const [a, b, c] = ids as [string, string, string];

    await call(client, 'rooms.create', { projectPath: dir, workId, title: 'Тихая', members: [a, b], origin: [a, b], quiet: true });
    let map = readStoredMap(dir, workId);
    expect(map.messages.map((message) => [message.roomId, message.from, message.text])).toEqual([
      ['r-01', SYSTEM, 'Room created from @s01 and @s02'],
    ]);

    await call(client, 'rooms.create', { projectPath: dir, workId, title: 'Громкая', members: [b, c], quiet: false });
    map = readStoredMap(dir, workId);
    expect(map.messages.filter((message) => message.roomId === 'r-02').map((message) => message.to)).toEqual([[b], [c]]);
  });
});

describe('rooms.create: режим и снимок рецепта (спека рецептов, 6.2–6.4)', () => {
  const recipe = { id: 'project:pay', name: 'Payments', playbook: 'Step one.\nStep two.' };
  const parleyLetters = (map: WindowWorkMap) => map.messages.filter((message) => message.from === PARLEY);
  // Верхняя граница, а не пауза: письмо ведущему идёт по событию карты, а под нагрузкой оно приходит с запозданием.
  const waitFor = async (check: () => Promise<boolean>): Promise<void> => {
    const deadline = Date.now() + 20_000;
    while (Date.now() < deadline) {
      if (await check()) return;
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    throw new Error('не дождались условия');
  };

  it('режим и снимок ложатся в комнату; ведущему, ещё не запущенному, письмо не нужно: плейбук придёт слоем', async () => {
    const { client, dir, workId, ids } = await setup();
    const [a, b] = ids as [string, string];
    let pending = '';
    await updateMap(dir, workId, (map) => { pending = addSession(map, { provider: 'claude', label: 'ждёт', task: 't' }).id; });
    const response = await call(client, 'rooms.create', { projectPath: dir, workId, title: 'Р', members: [pending, a, b], mode: 'verified', recipe, lead: pending });
    expect(response.result).toEqual({ roomId: 'r-01' });
    await new Promise((resolve) => setTimeout(resolve, 400));
    const map = readStoredMap(dir, workId);
    expect(map.rooms[0]).toMatchObject({ mode: 'verified', recipe, recipeLeadNotified: pending });
    expect(parleyLetters(map)).toEqual([]);
  });

  it('ведущий запущен до комнаты (сессии созданы раньше): слой он получил без рецепта, плейбук приходит письмом ровно один раз', async () => {
    const { client, dir, workId, ids } = await setup();
    const [a, b] = ids as [string, string];
    await call(client, 'rooms.create', { projectPath: dir, workId, title: 'Р', members: [a, b], recipe, quiet: true });
    await waitFor(async () => parleyLetters(readStoredMap(dir, workId)).length === 1);
    await call(client, 'rooms.send', { projectPath: dir, workId, roomId: 'r-01', to: [], text: 'задача', kind: 'note' });
    await new Promise((resolve) => setTimeout(resolve, 400));
    const map = readStoredMap(dir, workId);
    expect(parleyLetters(map)).toHaveLength(1);
    expect(parleyLetters(map)[0]).toMatchObject({ to: [a], roomId: 'r-01', text: 'Recipe: Payments — you lead this room.\nStep one.\nStep two.' });
    expect(map.rooms[0]).toMatchObject({ recipe, recipeLeadNotified: a });
    expect(unreadFor(map, b).some((message) => message.from === PARLEY)).toBe(false);
  });

  it('без mode и recipe комната свободная и без рецепта; снимок с лишним полем — отказ запроса', async () => {
    const { client, dir, workId, ids } = await setup();
    const [a, b] = ids as [string, string];
    const bad = await call(client, 'rooms.create', { projectPath: dir, workId, title: 'Р', members: [a, b], recipe: { ...recipe, extra: 1 } });
    expect(bad.error).toBeDefined();
    expect((readStoredMap(dir, workId)).rooms).toEqual([]);
    await call(client, 'rooms.create', { projectPath: dir, workId, title: 'Р', members: [a, b] });
    expect((readStoredMap(dir, workId)).rooms[0]).toMatchObject({ mode: 'free', recipe: null });
  });

  it('закрытого ведущего заменяет первый живой: письмо с исходным снимком уходит только ему и ровно один раз', async () => {
    const { client, dir, workId, ids } = await setup();
    const [a, b, c] = ids as [string, string, string];
    await call(client, 'rooms.create', { projectPath: dir, workId, title: 'Р', members: [a, b, c], recipe, quiet: true });
    await waitFor(async () => parleyLetters(readStoredMap(dir, workId)).length === 1);
    await updateMap(dir, workId, (map) => { transitionSession(map, a, 'closed'); });
    await waitFor(async () => parleyLetters(readStoredMap(dir, workId)).length === 2);
    // Ещё несколько изменений карты подряд: второго письма нет.
    await call(client, 'rooms.send', { projectPath: dir, workId, roomId: 'r-01', to: [], text: 'задача', kind: 'note' });
    await call(client, 'rooms.send', { projectPath: dir, workId, roomId: 'r-01', to: [], text: 'ещё', kind: 'note' });
    await new Promise((resolve) => setTimeout(resolve, 400));
    const map = readStoredMap(dir, workId);
    const letters = parleyLetters(map);
    expect(letters).toHaveLength(2);
    expect(letters[1]).toMatchObject({ to: [b], roomId: 'r-01', text: 'Recipe: Payments — you lead this room.\nStep one.\nStep two.' });
    expect(map.rooms[0]).toMatchObject({ recipe, recipeLeadNotified: b });
    expect(unreadFor(map, c).some((message) => message.from === PARLEY)).toBe(false);
  });
});

describe('rooms.addMember', () => {
  async function withRooms(): Promise<{
    client: TestClient;
    dir: string;
    workId: string;
    ids: string[];
    fourth: string;
  }> {
    const context = await setup();
    const [a, b, c] = context.ids as [string, string, string];
    await call(context.client, 'rooms.create', {
      projectPath: context.dir,
      workId: context.workId,
      title: 'Возвраты',
      members: [a, b],
      lead: a,
    });
    await call(context.client, 'rooms.create', {
      projectPath: context.dir,
      workId: context.workId,
      title: 'Ревью',
      members: [c],
    });
    const fourth = await addLiveSession(context.dir, context.workId, 'четыре');
    return { ...context, fourth };
  }

  it('сессия входит в комнату; ответ — id системной строки «@s04 joined the room»', async () => {
    const { client, dir, workId, fourth } = await withRooms();

    const response = await call(client, 'rooms.addMember', { projectPath: dir, workId, roomId: 'r-01', sessionId: fourth });

    const map = readStoredMap(dir, workId);
    expect(map.rooms[0]?.members).toContain(fourth);
    // Первым от system идёт прямая записка новичку (roomId null), строка ленты — в комнате.
    const line = map.messages.find((message) => message.from === SYSTEM && message.roomId === 'r-01');
    expect(response.result).toEqual({ messageId: line?.id });
    expect(line).toMatchObject({ roomId: 'r-01', kind: 'note', text: '@s04 joined the room' });
  });

  it('уводит сессию из прочих комнат работы: она остаётся в одной', async () => {
    const { client, dir, workId, ids } = await withRooms();
    const [, b] = ids as [string, string];

    await call(client, 'rooms.addMember', { projectPath: dir, workId, roomId: 'r-02', sessionId: b });

    const map = readStoredMap(dir, workId);
    expect(map.rooms[0]?.members).not.toContain(b);
    expect(map.rooms[1]?.members).toContain(b);
    const homes = map.rooms.filter((room) => room.members.includes(b));
    expect(homes.map((room) => room.id)).toEqual(['r-02']);
  });

  it('системная строка никого не будит; новичку приходит одна записка от system, остальным непрочитанного не прибавилось', async () => {
    const { client, dir, workId, ids, fourth } = await withRooms();
    const before = (readStoredMap(dir, workId)).messages.length;

    await call(client, 'rooms.addMember', { projectPath: dir, workId, roomId: 'r-01', sessionId: fourth });

    const map = readStoredMap(dir, workId);
    // Два письма: записка новичку и строка ленты.
    expect(map.messages).toHaveLength(before + 2);
    for (const id of ids) {
      expect(unreadFor(map, id).every((message) => message.from !== SYSTEM)).toBe(true);
    }
    const mine = unreadFor(map, fourth);
    expect(mine).toHaveLength(1);
    expect(mine[0]).toMatchObject({ from: SYSTEM, roomId: null, to: [fourth] });
  });

  it('уже участник, закрытая сессия, нет комнаты, сессии или работы — bad_request, карта не тронута', async () => {
    const { client, dir, workId, ids, fourth } = await withRooms();
    const [a] = ids as [string];
    const closed = await addLiveSession(dir, workId, 'закрытая');
    await updateMap(dir, workId, (map) => transitionSession(map, closed, 'closed'));
    const before = JSON.stringify(readStoredMap(dir, workId));

    const cases: Array<Record<string, string>> = [
      { roomId: 'r-01', sessionId: a },
      { roomId: 'r-01', sessionId: closed },
      { roomId: 'r-01', sessionId: 's-99' },
      { roomId: 'r-09', sessionId: fourth },
      { roomId: 'r-01', sessionId: fourth, workId: 'w-9999' },
    ];
    for (const extra of cases) {
      const response = await call(client, 'rooms.addMember', { projectPath: dir, workId, ...extra });
      expect(response.error?.code).toBe('bad_request');
    }
    expect(JSON.stringify(readStoredMap(dir, workId))).toBe(before);
  });

  it('старая карта: сессия в двух комнатах читается, уходит из обеих; чужие комнаты не переписываются', async () => {
    const { client, dir, workId, ids } = await setup();
    const [a, b, c] = ids as [string, string, string];
    // Комнаты «до ведущего»: без lead и proposal, обе с одними и теми же участниками.
    await updateMap(dir, workId, (map) => {
      for (const title of ['Старая', 'Ещё старая']) {
        const room = addRoom(map, { title, creator: HUMAN, members: [a, b] });
        delete (room as unknown as Record<string, unknown>)['lead'];
        delete (room as unknown as Record<string, unknown>)['proposal'];
      }
      addRoom(map, { title: 'Новая', creator: HUMAN, members: [c] });
    });
    // Строки базы собираются заново (`readStoredMap`), без кэша процесса: у старых комнат ведущего нет.
    const raw = readStoredMap(dir, workId);
    expect(raw.rooms.slice(0, 2).every((room) => room.lead === null)).toBe(true);

    const response = await call(client, 'rooms.addMember', { projectPath: dir, workId, roomId: 'r-03', sessionId: a });
    expect(response.error).toBeUndefined();

    const map = readStoredMap(dir, workId);
    // `a` ушёл из обеих старых комнат; `b` там, где был, — чужих участников правило не трогает.
    expect(map.rooms[0]?.members).toEqual([b]);
    expect(map.rooms[1]?.members).toEqual([b]);
    expect(map.rooms[2]?.members).toEqual([c, a]);
  });

  it('старая карта: бросок на позднюю комнату, где сессия тоже участница, лечит карту; повтор — уже участник', async () => {
    const { client, dir, workId, ids } = await setup();
    const [a, b] = ids as [string, string];
    // Сайдбар ставит `a` в раннюю комнату (самый ранний createdAt); бросок на позднюю, где она
    // по записи тоже участница, — единственный способ оставить её в одной.
    await updateMap(dir, workId, (map) => {
      for (const title of ['Ранняя', 'Поздняя']) {
        const room = addRoom(map, { title, creator: HUMAN, members: [a, b] });
        delete (room as unknown as Record<string, unknown>)['lead'];
        delete (room as unknown as Record<string, unknown>)['proposal'];
      }
    });

    const response = await call(client, 'rooms.addMember', { projectPath: dir, workId, roomId: 'r-02', sessionId: a });

    expect(response.error).toBeUndefined();
    const map = readStoredMap(dir, workId);
    expect(map.rooms[0]?.members).toEqual([b]);
    // В целевой комнате запись одна, а не две.
    expect(map.rooms[1]?.members).toEqual([a, b]);
    expect(map.rooms.filter((room) => room.members.includes(a)).map((room) => room.id)).toEqual(['r-02']);
    expect(map.messages.at(-1)).toMatchObject({ roomId: 'r-02', from: SYSTEM, text: '@s01 joined the room' });
    expect(response.result).toEqual({ messageId: map.messages.at(-1)?.id });

    // Теперь она нигде больше не состоит: тот же бросок — «уже участник».
    const again = await call(client, 'rooms.addMember', { projectPath: dir, workId, roomId: 'r-02', sessionId: a });
    expect(again.error?.code).toBe('bad_request');
  });
});

describe('rooms.returnMember', () => {
  async function withRoom(): Promise<{
    client: TestClient;
    dir: string;
    workId: string;
    ids: string[];
  }> {
    const context = await setup();
    const [a, b] = context.ids as [string, string];
    await call(context.client, 'rooms.create', {
      projectPath: context.dir,
      workId: context.workId,
      title: 'Возвраты',
      members: [a, b],
      lead: a,
    });
    return context;
  }

  it('сессия выходит из комнаты; ответ — id системной строки «@s02 left the room»', async () => {
    const { client, dir, workId, ids } = await withRoom();
    const [, b] = ids as [string, string];

    const response = await call(client, 'rooms.returnMember', { projectPath: dir, workId, roomId: 'r-01', sessionId: b });

    const map = readStoredMap(dir, workId);
    expect(map.rooms[0]?.members).toEqual([ids[0]]);
    const line = map.messages.find((message) => message.from === SYSTEM);
    expect(response.result).toEqual({ messageId: line?.id });
    expect(line).toMatchObject({ roomId: 'r-01', kind: 'note', text: '@s02 left the room' });
  });

  it('нет комнаты, сессии или сессия не участник — bad_request, карта не тронута', async () => {
    const { client, dir, workId, ids, fourth } = await withRoom();
    const [a] = ids as [string, string];
    const before = JSON.stringify(readStoredMap(dir, workId));

    const cases: Array<Record<string, string>> = [
      { roomId: 'r-09', sessionId: a },
      { roomId: 'r-01', sessionId: 's-99' },
      { roomId: 'r-01', sessionId: fourth },
    ];
    for (const extra of cases) {
      const response = await call(client, 'rooms.returnMember', { projectPath: dir, workId, ...extra });
      expect(response.error?.code).toBe('bad_request');
    }
    expect(JSON.stringify(readStoredMap(dir, workId))).toBe(before);
  });
});

describe('rooms.resolveProposal', () => {
  /** Комната r-01 {a, b, c} с ведущим a и решением p-01 в слоте. */
  async function withProposal(): Promise<{
    client: TestClient;
    dir: string;
    workId: string;
    ids: string[];
    base: { projectPath: string; workId: string; roomId: string; proposalId: string };
  }> {
    const context = await setup();
    const [a, b, c] = context.ids as [string, string, string];
    await call(context.client, 'rooms.create', {
      projectPath: context.dir,
      workId: context.workId,
      title: 'Возвраты',
      members: [a, b, c],
      lead: a,
    });
    await updateMap(context.dir, context.workId, (map) => {
      setProposal(map, 'r-01', a, 'Итог: контракт, потом код. @s02 — код.');
    });
    return {
      ...context,
      base: { projectPath: context.dir, workId: context.workId, roomId: 'r-01', proposalId: 'p-01' },
    };
  }

  it('accept: decision от ведущего, системная строка и письмо ведущему; слот пуст', async () => {
    const { client, dir, workId, ids, base } = await withProposal();
    const [a] = ids as [string];
    const before = (readStoredMap(dir, workId)).messages.length;

    const response = await call(client, 'rooms.resolveProposal', { ...base, action: 'accept' });

    const map = readStoredMap(dir, workId);
    const fresh = map.messages.slice(before);
    expect(fresh.map((message) => [message.from, message.kind, message.text])).toEqual([
      [a, 'decision', 'Итог: контракт, потом код. @s02 — код.'],
      [SYSTEM, 'note', 'You accepted the decision'],
      [HUMAN, 'note', 'Decision accepted.'],
    ]);
    expect(response.result).toEqual({ messageId: fresh[0]?.id });
    expect(fresh[2]?.to).toEqual([a]);
    expect(map.rooms[0]?.proposal).toBeNull();
  });

  it('return с заметкой: письмо человека ведущему, без заметки — «Returned for rework.»', async () => {
    const { client, dir, workId, ids, base } = await withProposal();
    const [a] = ids as [string];

    const first = await call(client, 'rooms.resolveProposal', { ...base, action: 'return', note: 'Контракт первым.' });
    let map = readStoredMap(dir, workId);
    expect(map.messages.at(-1)).toMatchObject({
      id: (first.result as { messageId: string }).messageId,
      from: HUMAN,
      to: [a],
      text: 'Returned for rework: Контракт первым.',
    });
    expect(map.rooms[0]?.proposal).toBeNull();

    await updateMap(dir, workId, (current) => {
      setProposal(current, 'r-01', a, 'переделал');
    });
    await call(client, 'rooms.resolveProposal', { ...base, proposalId: 'p-02', action: 'return' });
    map = readStoredMap(dir, workId);
    expect(map.messages.at(-1)?.text).toBe('Returned for rework.');
  });

  it('устаревший proposalId — conflict, карта не тронута', async () => {
    const { client, dir, workId, base } = await withProposal();
    const before = JSON.stringify(readStoredMap(dir, workId));

    const response = await call(client, 'rooms.resolveProposal', { ...base, proposalId: 'p-99', action: 'accept' });

    expect(response.error?.code).toBe('conflict');
    expect(JSON.stringify(readStoredMap(dir, workId))).toBe(before);
  });

  it('повтор Accept — conflict и ни одного дубля сообщений', async () => {
    const { client, dir, workId, base } = await withProposal();
    await call(client, 'rooms.resolveProposal', { ...base, action: 'accept' });
    const after = (readStoredMap(dir, workId)).messages.length;

    const again = await call(client, 'rooms.resolveProposal', { ...base, action: 'accept' });
    const afterReturn = await call(client, 'rooms.resolveProposal', { ...base, action: 'return', note: 'поздно' });

    expect(again.error?.code).toBe('conflict');
    expect(afterReturn.error?.code).toBe('conflict');
    expect((readStoredMap(dir, workId)).messages).toHaveLength(after);
  });

  it('два Accept подряд без ожидания ответа: проходит ровно один', async () => {
    const { client, dir, workId, base } = await withProposal();
    const before = (readStoredMap(dir, workId)).messages.length;

    const [one, two] = await Promise.all([
      call(client, 'rooms.resolveProposal', { ...base, action: 'accept' }),
      call(client, 'rooms.resolveProposal', { ...base, action: 'accept' }),
    ]);

    // `sort()` уносит undefined в конец при любом порядке ответов — считаем исходы, а не порядок.
    const codes = [one.error?.code, two.error?.code];
    expect(codes.filter((code) => code === undefined)).toHaveLength(1);
    expect(codes.filter((code) => code === 'conflict')).toHaveLength(1);
    const map = readStoredMap(dir, workId);
    // decision, системная строка и письмо ведущему — по одному разу.
    expect(map.messages).toHaveLength(before + 3);
    expect(map.messages.filter((message) => message.kind === 'decision')).toHaveLength(1);
  });

  it('новое письмо человека всем, пока решение ждёт, слот не трогает: тот же id и rev, Accept по нему проходит', async () => {
    const { client, dir, workId, base } = await withProposal();
    const before = (readStoredMap(dir, workId)).rooms[0]?.proposal;
    expect(before).toMatchObject({ id: 'p-01', rev: 0 });

    const sent = await call(client, 'rooms.send', {
      projectPath: dir,
      workId,
      roomId: 'r-01',
      to: [],
      text: 'ещё вопрос всем',
      kind: 'note',
    });

    expect(sent.error).toBeUndefined();
    expect((readStoredMap(dir, workId)).rooms[0]?.proposal).toEqual(before);
    const accepted = await call(client, 'rooms.resolveProposal', { ...base, action: 'accept' });
    expect(accepted.error).toBeUndefined();
  });

  it('rev: карточка прежней версии — conflict, свежей — проходит; без rev — как раньше', async () => {
    const { client, dir, workId, ids, base } = await withProposal();
    const [a] = ids as [string];
    // Ведущий заменил текст, пока человек смотрел на карточку rev 0: id тот же, rev 1.
    await updateMap(dir, workId, (map) => {
      setProposal(map, 'r-01', a, 'Итог, версия 2.');
    });
    const before = JSON.stringify(readStoredMap(dir, workId));

    const stale = await call(client, 'rooms.resolveProposal', { ...base, action: 'accept', rev: 0 });
    const staleReturn = await call(client, 'rooms.resolveProposal', { ...base, action: 'return', note: 'x', rev: 0 });
    expect([stale.error?.code, staleReturn.error?.code]).toEqual(['conflict', 'conflict']);
    expect(JSON.stringify(readStoredMap(dir, workId))).toBe(before);

    const fresh = await call(client, 'rooms.resolveProposal', { ...base, action: 'accept', rev: 1 });
    expect(fresh.error).toBeUndefined();
    const map = readStoredMap(dir, workId);
    expect(map.messages.find((message) => message.kind === 'decision')?.text).toBe('Итог, версия 2.');
  });

  it('rev не число или отрицательный — bad_request (схема), а не conflict', async () => {
    const { client, dir, workId, base } = await withProposal();
    const before = JSON.stringify(readStoredMap(dir, workId));

    for (const rev of [-1, 1.5, '0']) {
      const response = await call(client, 'rooms.resolveProposal', { ...base, action: 'accept', rev });
      expect(response.error?.code).toBe('bad_request');
    }
    expect(JSON.stringify(readStoredMap(dir, workId))).toBe(before);
  });

  it('ведущий закрылся, пока решение ждало: письмо о принятии уходит живому ведущему', async () => {
    const { client, dir, workId, ids, base } = await withProposal();
    const [a, b] = ids as [string, string];
    await updateMap(dir, workId, (map) => transitionSession(map, a, 'closed'));

    const response = await call(client, 'rooms.resolveProposal', { ...base, action: 'accept' });

    expect(response.error).toBeUndefined();
    const map = readStoredMap(dir, workId);
    expect(map.messages.find((message) => message.kind === 'decision')?.from).toBe(a);
    // Последним в ленте — письмо о принятии; приглашения при создании комнаты шли раньше.
    expect(map.messages.at(-1)).toMatchObject({ from: HUMAN, to: [b], text: 'Decision accepted.' });
  });

  it('нет решения в слоте — conflict, а нет комнаты, работы или заметка длиннее 4000 — bad_request', async () => {
    const { client, dir, workId, base } = await withProposal();
    await call(client, 'rooms.resolveProposal', { ...base, action: 'accept' });

    const empty = await call(client, 'rooms.resolveProposal', { ...base, action: 'accept' });
    expect(empty.error?.code).toBe('conflict');

    const noRoom = await call(client, 'rooms.resolveProposal', { ...base, roomId: 'r-09', action: 'accept' });
    const noWork = await call(client, 'rooms.resolveProposal', { ...base, workId: 'w-9999', action: 'accept' });
    const tooLong = await call(client, 'rooms.resolveProposal', {
      ...base,
      action: 'return',
      note: 'я'.repeat(4001),
    });
    expect([noRoom, noWork, tooLong].map((response) => response.error?.code)).toEqual([
      'bad_request',
      'bad_request',
      'bad_request',
    ]);
    expect((readStoredMap(dir, workId)).rooms[0]?.proposal).toBeNull();
  });
});

describe('rooms.rename / rooms.setLead / rooms.delete: управление комнатой из сайдбара', () => {
  const recipe = { id: 'project:pay', name: 'Payments', playbook: 'Step one.' };
  const parleyLetters = (map: WindowWorkMap) => map.messages.filter((message) => message.from === PARLEY);
  const waitFor = async (check: () => Promise<boolean>): Promise<void> => {
    const deadline = Date.now() + 20_000;
    while (Date.now() < deadline) {
      if (await check()) return;
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    throw new Error('не дождались условия');
  };

  /** Комната r-01 {a, b} с ведущим a и прямое письмо человека c — его ни одно действие с комнатой не трогает. */
  async function withRoom(extra: Record<string, unknown> = {}) {
    const context = await setup();
    const [a, b, c] = context.ids as [string, string, string];
    await call(context.client, 'rooms.create', { projectPath: context.dir, workId: context.workId, title: 'Возвраты', members: [a, b], lead: a, ...extra });
    await call(context.client, 'rooms.send', { projectPath: context.dir, workId: context.workId, roomId: null, to: [c], text: 'прямое', kind: 'note' });
    return { ...context, base: { projectPath: context.dir, workId: context.workId, roomId: 'r-01' } };
  }

  it('rooms.setOwner assigns and clears ownership without changing members, lead or history', async () => {
    const { client, dir, workId, ids, base } = await withRoom();
    const before = readStoredMap(dir, workId);
    const owner = ids[2]!;
    expect((await call(client, 'rooms.setOwner', { ...base, sessionId: owner })).result).toEqual({ ok: true });
    const assigned = readStoredMap(dir, workId);
    expect(assigned.rooms[0]).toEqual({ ...before.rooms[0], ownerId: owner });
    expect(assigned.sessions).toEqual(before.sessions);
    // Смена владельца — строка в ленте и письмо новому владельцу (спека замены агента, T7); прежняя переписка цела.
    expect(assigned.messages.slice(0, before.messages.length)).toEqual(before.messages);
    expect(assigned.messages.slice(before.messages.length).map((message) => message.to)).toEqual([[HUMAN], [owner]]);
    expect((await call(client, 'rooms.setOwner', { ...base, sessionId: null })).result).toEqual({ ok: true });
    const cleared = readStoredMap(dir, workId);
    expect(cleared.rooms).toEqual(before.rooms);
    expect(cleared.messages.slice(assigned.messages.length).map((message) => message.to)).toEqual([[HUMAN], [owner]]);
    for (const extra of [{ sessionId: 's-99' }, { sessionId: owner, roomId: 'r-99' }]) {
      expect((await call(client, 'rooms.setOwner', { ...base, ...extra })).error?.code).toBe('bad_request');
    }
    expect(readStoredMap(dir, workId)).toEqual(cleared);
  });

  it('rooms.rename: края обрезаются, updatedAt работы стоит на месте; пустое, чужая комната и работа — bad_request', async () => {
    const { client, dir, workId, base } = await withRoom();
    const before = readStoredMap(dir, workId);

    const response = await call(client, 'rooms.rename', { ...base, title: '  Платежи​ ' });
    expect(response.result).toEqual({ ok: true });
    const map = readStoredMap(dir, workId);
    expect(map.rooms[0]?.title).toBe('Платежи');
    expect(map.work.updatedAt).toBe(before.work.updatedAt);
    expect(map.messages).toHaveLength(before.messages.length);

    for (const extra of [{ title: '   ' }, { title: '' }, { roomId: 'r-09', title: 'x' }, { workId: 'w-9999', title: 'x' }]) {
      const bad = await call(client, 'rooms.rename', { ...base, ...extra });
      expect(bad.error?.code).toBe('bad_request');
    }
    expect((readStoredMap(dir, workId)).rooms[0]?.title).toBe('Платежи');
  });

  it('rooms.setLead: lead в карте, ответ — id строки «@s02 is now the lead», письма parley новому и прежнему', async () => {
    const { client, dir, workId, ids, base } = await withRoom({ quiet: true });
    const [a, b] = ids as [string, string];

    const response = await call(client, 'rooms.setLead', { ...base, sessionId: b });

    const map = readStoredMap(dir, workId);
    expect(map.rooms[0]?.lead).toBe(b);
    const line = map.messages.find((message) => message.from === SYSTEM && message.roomId === 'r-01');
    expect(line).toMatchObject({ text: '@s02 is now the lead', to: [HUMAN] });
    expect(response.result).toEqual({ messageId: line?.id });
    expect(parleyLetters(map).map((letter) => [letter.to, letter.roomId, letter.text.split(':')[0]])).toEqual([
      [[b], 'r-01', 'You now lead room r-01 "Возвраты"'],
      [[a], 'r-01', '@s02 now leads room r-01 "Возвраты"'],
    ]);
    expect(unreadFor(map, b).map((message) => message.from)).toEqual([PARLEY]);
    expect(unreadFor(map, a).map((message) => message.from)).toEqual([PARLEY]);
  });

  it('rooms.setLead в комнате с рецептом: плейбук новому ведущему — той же записью, следом за письмом о смене', async () => {
    const { client, dir, workId, ids, base } = await withRoom({ quiet: true, recipe });
    const [a, b] = ids as [string, string];
    // Прежний ведущий запущен до комнаты: плейбук ему приходит письмом от будильника.
    await waitFor(async () => parleyLetters(readStoredMap(dir, workId)).length === 1);

    await call(client, 'rooms.setLead', { ...base, sessionId: b });

    // Без ожидания будильника: письмо с плейбуком уже в карте.
    const map = readStoredMap(dir, workId);
    const toB = parleyLetters(map).filter((letter) => letter.to[0] === b);
    expect(toB.map((letter) => letter.text)).toEqual([
      expect.stringMatching(/^You now lead room r-01/),
      'Recipe: Payments — you lead this room.\nStep one.',
    ]);
    expect(map.rooms[0]?.recipeLeadNotified).toBe(b);
    await new Promise((resolve) => setTimeout(resolve, 400));
    // Будильник второго плейбука не пишет; прежнему ведущему — только письмо о смене.
    const after = readStoredMap(dir, workId);
    expect(parleyLetters(after).filter((letter) => letter.to[0] === b)).toHaveLength(2);
    expect(parleyLetters(after).filter((letter) => letter.to[0] === a).map((letter) => letter.text.split(':')[0])).toEqual([
      'Recipe',
      '@s02 now leads room r-01 "Возвраты"',
    ]);
  });

  it('rooms.setLead: уже ведущий, не участник, закрытая сессия, чужая комната — bad_request, карта не тронута', async () => {
    const { client, dir, workId, ids, base } = await withRoom();
    const [a, , c] = ids as [string, string, string];
    const closed = await addLiveSession(dir, workId, 'закрытая');
    await call(client, 'rooms.addMember', { ...base, sessionId: closed });
    await updateMap(dir, workId, (map) => transitionSession(map, closed, 'closed'));
    const before = JSON.stringify(readStoredMap(dir, workId));

    for (const extra of [{ sessionId: a }, { sessionId: c }, { sessionId: closed }, { sessionId: HUMAN }, { roomId: 'r-09', sessionId: a }]) {
      const response = await call(client, 'rooms.setLead', { ...base, ...extra });
      expect(response.error?.code).toBe('bad_request');
    }
    expect(JSON.stringify(readStoredMap(dir, workId))).toBe(before);
  });

  it('rooms.delete: комнаты и её ленты нет, прямое письмо на месте; живым участникам — прощальное письмо parley', async () => {
    const { client, dir, workId, ids, base } = await withRoom();
    const [a, b] = ids as [string, string];

    const response = await call(client, 'rooms.delete', base);

    expect(response.result).toEqual({ ok: true });
    const map = readStoredMap(dir, workId);
    expect(map.rooms).toEqual([]);
    expect(map.messages.some((message) => message.roomId === 'r-01')).toBe(false);
    expect(map.messages[0]?.text).toBe('прямое');
    expect(parleyLetters(map).map((letter) => [letter.to, letter.roomId, letter.text])).toEqual([
      [[a], null, 'The human deleted room r-01 "Возвраты": you now work as a regular session of this workspace.'],
      [[b], null, 'The human deleted room r-01 "Возвраты": you now work as a regular session of this workspace.'],
    ]);
    expect(map.sessions.map((session) => session.lifecycle)).toEqual(['active', 'active', 'active']);

    const again = await call(client, 'rooms.delete', base);
    expect(again.error?.code).toBe('bad_request');
  });

  it('удаление с сессиями — как в окне: сначала sessions.delete каждой, затем rooms.delete; прощальных писем нет', async () => {
    const { client, dir, workId, ids, base } = await withRoom();
    const [a, b, c] = ids as [string, string, string];

    for (const sessionId of [a, b]) {
      const deleted = await call(client, 'sessions.delete', { ref: { projectPath: dir, workId, sessionId } });
      expect(deleted.error).toBeUndefined();
    }
    await call(client, 'rooms.delete', base);

    const map = readStoredMap(dir, workId);
    expect(map.rooms).toEqual([]);
    expect(map.sessions.map((session) => session.id)).toEqual([c]);
    expect(parleyLetters(map)).toEqual([]);
  });
});

describe('rooms.archive / rooms.reopen: архив комнаты (часть 1 спеки архива комнат, раздел 4)', () => {
  const ARCHIVED = 'room r-01 is archived: only the human can reopen it';

  /** Комната r-01 «Возвраты» {a, b} с ведущим a, тихий старт (приглашений нет); c вне комнаты. */
  async function withRoom() {
    const context = await setup();
    const [a, b, c] = context.ids as [string, string, string];
    await call(context.client, 'rooms.create', {
      projectPath: context.dir,
      workId: context.workId,
      title: 'Возвраты',
      members: [a, b],
      lead: a,
      quiet: true,
    });
    return { ...context, a, b, c, base: { projectPath: context.dir, workId: context.workId, roomId: 'r-01' } };
  }

  it('rooms.archive: комната в архиве, в ленте одна строка, updatedAt работы на месте; повтор ничего не пишет', async () => {
    const { client, dir, workId, base } = await withRoom();
    const before = readStoredMap(dir, workId);

    const response = await call(client, 'rooms.archive', { ...base, stopSessions: false });

    expect(response.result).toEqual({ ok: true });
    const map = readStoredMap(dir, workId);
    expect(typeof map.rooms[0]?.archivedAt).toBe('string');
    expect(map.work.updatedAt).toBe(before.work.updatedAt);
    expect(map.messages.map((message) => [message.from, message.roomId, message.text])).toEqual([
      [SYSTEM, 'r-01', 'Room archived by the human.'],
    ]);

    const again = await call(client, 'rooms.archive', { ...base, stopSessions: true });
    expect(again.result).toEqual({ ok: true });
    expect(JSON.stringify(readStoredMap(dir, workId))).toBe(JSON.stringify(map));
  });

  it('у сессий без процесса хоста письма нет и они не тронуты: остановить некого, а письмо не живому ничего не даст', async () => {
    const { client, dir, workId, base } = await withRoom();

    // Сессии `active` по карте, но процессов хоста у них нет (запущены вне хоста): ни остановки, ни письма.
    await call(client, 'rooms.archive', { ...base, stopSessions: false });

    const map = readStoredMap(dir, workId);
    expect(map.messages.filter((message) => message.from === PARLEY)).toEqual([]);
    expect(map.sessions.map((session) => session.lifecycle)).toEqual(['active', 'active', 'active']);
  });

  it('rooms.archive: нет комнаты или работы — bad_request, карта не тронута', async () => {
    const { client, dir, workId, base } = await withRoom();
    const before = JSON.stringify(readStoredMap(dir, workId));

    for (const extra of [{ roomId: 'r-09' }, { workId: 'w-9999' }]) {
      const response = await call(client, 'rooms.archive', { ...base, stopSessions: true, ...extra });
      expect(response.error?.code).toBe('bad_request');
    }
    // Схема: без флажка stopSessions метод не вызывается вовсе.
    const noFlag = await call(client, 'rooms.archive', base);
    expect(noFlag.error?.code).toBe('bad_request');
    expect(JSON.stringify(readStoredMap(dir, workId))).toBe(before);
  });

  it('rooms.send в архивную комнату — bad_request с причиной, лента не растёт; после rooms.reopen письмо проходит', async () => {
    const { client, dir, workId, a, base } = await withRoom();
    await call(client, 'rooms.archive', { ...base, stopSessions: false });
    const archived = JSON.stringify(readStoredMap(dir, workId));

    for (const to of [[], [a]]) {
      const refused = await call(client, 'rooms.send', { ...base, to, text: 'ещё одно', kind: 'note' });
      expect(refused.error).toMatchObject({ code: 'bad_request', message: ARCHIVED });
    }
    expect(JSON.stringify(readStoredMap(dir, workId))).toBe(archived);

    await call(client, 'rooms.reopen', base);
    const sent = await call(client, 'rooms.send', { ...base, to: [a], text: 'после возврата', kind: 'note' });
    expect(sent.error).toBeUndefined();
    expect((readStoredMap(dir, workId)).messages.at(-1)).toMatchObject({ from: HUMAN, roomId: 'r-01', text: 'после возврата' });
  });

  it('rooms.send: комнаты нет — прежний bad_request с прежним текстом', async () => {
    const { client, base } = await withRoom();
    const refused = await call(client, 'rooms.send', { ...base, roomId: 'r-09', to: [], text: 'x', kind: 'note' });
    expect(refused.error).toMatchObject({ code: 'bad_request', message: 'room r-09 is not in the map' });
  });

  it('прочие записи человека в архивную комнату — bad_request, карта не тронута', async () => {
    const { client, dir, workId, b, c, base } = await withRoom();
    await call(client, 'rooms.archive', { ...base, stopSessions: false });
    const archived = JSON.stringify(readStoredMap(dir, workId));

    const attempts: Array<[string, Record<string, unknown>]> = [
      ['rooms.addMember', { ...base, sessionId: c }],
      ['rooms.setLead', { ...base, sessionId: b }],
      ['rooms.setMode', { ...base, mode: 'checklist', reason: 'Human choice' }],
      ['rooms.resolveProposal', { ...base, proposalId: 'p-01', action: 'accept' }],
    ];
    for (const [method, params] of attempts) {
      const response = await call(client, method, params);
      expect([method, response.error?.code]).toEqual([method, 'bad_request']);
    }
    expect(JSON.stringify(readStoredMap(dir, workId))).toBe(archived);
  });

  it('rooms.reopen: archivedAt снова null, в ленте строка о возврате, updatedAt на месте; открытая комната — ничего не пишет', async () => {
    const { client, dir, workId, base } = await withRoom();
    await call(client, 'rooms.archive', { ...base, stopSessions: false });
    const archived = readStoredMap(dir, workId);

    const response = await call(client, 'rooms.reopen', base);

    expect(response.result).toEqual({ ok: true });
    const map = readStoredMap(dir, workId);
    expect(map.rooms[0]?.archivedAt).toBeNull();
    expect(map.work.updatedAt).toBe(archived.work.updatedAt);
    expect(map.messages.map((message) => message.text)).toEqual(['Room archived by the human.', 'Room reopened by the human.']);

    const again = await call(client, 'rooms.reopen', base);
    expect(again.result).toEqual({ ok: true });
    expect((readStoredMap(dir, workId)).messages).toHaveLength(2);

    for (const extra of [{ roomId: 'r-09' }, { workId: 'w-9999' }]) {
      const bad = await call(client, 'rooms.reopen', { ...base, ...extra });
      expect(bad.error?.code).toBe('bad_request');
    }
  });
});

describe('rooms.archive: живые процессы (стаб вместо claude)', () => {
  const STUB = fileURLToPath(new URL('../../test/stub-agent.mjs', import.meta.url));
  const request = { client: {}, host: {} } as unknown as RequestInfo;
  const LETTER = 'Room "Возвраты" was archived by the human. You are no longer in an open room.';

  let project = '';
  let broadcasts: Array<{ event: EventName; data: unknown }> = [];
  let stoppers: Array<() => Promise<void>> = [];

  beforeEach(async () => {
    project = await mkdtemp(path.join(tmpdir(), 'parley-rooms-live-'));
    broadcasts = [];
    // Настоящий claude в автотестах не запускается никогда — стаб под тем же оверрайдом, что в проде.
    vi.stubEnv('PARLEY_CLAUDE_BIN', STUB);
    vi.stubEnv('PARLEY_SKILL_NAVIGATOR', '0');
  });

  afterEach(async () => {
    vi.unstubAllEnvs();
    for (const stop of stoppers) await stop();
    stoppers = [];
    // Процессы стаба после выхода ещё дописывают карту: повторы убирают гонку «каталог не пуст».
    await rm(project, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  });

  /** Минимальный `HostContext`: сервису сессий нужны только `log` и `broadcast`. */
  function fakeHost(): HostContext {
    return {
      version: '0.0.0',
      startedAt: new Date().toISOString(),
      paths: { dir: '', socket: '', token: '', pid: '', log: '' },
      log: { info: () => {}, warn: () => {}, error: () => {} },
      clients: () => [],
      liveSessions: () => 0,
      broadcast: (event, data) => broadcasts.push({ event, data: data as EventData<EventName> }),
      onShutdown: () => {},
      shutdown: async () => {},
      busy: () => {},
    };
  }

  const fakeWorks = (): WorksService => ({
    start: async () => {},
    snapshot: () => ({ entries: [], branches: {} }),
    entry: () => undefined,
    firstReadDone: () => false,
    onChange: () => () => {},
    stop: async () => {},
  });

  const fakeActivity = (): ActivityService => ({
    start: async () => {},
    get: () => undefined,
    markSeen: () => {},
    logFile: () => null,
    onChange: () => () => {},
    stop: async () => {},
  });

  const pollUntil = async (check: () => Promise<boolean>): Promise<void> => {
    const deadline = Date.now() + 20_000;
    while (Date.now() < deadline) {
      if (await check()) return;
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    throw new Error('не дождались условия');
  };

  /**
   * Три сессии с настоящим процессом-стабом; комната r-01 «Возвраты» {a, b}, c вне комнаты. `stop` — обёртка с
   * подсмотром над настоящей остановкой сервиса сессий, `archive` — обработчик `rooms.archive` над ним.
   */
  async function rig() {
    const host = fakeHost();
    const sessions = createSessionsService(host, fakeWorks(), createPtyManager(host), fakeActivity());
    stoppers.push(() => sessions.stopAll());
    const work = await createWork(project, { title: 'Работа', goal: '' });
    const workId = work.work.id;
    const refs: SessionRef[] = [];
    for (const label of ['один', 'два', 'три']) {
      refs.push(await sessions.create({ projectPath: project, workId, provider: 'claude', label, task: 'т', parent: null }));
    }
    const [a, b, c] = refs as [SessionRef, SessionRef, SessionRef];
    await updateMap(project, workId, (map) => {
      addRoom(map, { title: 'Возвраты', creator: HUMAN, members: [a.sessionId, b.sessionId], lead: a.sessionId });
    });
    const stop = vi.fn((ref: SessionRef) => sessions.stop(ref));
    const archive = createRoomsArchive({ live: (ref) => sessions.live(ref), stop });
    const base = { projectPath: project, workId, roomId: 'r-01' };
    const parleyLetters = async () => (readStoredMap(project, workId)).messages.filter((message) => message.from === PARLEY);
    const sleeping = async (count: number) =>
      pollUntil(async () => (readStoredMap(project, workId)).sessions.filter((session) => session.lifecycle === 'sleeping').length === count);
    return { sessions, stop, archive, base, workId, a, b, c, parleyLetters, sleeping };
  }

  it('stopSessions: каждая живая сессия комнаты получает остановку (SIGHUP) и засыпает; сессия вне комнаты и письма — нет', async () => {
    const { sessions, stop, archive, base, workId, a, b, c, parleyLetters, sleeping } = await rig();
    expect([a, b, c].map((ref) => sessions.live(ref))).toEqual([true, true, true]);

    await expect(archive({ ...base, stopSessions: true }, request)).resolves.toEqual({ ok: true });

    expect(stop.mock.calls.map(([ref]) => ref.sessionId)).toEqual([a.sessionId, b.sessionId]);
    expect([a, b, c].map((ref) => sessions.live(ref))).toEqual([false, false, true]);
    // SIGHUP — 1: хост гасит процесс той же дорогой, что кнопка Stop и архив работы.
    const exits = broadcasts
      .filter((entry) => entry.event === 'pty.exit')
      .map((entry) => entry.data as { ref: SessionRef; signal: number | null });
    expect(exits.map((exit) => [exit.ref.sessionId, exit.signal]).sort()).toEqual([
      [a.sessionId, 1],
      [b.sessionId, 1],
    ]);
    await sleeping(2);
    const map = readStoredMap(project, workId);
    expect(map.sessions.map((session) => session.lifecycle)).toEqual(['sleeping', 'sleeping', 'active']);
    // Остановленным письмо не пишется: оно подняло бы их обратно будильником.
    expect(await parleyLetters()).toEqual([]);
    expect(map.rooms[0]?.archivedAt).toEqual(expect.any(String));
  });

  it('без stopSessions: процессы живы и не тронуты, каждой живой сессии комнаты — прямое письмо parley; вне комнаты письма нет', async () => {
    const { sessions, stop, archive, base, workId, a, b, c, parleyLetters } = await rig();

    await archive({ ...base, stopSessions: false }, request);

    expect(stop).not.toHaveBeenCalled();
    expect([a, b, c].map((ref) => sessions.live(ref))).toEqual([true, true, true]);
    expect((await parleyLetters()).map((letter) => [letter.to, letter.roomId, letter.text])).toEqual([
      [[a.sessionId], null, LETTER],
      [[b.sessionId], null, LETTER],
    ]);
    const map = readStoredMap(project, workId);
    expect(unreadFor(map, a.sessionId).map((message) => message.text)).toContain(LETTER);
    expect(unreadFor(map, c.sessionId).filter((message) => message.from === PARLEY)).toEqual([]);
  });

  it('спящему участнику письма нет, а остановка не зовётся: stopSessions: false — письмо только живому', async () => {
    const { sessions, archive, base, a, b, parleyLetters, sleeping } = await rig();
    await sessions.stop(b);
    await sleeping(1);

    await archive({ ...base, stopSessions: false }, request);

    expect((await parleyLetters()).map((letter) => letter.to)).toEqual([[a.sessionId]]);
    expect(sessions.live(a)).toBe(true);
  });

  it('спящему участнику остановка не нужна: stopSessions: true — stop зовётся только для живого, писем нет', async () => {
    const { sessions, stop, archive, base, a, b, parleyLetters, sleeping } = await rig();
    await sessions.stop(b);
    await sleeping(1);
    stop.mockClear();

    await archive({ ...base, stopSessions: true }, request);

    expect(stop.mock.calls.map(([ref]) => ref.sessionId)).toEqual([a.sessionId]);
    expect(sessions.live(a)).toBe(false);
    expect(await parleyLetters()).toEqual([]);
  });

  it('сбой остановки не откатывает архив: остальные сессии всё равно остановлены, ошибка уходит после всех', async () => {
    const { sessions, stop, base, workId, a, b } = await rig();
    stop.mockImplementationOnce(async () => {
      throw new Error('stop failed');
    });
    const archive = createRoomsArchive({ live: (ref) => sessions.live(ref), stop });

    await expect(archive({ ...base, stopSessions: true }, request)).rejects.toThrow('stop failed');

    expect(stop).toHaveBeenCalledTimes(2);
    expect(sessions.live(a)).toBe(true);
    expect(sessions.live(b)).toBe(false);
    expect((readStoredMap(project, workId)).rooms[0]?.archivedAt).toEqual(expect.any(String));
  });

  // План 2026-11-30 (§2.3, T9): массовый Archive окна зовёт rooms.archive последовательно именно
  // потому, что следующий вызов видит карту с уже архивированной комнатой. Здесь это подтверждается
  // на общей сессии двух комнат; batch endpoint не добавляется.
  it('общая сессия двух комнат: первая архивация её не останавливает, вторая — уже по обновлённой карте — останавливает', async () => {
    const { sessions, stop, archive, base, workId, a, b, c, sleeping } = await rig();
    // Вторая комната r-02 {a, c}: сессия a общая для обеих комнат.
    await updateMap(project, workId, (map) => {
      addRoom(map, { title: 'Вторая', creator: HUMAN, members: [a.sessionId, c.sessionId], lead: a.sessionId });
    });

    // Архивация r-01: b остаётся без открытой комнаты и останавливается; общая a — нет, у неё открытая r-02.
    await expect(archive({ ...base, stopSessions: true }, request)).resolves.toEqual({ ok: true });
    expect(stop.mock.calls.map(([ref]) => ref.sessionId)).toEqual([b.sessionId]);
    await sleeping(1);
    expect((readStoredMap(project, workId)).sessions.find((session) => session.id === a.sessionId)?.lifecycle).toBe('active');

    // Архивация r-02 видит r-01 уже архивной: теперь без открытой комнаты остаются и a, и c.
    await expect(archive({ ...base, roomId: 'r-02', stopSessions: true }, request)).resolves.toEqual({ ok: true });
    expect(stop.mock.calls.map(([ref]) => ref.sessionId)).toEqual([b.sessionId, a.sessionId, c.sessionId]);
    await sleeping(3);
    expect(sessions.live(a)).toBe(false);
  });
});

describe('rooms: комната discussion — журнал без карточек (план discussion, T5)', () => {
  it('rooms.create(mode: discussion) → задача всем → «Делайте»: proposal не появляется, след — только письма человека', async () => {
    const { client, dir, workId, ids } = await setup();
    const [lead, a, b] = ids as [string, string, string];

    const created = await call(client, 'rooms.create', {
      projectPath: dir,
      workId,
      title: 'Обсуждение флаки',
      members: [lead, a, b],
      mode: 'discussion',
      lead,
    });
    expect(created.result).toEqual({ roomId: 'r-01' });

    const task = await call(client, 'rooms.send', {
      projectPath: dir,
      workId,
      roomId: 'r-01',
      to: [],
      text: 'Разберите флаки в тестах комнат',
      kind: 'note',
    });
    expect(task.error).toBeUndefined();
    const go = await call(client, 'rooms.send', {
      projectPath: dir,
      workId,
      roomId: 'r-01',
      to: [],
      text: 'Делайте',
      kind: 'note',
    });
    expect(go.error).toBeUndefined();

    // Свежий читатель карты (строки базы мимо кэша): режим записан, proposal и плана нет, поля фазы нет.
    const map = readStoredMap(dir, workId);
    const room = map.rooms[0]!;
    expect(room).toMatchObject({ id: 'r-01', mode: 'discussion', proposal: null });
    expect(Object.keys(room).filter((key) => /phase|stage/i.test(key))).toEqual([]);
    expect(map.plans ?? []).toEqual([]);
    expect(map.work.proposalSeq ?? 0).toBe(0);

    // Весь ход сценария — два письма человека всем в исходном порядке; приглашения адресные и сюда не входят.
    const broadcasts = map.messages.filter(
      (message) => message.from === HUMAN && message.roomId === 'r-01' && message.to.length === 0,
    );
    expect(broadcasts.map((message) => message.text)).toEqual(['Разберите флаки в тестах комнат', 'Делайте']);

    // Оба письма ждут каждого участника: прочтение — за check_inbox, а не за хостом.
    for (const id of [lead, a, b]) {
      expect(unreadFor(map, id).filter((message) => message.from === HUMAN && message.to.length === 0)).toHaveLength(2);
    }
  });
});
