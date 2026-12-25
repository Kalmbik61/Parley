/**
 * Замена агента сессии на месте (спека 2026-10-30, 5.2–5.3, 6, 7/host): оркестратор `switchAgent`, `switchOptions` и
 * снятие оборванной замены после перезапуска хоста. PTY — подмена: процесс «живёт», пока его не остановят, и выход
 * идёт обычным событием `exit`, как у настоящего менеджера.
 */

import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  addRoom,
  addSession,
  buildRoleCatalog,
  createWork,
  customProviderDir,
  customProvidersFile,
  grantTrust,
  readLetters,
  readMap,
  sessionMention,
  updateMap,
  writeCustomProviders,
  type CustomProviderRecord,
  type MachineTicket,
  type SessionNeed,
  type WorkSession,
} from '@parley/core';
import type { SessionRef } from '@parley/protocol';
import type { ActivityService } from '../activity/activity-service.js';
import type { HostContext } from '../context.js';
import type { PtyManager } from '../pty/pty-manager.js';
import type { PtyLaunch } from '../pty/pty-process.js';
import type { WorksService } from '../works/works-service.js';
import { createPtyManager } from '../pty/pty-manager.js';
import { fileURLToPath } from 'node:url';
import { createConsentsService } from '../consents/consents-service.js';
import { createHeldLaunchActions } from '../consents/held-launches.js';
import { createSessionsService, switchLetter, switchLine, transcriptNote } from './sessions-service.js';
import type { SessionsFeedOptions } from './sessions-service.js';

const accountRecord: CustomProviderRecord = { kind: 'claude-account', id: 'custom-claude-2', label: '', link: false };

let home: string;
let project: string;
let workId: string;
let launches: Array<{ ref: SessionRef; launch: PtyLaunch }>;
let notices: Array<{ kind: string; text: string }>;
let events: string[];
const savedEnv = { ...process.env };

/** Подмена PTY: ручка живёт до `stop`, выход — событием `exit`, как у настоящего менеджера. */
function fakePty(): PtyManager {
  const live = new Map<string, { ref: SessionRef; pid: number; provider: string; hasDraft: () => boolean }>();
  const exits: Array<(ref: SessionRef, exit: { exitCode: number; signal?: number }) => void> = [];
  const key = (ref: SessionRef) => `${ref.projectPath}\0${ref.workId}\0${ref.sessionId}`;
  return {
    get: (ref: SessionRef) => live.get(key(ref)),
    on: (event: string, listener: (ref: SessionRef, exit: { exitCode: number }) => void) => {
      if (event === 'exit') exits.push(listener);
      return () => {};
    },
    start: (ref: SessionRef, launch: PtyLaunch) => {
      events.push(`start:${launch.provider}`);
      launches.push({ ref, launch });
      const handle = { ref, pid: process.pid, provider: launch.provider ?? 'claude', hasDraft: () => draft };
      live.set(key(ref), handle);
      return handle;
    },
    stop: async (ref: SessionRef) => {
      events.push('stop');
      live.delete(key(ref));
      for (const listener of exits) listener(ref, { exitCode: 0 });
      return { exitCode: 0 };
    },
    list: () => [...live.values()],
  } as unknown as PtyManager;
}

let draft = false;
/** Что случается, пока хост пробует версию CLI цели (ревью №11): мир меняется между снимком и проверками. */
let duringProbe: () => Promise<void> = async () => {};
let argMax = 1_000_000;
let activityState = 'idle';
let tasks: Array<{ background: boolean }> = [];

/** Расход по окнам лога: что спросили и что отдать. */
let sliced: Array<{ binding: string | null; windows: unknown }> = [];

function fakeActivity(): ActivityService {
  return {
    get: () => ({ activity: { activity: activityState, tasks }, metrics: null }),
    markSeen() {},
    logFile: () => null,
    watchClaudeRoot() {},
    usageResolver: () => ({
      whole: () => null,
      bounds: () => null,
      slice: async (session: WorkSession, windows: unknown) => {
        sliced.push({ binding: session.providerSessionId, windows });
        return {
          input: 100, output: 50, cacheRead: 0, cacheWrite: 0, totalInput: 100,
          source: 'log-index', observedAt: null, stale: false, completeness: 'complete', coverage: 'conversation',
        };
      },
    }),
  } as unknown as ActivityService;
}

/** Снимок работ из карты на диске: `clearStaleSwitches` идёт по нему. */
function fakeWorks(): WorksService {
  let snapshot: { entries: Array<{ projectPath: string; map: Awaited<ReturnType<typeof readMap>> }> } = { entries: [] };
  return {
    onChange: () => () => {},
    snapshot: () => snapshot,
    entry: () => undefined,
    refresh: async () => {
      snapshot = { entries: [{ projectPath: project, map: await readMap(project, workId) }] };
    },
  } as unknown as WorksService;
}

interface Rig {
  sessions: ReturnType<typeof createSessionsService>;
  pty: PtyManager;
  works: WorksService & { refresh(): Promise<void> };
  handover: ReturnType<typeof vi.fn>;
  endBySwitch: ReturnType<typeof vi.fn>;
  switched: ReturnType<typeof vi.fn>;
  register: ReturnType<typeof vi.fn>;
  unregister: ReturnType<typeof vi.fn>;
}

function rig(options: Partial<SessionsFeedOptions> = {}, signedIn: (id: string) => boolean | null = () => true): Rig {
  const host = {
    log: { info() {}, warn() {}, error() {} },
    broadcast: (_: string, data: unknown) => notices.push(data as { kind: string; text: string }),
  } as unknown as HostContext;
  const pty = fakePty();
  const works = fakeWorks() as WorksService & { refresh(): Promise<void> };
  const handover = vi.fn(async (projectPath: string, work: string, sessionId: string) => {
    // Пакет собирается после остановки прежнего агента и до замены в карте: разговор ещё прежний.
    const session = (await readMap(projectPath, work)).sessions.find((candidate) => candidate.id === sessionId);
    events.push(`handover:${session?.provider}:${session?.lifecycle}:${session?.switching?.id ?? 'none'}`);
    return { text: 'HANDOVER-PACKAGE', tailFile: null };
  });
  // Как настоящая служба: эпизод кончается, `stuck` в карте снят (ревью №2 — иначе мок прятал причину замены).
  const endBySwitch = vi.fn(async (ref: SessionRef) => {
    events.push('endBySwitch');
    await updateMap(ref.projectPath, ref.workId, (map) => {
      const session = map.sessions.find((candidate) => candidate.id === ref.sessionId);
      if (session !== undefined) session.stuck = null;
    });
  });
  const switched = vi.fn(() => {
    events.push('switched');
  });
  let token = 0;
  const register = vi.fn(() => `token-${(token += 1)}`);
  const unregister = vi.fn();
  const sessions = createSessionsService(host, works, pty, fakeActivity(), {
    providerVersions: { ready: Promise.resolve(), get: () => '2.1.314', fresh: async () => { await duringProbe(); return '2.1.314'; } },
    hooks: { url: () => 'http://127.0.0.1:1/hooks', register, unregister },
    signedIn,
    spawnLimits: async () => ({ argMax, pointerSize: 8 }),
    takeover: { handover: handover as never, stuck: { endBySwitch }, wake: () => ({ switched }) },
    ...options,
  });
  return { sessions, pty, works, handover, endBySwitch, switched, register, unregister };
}

const sessionOf = async (ref: SessionRef): Promise<WorkSession> =>
  (await readMap(ref.projectPath, ref.workId)).sessions.find((candidate) => candidate.id === ref.sessionId)!;

/** Живая сессия Claude в комнате с ведущим `s-lead` и письмом от него, на которое она ещё не ответила. */
async function liveClaude(r: Rig): Promise<{ ref: SessionRef; leadId: string; roomId: string }> {
  const ref = await r.sessions.create({ projectPath: project, workId, provider: 'claude', label: 'backend', task: 'do it', parent: null });
  let leadId = '';
  let roomId = '';
  await updateMap(project, workId, (map, letters) => {
    leadId = addSession(map, { provider: 'claude', label: 'lead', task: '' }).id;
    roomId = addRoom(map, { title: 'Room', creator: 'human', members: [leadId, ref.sessionId], lead: leadId }).id;
    letters.add({ roomId, from: leadId, to: [ref.sessionId], text: 'status?', kind: 'question' });
  });
  events.length = 0;
  return { ref, leadId, roomId };
}

const request = (provider: string, extra: Record<string, unknown> = {}) => ({
  requestId: '00000000-0000-4000-8000-000000000001',
  provider,
  ...extra,
});

beforeEach(async () => {
  home = await mkdtemp(path.join(tmpdir(), 'parley-switch-'));
  project = path.join(home, 'project');
  process.env.PARLEY_HOME = home;
  process.env.CLAUDE_CONFIG_DIR = path.join(home, 'user-claude');
  process.env.PARLEY_CLAUDE_PROJECTS_DIR = path.join(home, 'claude-projects');
  process.env.PARLEY_SKILL_NAVIGATOR = '0';
  const binary = path.join(home, 'agent');
  await writeFile(binary, '#!/bin/sh\necho "2.1.314 (Claude Code)"\n', { mode: 0o755 });
  process.env.PARLEY_CLAUDE_BIN = binary;
  process.env.PARLEY_CODEX_BIN = binary;
  await writeCustomProviders([accountRecord], customProvidersFile(home));
  workId = (await createWork(project, { title: 'test', goal: '' })).work.id;
  launches = [];
  notices = [];
  events = [];
  draft = false;
  duringProbe = async () => {};
  sliced = [];
  argMax = 1_000_000;
  activityState = 'idle';
  tasks = [];
});

afterEach(async () => {
  for (const name of Object.keys(process.env)) if (!(name in savedEnv)) delete process.env[name];
  Object.assign(process.env, savedEnv);
  await rm(home, { recursive: true, force: true });
});

describe('switchAgent: замена агента на месте (спека 5.3)', () => {
  it('порядок: switching → stop → эпизод → пакет → замена → запуск → снятие; id, комнаты и письма на месте', async () => {
    const r = rig();
    const { ref, leadId, roomId } = await liveClaude(r);
    const before = await sessionOf(ref);

    expect(await r.sessions.switchAgent(ref, request('custom-claude-2'))).toEqual({ outcome: 'started', carried: 'handover' });

    expect(events).toEqual([
      'stop',
      'endBySwitch',
      'handover:claude:sleeping:00000000-0000-4000-8000-000000000001',
      'start:custom-claude-2',
      'switched',
    ]);
    const after = await sessionOf(ref);
    expect(after).toMatchObject({ id: ref.sessionId, provider: 'custom-claude-2', lifecycle: 'active', switching: null, stuck: null });
    expect(after.agentRevision).toEqual(expect.any(String));
    expect(after.providerSessionId).not.toBe(before.providerSessionId);
    expect(after.previousAgents).toEqual([
      expect.objectContaining({
        provider: 'claude',
        providerSessionId: before.providerSessionId,
        reason: 'manual',
        requestedBy: 'human',
        carried: 'handover',
        startedAt: before.startedAt,
      }),
    ]);
    // Новый процесс — в папке аккаунта цели, с пакетом передачи первым сообщением.
    const launch = launches.at(-1)!.launch;
    expect(launch.env.CLAUDE_CONFIG_DIR).toBe(customProviderDir('custom-claude-2', home));
    expect(launch.args.join('\n')).toContain('HANDOVER-PACKAGE');
    // Токен хуков прежнего запуска снят выходом процесса, у нового — свой.
    expect(r.unregister).toHaveBeenCalledWith(ref);
    expect(r.register).toHaveBeenCalledTimes(2);
    expect(r.register.mock.results.map((result) => result.value)).toEqual(['token-1', 'token-2']);

    const feed = readLetters(project, workId, { roomId, limit: 50 });
    expect(feed.some((message) => message.text === switchLine(ref.sessionId, 'Claude Code 2', null, 'Claude Code', 'manual'))).toBe(true);
    const letter = feed.find((message) => message.from === 'parley' && message.to.includes(leadId));
    expect(letter?.text).toBe(switchLetter(ref.sessionId, 'Claude Code 2', null, 'Claude Code', 'manual'));
    // Привязки сессии не тронуты: та же комната, тот же ведущий.
    const map = await readMap(project, workId);
    expect(map.rooms.find((room) => room.id === roomId)).toMatchObject({ members: [leadId, ref.sessionId], lead: leadId });
  });

  it('замена агента ждёт идущую уборку', async () => {
    const r = rig();
    const { ref } = await liveClaude(r);
    await r.sessions.stop(ref);
    events.length = 0;
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });

    const sweep = r.sessions.sweepGuard(ref, async () => {
      await gate;
      events.push('sweep-done');
    });
    const switched = r.sessions.switchAgent(ref, request('custom-claude-2'));
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(events).toEqual([]);

    release();
    await Promise.all([sweep, switched]);
    expect(events[0]).toBe('sweep-done');
    expect(events).toContain('start:custom-claude-2');
  });

  it('цель не готова — отказ до любых изменений: прежний агент жив, карта та же', async () => {
    const r = rig({}, (id) => id !== 'custom-claude-2');
    const { ref } = await liveClaude(r);
    const before = await sessionOf(ref);

    await expect(r.sessions.switchAgent(ref, request('custom-claude-2'))).rejects.toThrow(/is not signed in/);
    await expect(r.sessions.switchAgent(ref, request('nope'))).rejects.toThrow(/unknown provider/);

    expect(events).toEqual([]);
    expect(r.pty.get(ref)).toBeDefined();
    expect(await sessionOf(ref)).toEqual(before);
  });

  it('занятый агент — busy без force; с force — замена; застрявший в лимите — без force', async () => {
    const r = rig();
    const { ref } = await liveClaude(r);
    activityState = 'working';
    await expect(r.sessions.switchAgent(ref, request('custom-claude-2'))).rejects.toMatchObject({
      code: 'conflict',
      data: { reason: 'busy' },
    });
    activityState = 'idle';
    draft = true;
    await expect(r.sessions.switchAgent(ref, request('custom-claude-2'))).rejects.toThrow(/unsent text/);
    expect((await sessionOf(ref)).switching ?? null).toBeNull();
    // Тот же requestId после отказа — новая попытка, а не запомненный отказ (диалог повторяет его с force).
    expect(await r.sessions.switchAgent(ref, request('custom-claude-2', { force: true }))).toMatchObject({ outcome: 'started' });

    const second = await r.sessions.create({ projectPath: project, workId, provider: 'claude', label: '', task: 'x', parent: null });
    const limit: SessionNeed = { kind: 'limit', since: new Date().toISOString(), detail: null, resetsAt: '2026-10-31T19:27:00.000Z', window: null, account: null } as SessionNeed;
    await updateMap(project, workId, (map) => {
      map.sessions.find((candidate) => candidate.id === second.sessionId)!.stuck = limit;
    });
    activityState = 'working';
    expect(await r.sessions.switchAgent(second, { ...request('custom-claude-2'), requestId: '00000000-0000-4000-8000-000000000002' })).toMatchObject({ outcome: 'started' });
    expect((await sessionOf(second)).previousAgents?.[0]?.reason).toBe('limit');
  });

  it('carry: transcript не между аккаунтами Claude — отказ до любых изменений', async () => {
    const r = rig();
    const { ref } = await liveClaude(r);
    const before = await sessionOf(ref);
    await expect(r.sessions.switchAgent(ref, request('codex', { carry: 'transcript' }))).rejects.toThrow(/only between Claude accounts/);
    expect(await sessionOf(ref)).toEqual(before);
    expect(r.pty.get(ref)).toBeDefined();
  });

  it('та же цель, закрытая сессия — отказ блокировками', async () => {
    const r = rig();
    const { ref } = await liveClaude(r);
    await expect(r.sessions.switchAgent(ref, request('claude'))).rejects.toThrow(/current provider/);
    expect(events).toEqual([]);
  });

  it('повтор requestId идемпотентен: одновременный — тот же исход и один запуск, после успеха — тот же ответ; другой id — busy', async () => {
    const r = rig();
    const { ref } = await liveClaude(r);
    const first = r.sessions.switchAgent(ref, request('custom-claude-2'));
    const twin = r.sessions.switchAgent(ref, request('custom-claude-2'));
    const other = r.sessions.switchAgent(ref, { ...request('codex'), requestId: '00000000-0000-4000-8000-000000000009' });
    await expect(other).rejects.toMatchObject({ data: { reason: 'busy' } });
    expect(await first).toEqual({ outcome: 'started', carried: 'handover' });
    expect(await twin).toEqual({ outcome: 'started', carried: 'handover' });
    expect(await r.sessions.switchAgent(ref, request('custom-claude-2'))).toEqual({ outcome: 'started', carried: 'handover' });
    expect(launches.filter((entry) => entry.launch.provider === 'custom-claude-2')).toHaveLength(1);
  });

  it('критик A38a m3: тот же requestId с другим провайдером или другой сессией — conflict, не запомненный успех', async () => {
    const r = rig();
    const { ref } = await liveClaude(r);
    const twin = r.sessions.switchAgent(ref, request('custom-claude-2'));
    // Пока замена идёт: тот же id, другой провайдер — busy, не тот же исход.
    await expect(r.sessions.switchAgent(ref, request('codex'))).rejects.toMatchObject({ code: 'conflict' });
    expect(await twin).toEqual({ outcome: 'started', carried: 'handover' });
    await expect(r.sessions.switchAgent(ref, request('codex'))).rejects.toMatchObject({ code: 'conflict', message: 'this requestId was used for another switch' });
    await expect(r.sessions.switchAgent({ ...ref, sessionId: 's-99' }, request('custom-claude-2'))).rejects.toMatchObject({ code: 'conflict', message: 'this requestId was used for another switch' });
    expect(await r.sessions.switchAgent(ref, request('custom-claude-2'))).toEqual({ outcome: 'started', carried: 'handover' });
    expect(launches.filter((entry) => entry.launch.provider === 'codex')).toHaveLength(0);
  });

  it('отказ запуска: карта уже с новым провайдером, сессия спит, switching снят, уведомление с Retry и «назад»', async () => {
    const r = rig();
    const { ref } = await liveClaude(r);
    // Готовность цели прошла, а сам запуск отказал: аргументы процесса не влезают в предел системы.
    argMax = 10;
    await expect(r.sessions.switchAgent(ref, request('codex'))).rejects.toThrow(/spawn/);

    const after = await sessionOf(ref);
    expect(after).toMatchObject({ provider: 'codex', lifecycle: 'sleeping', switching: null, providerSessionId: null });
    expect(after.previousAgents).toHaveLength(1);
    const notice = notices.find((candidate) => candidate.kind === 'launch-failed' && candidate.text.includes('Resume to retry'));
    expect(notice?.text).toContain('continue it on Claude Code again');
    // Будильник забыл подъём прежнего агента и на отказе (ревью №7).
    expect(r.switched).toHaveBeenCalledWith(ref);


    // Retry (Resume): новый агент поднимается новым разговором с пакетом, собранным заново, и замена кончается.
    argMax = 1_000_000;
    await r.sessions.launch(ref, 'resume');
    expect(launches.at(-1)?.launch.provider).toBe('codex');
    expect(launches.at(-1)?.launch.args.join('\n')).toContain('HANDOVER-PACKAGE');
  });

  it('Codex ждёт согласия на папку: held, switching остаётся; согласие поднимает с пакетом и снимает, письма ждавшим', async () => {
    const consent = vi.fn();
    const r = rig({ consents: { request: consent } as never });
    const { ref, leadId } = await liveClaude(r);

    expect(await r.sessions.switchAgent(ref, request('codex'))).toEqual({ outcome: 'held', carried: 'handover' });
    expect(consent).toHaveBeenCalledWith(expect.anything(), { ref, mode: 'launch', by: 'human' });
    expect(await sessionOf(ref)).toMatchObject({
      provider: 'codex',
      lifecycle: 'sleeping',
      switching: { id: request('codex').requestId, to: 'codex' },
    });
    expect(r.switched).not.toHaveBeenCalled();
    // Повтор того же запроса — тот же ответ, без второй замены.
    expect(await r.sessions.switchAgent(ref, request('codex'))).toEqual({ outcome: 'held', carried: 'handover' });
    expect((await sessionOf(ref)).previousAgents).toHaveLength(1);

    // Согласие: папка доверена, удержанный запуск продолжается обычным путём (`held-launches` → `launch`).
    await grantTrust(project, 'window');
    const actions = createHeldLaunchActions({
      launch: (target, mode, choice) => r.sessions.launch(target, mode, choice),
      close: (target) => r.sessions.close(target),
      retry: () => {},
    });
    await actions.continueLaunch({ ref, mode: 'launch', by: 'human' });
    const launch = launches.at(-1)!.launch;
    expect(launch.provider).toBe('codex');
    expect(launch.args.join('\n')).toContain('HANDOVER-PACKAGE');
    expect(await sessionOf(ref)).toMatchObject({ provider: 'codex', lifecycle: 'active', switching: null });
    expect(r.switched).toHaveBeenCalledWith(ref);
    const letters = readLetters(project, workId, { from: 'parley', limit: 50 });
    expect(letters.some((message) => message.to.includes(leadId) && message.text.includes('continues on Codex'))).toBe(true);
  });

  it('отказ в согласии на папку не закрывает заменённую сессию: она спит с новым провайдером, switching снят', async () => {
    const r = rig({ consents: { request: vi.fn() } as never });
    const { ref } = await liveClaude(r);
    expect(await r.sessions.switchAgent(ref, request('codex'))).toMatchObject({ outcome: 'held' });
    const close = vi.fn(async () => {});
    const actions = createHeldLaunchActions({ launch: r.sessions.launch, close, retry: () => {} });
    await actions.refuseLaunch({ ref, mode: 'launch', by: 'human' });
    expect(close).not.toHaveBeenCalled();
    expect(await sessionOf(ref)).toMatchObject({ provider: 'codex', lifecycle: 'sleeping', switching: null, result: null });
  });

  it('сессия удалённого провайдера переходит на другой: прежний агент — provider-missing', async () => {
    const r = rig();
    const ref = await r.sessions.create({ projectPath: project, workId, provider: 'custom-claude-2', label: '', task: 'x', parent: null });
    await r.sessions.stop(ref);
    await writeCustomProviders([], customProvidersFile(home));
    events.length = 0;

    expect(await r.sessions.switchAgent(ref, request('claude'))).toMatchObject({ outcome: 'started' });
    const after = await sessionOf(ref);
    expect(after).toMatchObject({ provider: 'claude', lifecycle: 'active', switching: null });
    expect(after.previousAgents?.[0]).toMatchObject({ provider: 'custom-claude-2', reason: 'provider-missing' });
    expect(events).not.toContain('stop');
  });

  it('агент вне Parley (active без нашего PTY): только с force', async () => {
    const r = rig();
    const { ref } = await liveClaude(r);
    // Хост перезапущен: процесс жив у CLI, нашего PTY нет.
    const other = rig();
    await expect(other.sessions.switchAgent(ref, request('custom-claude-2'))).rejects.toThrow(/outside Parley/);
    expect(await other.sessions.switchAgent(ref, request('custom-claude-2', { force: true }))).toMatchObject({ outcome: 'started' });
    expect(r.pty.get(ref)).toBeDefined();
  });
});

describe('расход закрываемого отрезка (спека 5.9, 6.14)', () => {
  it('снимок — только окно [начало отрезка, замена), второй отрезок начинается концом первого', async () => {
    const r = rig();
    const { ref } = await liveClaude(r);
    const first = await sessionOf(ref);
    await r.sessions.switchAgent(ref, request('custom-claude-2'));
    const second = await sessionOf(ref);
    const one = second.previousAgents![0]!;
    expect(sliced[0]).toEqual({ binding: first.providerSessionId, windows: [{ from: first.startedAt, to: one.endedAt }] });
    expect(one.usage).toMatchObject({ input: 100, output: 50, binding: first.providerSessionId, closed: true, source: 'frozen-snapshot' });

    await r.sessions.switchAgent(ref, { ...request('claude'), requestId: '00000000-0000-4000-8000-000000000003' });
    const two = (await sessionOf(ref)).previousAgents![1]!;
    expect(two.startedAt).toBe(one.endedAt);
    expect(sliced[1]).toEqual({ binding: second.providerSessionId, windows: [{ from: one.endedAt, to: two.endedAt }] });
  });
});

describe('clearStaleSwitches: замена, оборванная прежним хостом (спека 6, восстановление)', () => {
  it('снимает switching у всех; заменённому агенту — уведомление, а Resume поднимает нового с пакетом', async () => {
    const r = rig();
    const { ref } = await liveClaude(r);
    const plain = await r.sessions.create({ projectPath: project, workId, provider: 'claude', label: '', task: 'y', parent: null });
    await r.sessions.stop(plain);
    await r.sessions.stop(ref);
    // Прежний хост упал: у `plain` — до замены в карте, у `ref` — после неё, но до запуска.
    const previousConversation = (await sessionOf(ref)).providerSessionId;
    await updateMap(project, workId, (map) => {
      const since = new Date().toISOString();
      const a = map.sessions.find((candidate) => candidate.id === plain.sessionId)!;
      a.switching = { id: 'old-1', to: 'codex', since };
      const b = map.sessions.find((candidate) => candidate.id === ref.sessionId)!;
      b.switching = { id: 'old-2', to: 'codex', since };
      b.previousAgents = [{
        provider: 'claude', model: null, effort: null, providerSessionId: b.providerSessionId, startedAt: b.startedAt,
        endedAt: since, reason: 'limit', requestedBy: 'human', carried: 'handover',
      }];
      b.provider = 'codex';
      b.providerSessionId = null;
    });
    notices.length = 0;
    const restarted = rig();
    await restarted.works.refresh();
    await restarted.sessions.clearStaleSwitches();

    expect((await sessionOf(plain)).switching).toBeNull();
    expect((await sessionOf(plain)).provider).toBe('claude');
    expect((await sessionOf(ref)).switching).toBeNull();
    expect(notices).toEqual([expect.objectContaining({ kind: 'launch-failed', text: expect.stringContaining('Resume starts it') })]);

    await restarted.sessions.launch(ref, 'resume');
    expect(launches.at(-1)?.launch.provider).toBe('codex');
    expect(launches.at(-1)?.launch.args.join('\n')).toContain('HANDOVER-PACKAGE');
    // Пакет собран заново, и хвост — по разговору прежнего агента из привязки (ревью №9).
    expect(restarted.handover.mock.calls[0]?.[5]).toBe(previousConversation);
  });
});

describe('switchOptions (спека 5.2, 6.10)', () => {
  it('цели, перенос транскрипта только между аккаунтами Claude, подсказка по запасу, что остаётся при сессии', async () => {
    const limits = { fiveHour: { usedPercent: 20, resetsAt: null }, week: null, at: new Date().toISOString() };
    const r = rig({}, () => true);
    const options = createSessionsService(
      { log: { info() {}, warn() {}, error() {} }, broadcast() {} } as unknown as HostContext,
      fakeWorks(),
      fakePty(),
      fakeActivity(),
      {
        providerVersions: { ready: Promise.resolve(), get: () => '2.1.314', fresh: async () => '2.1.314' },
        signedIn: () => true,
        spawnLimits: async () => ({ argMax: 1_000_000, pointerSize: 8 }),
        takeover: {
          alternatives: async () => [{ id: 'custom-claude-2', label: 'Claude Code 2', limits }],
          limits: (id) => (id === 'custom-claude-2' ? limits : null),
        },
      },
    );
    const { ref, leadId, roomId } = await liveClaude(r);
    await updateMap(project, workId, (map) => {
      const child = addSession(map, { provider: 'claude', label: 'child', task: '' });
      child.parent = ref.sessionId;
      // Заведённая через create_session: родителя в записи нет, есть `createdBy` (как в E2E T12).
      addSession(map, { provider: 'claude', label: 'peer child', task: '' }).createdBy = ref.sessionId;
      const closed = addSession(map, { provider: 'claude', label: 'closed child', task: '' });
      closed.createdBy = ref.sessionId;
      closed.lifecycle = 'closed';
      map.rooms.find((room) => room.id === roomId)!.ownerId = ref.sessionId;
      map.sessions.find((candidate) => candidate.id === ref.sessionId)!.stuck = {
        kind: 'limit', since: new Date().toISOString(), detail: null, resetsAt: null, window: null, account: null,
      } as SessionNeed;
    });

    const result = await options.switchOptions(ref);
    expect(result.current).toEqual({ provider: 'claude', available: false, reason: 'limit' });
    const byId = new Map(result.targets.map((target) => [target.id, target]));
    expect(byId.has('claude')).toBe(false);
    expect(byId.get('custom-claude-2')).toMatchObject({ available: true, transcript: true, limits, family: 'claude' });
    expect(byId.get('codex')).toMatchObject({ transcript: false });
    expect(byId.get('glm')).toMatchObject({ transcript: false });
    expect(result.suggested).toBe('custom-claude-2');
    expect(result.keeps).toMatchObject({ rooms: 1, leads: [], owns: [roomId], children: 2, unread: 1, worktree: null });
    expect(result.blockers).toEqual([]);
    expect(leadId).toBeDefined();
  });

  it('удалённый провайдер — provider-missing; закрытая сессия — блокировка', async () => {
    const r = rig();
    const ref = await r.sessions.create({ projectPath: project, workId, provider: 'custom-claude-2', label: '', task: 'x', parent: null });
    await r.sessions.stop(ref);
    await writeCustomProviders([], customProvidersFile(home));
    expect((await r.sessions.switchOptions(ref)).current).toEqual({ provider: 'custom-claude-2', available: false, reason: 'provider-missing' });
    await r.sessions.close(ref);
    expect((await r.sessions.switchOptions(ref)).blockers).toContain('session is closed');
  });
});

describe('carry: transcript — продолжение разговора на другом аккаунте Claude (спека 5.4, 5.4.1)', () => {
  const slug = '-tmp-parley-switch-project';
  const sourceRoot = () => path.join(home, 'claude-projects');
  const targetRoot = () => path.join(customProviderDir('custom-claude-2', home), 'projects');
  const sha = async (file: string) => createHash('sha256').update(await readFile(file)).digest('hex');

  /** Транскрипт прежнего агента в корне глобального Claude Code: `<slug>/<id>.jsonl` и каталог `<id>/`. */
  async function transcriptOf(id: string): Promise<string> {
    const file = path.join(sourceRoot(), slug, `${id}.jsonl`);
    await mkdir(path.join(sourceRoot(), slug, id, 'subagents'), { recursive: true });
    await writeFile(file, '{"type":"user","sessionId":"' + id + '"}\n');
    await writeFile(path.join(sourceRoot(), slug, id, 'subagents', 'agent-1.jsonl'), '{}\n');
    return file;
  }

  it('копия в папку цели, --resume <id> --fork-session --session-id <новый>; копия уходит после файла форка, источник цел', async () => {
    const r = rig();
    const { ref } = await liveClaude(r);
    const old = (await sessionOf(ref)).providerSessionId!;
    const source = await transcriptOf(old);
    const before = await sha(source);

    expect(await r.sessions.switchAgent(ref, request('custom-claude-2', { carry: 'transcript' }))).toEqual({
      outcome: 'started',
      carried: 'transcript',
    });
    const after = await sessionOf(ref);
    const fork = after.providerSessionId!;
    expect(fork).not.toBe(old);
    expect(after).toMatchObject({ provider: 'custom-claude-2', lifecycle: 'active', switching: null });
    expect(after.previousAgents?.[0]).toMatchObject({ providerSessionId: old, carried: 'transcript' });
    const { launch } = launches.at(-1)!;
    const at = launch.args.indexOf('--resume');
    expect(launch.args.slice(at, at + 5)).toEqual(['--resume', old, '--fork-session', '--session-id', fork]);
    expect(launch.env.CLAUDE_CONFIG_DIR).toBe(customProviderDir('custom-claude-2', home));
    expect(launch.args.at(-1)).toContain(transcriptNote(ref.sessionId, 'Claude Code 2', 'Claude Code', 'manual'));
    // Пакет передачи всё равно собран (на случай отката), но первым ходом форка не уходит.
    expect(launch.args.join('\n')).not.toContain('HANDOVER-PACKAGE');
    const copy = path.join(targetRoot(), slug, `${old}.jsonl`);
    expect(existsSync(copy)).toBe(true);
    expect(existsSync(path.join(targetRoot(), slug, old, 'subagents', 'agent-1.jsonl'))).toBe(true);

    // Claude Code записал форк с первым ходом: копия в папке цели больше не нужна.
    await writeFile(path.join(targetRoot(), slug, `${fork}.jsonl`), '{}\n');
    const started = Date.now();
    while (existsSync(copy) && Date.now() - started < 5000) await new Promise((resolve) => setTimeout(resolve, 50));
    expect(existsSync(copy)).toBe(false);
    expect(existsSync(path.join(targetRoot(), slug, `${fork}.jsonl`))).toBe(true);
    expect(await sha(source)).toBe(before);
    expect(existsSync(path.join(sourceRoot(), slug, old, 'subagents', 'agent-1.jsonl'))).toBe(true);
  });

  it('фейковый CLI (настоящий процесс): argv форка и папка аккаунта цели доходят до процесса', async () => {
    const stub = fileURLToPath(new URL('../../test/stub-agent.mjs', import.meta.url));
    process.env.PARLEY_CLAUDE_BIN = stub;
    const argsFile = path.join(home, 'args.json');
    process.env.STUB_ARGS_FILE = argsFile;
    const host = {
      version: '0.0.0', startedAt: new Date().toISOString(), paths: { dir: '', socket: '', token: '', pid: '', log: '' },
      log: { info() {}, warn() {}, error() {} }, clients: () => [], liveSessions: () => 0, broadcast() {},
      onShutdown() {}, shutdown: async () => {}, busy() {},
    } as unknown as HostContext;
    const pty = createPtyManager(host);
    const sessions = createSessionsService(host, fakeWorks(), pty, fakeActivity(), {
      providerVersions: { ready: Promise.resolve(), get: () => '2.1.314', fresh: async () => '2.1.314' },
      signedIn: () => true,
      spawnLimits: async () => ({ argMax: 1_000_000, pointerSize: 8 }),
      takeover: { handover: async () => ({ text: 'HANDOVER-PACKAGE', tailFile: null }) },
    });
    const waitArgs = async (): Promise<{ argv: string[]; env: Record<string, string | null> }> => {
      const started = Date.now();
      while (!existsSync(argsFile)) {
        if (Date.now() - started > 10_000) throw new Error('stub did not start');
        await new Promise((resolve) => setTimeout(resolve, 20));
      }
      return JSON.parse(await readFile(argsFile, 'utf8'));
    };
    try {
      const ref = await sessions.create({ projectPath: project, workId, provider: 'claude', label: '', task: 'x', parent: null });
      await waitArgs();
      const old = (await sessionOf(ref)).providerSessionId!;
      await transcriptOf(old);
      await rm(argsFile);

      expect(await sessions.switchAgent(ref, request('custom-claude-2', { carry: 'transcript' }))).toMatchObject({ carried: 'transcript' });
      const { argv } = await waitArgs();
      const fork = (await sessionOf(ref)).providerSessionId!;
      const at = argv.indexOf('--resume');
      expect(argv.slice(at, at + 5)).toEqual(['--resume', old, '--fork-session', '--session-id', fork]);
      expect(pty.get(ref)?.pid).toEqual(expect.any(Number));
    } finally {
      await sessions.stopAll();
    }
  }, 30_000);

  it('транскрипта прежнего агента нет — откат к пакету передачи, ответ называет это', async () => {
    const r = rig();
    const { ref } = await liveClaude(r);
    expect(await r.sessions.switchAgent(ref, request('custom-claude-2', { carry: 'transcript' }))).toEqual({
      outcome: 'started',
      carried: 'handover',
    });
    const { launch } = launches.at(-1)!;
    expect(launch.args).not.toContain('--fork-session');
    expect(launch.args.join('\n')).toContain('HANDOVER-PACKAGE');
    expect((await sessionOf(ref)).previousAgents?.[0]?.carried).toBe('handover');
  });

  it('форк не поднялся — копия убрана, запуск с пакетом передачи; сессия жива на новом аккаунте', async () => {
    const r = rig();
    const ref = await r.sessions.create({ projectPath: project, workId, provider: 'custom-claude-2', label: '', task: 'x', parent: null });
    const old = (await sessionOf(ref)).providerSessionId!;
    await mkdir(path.join(targetRoot(), slug), { recursive: true });
    const source = path.join(targetRoot(), slug, `${old}.jsonl`);
    await writeFile(source, '{}\n');
    // Шаблон resume глобального Claude Code без `--resume <id>`: форк план не соберёт.
    await writeFile(path.join(home, 'providers.json'), JSON.stringify({ claude: { resumeArgs: ['--continue', '--', '{prompt}'] } }));

    expect(await r.sessions.switchAgent(ref, request('claude', { carry: 'transcript' }))).toEqual({
      outcome: 'started',
      carried: 'handover',
    });
    expect(launches.at(-1)!.launch.args.join('\n')).toContain('HANDOVER-PACKAGE');
    expect(existsSync(path.join(sourceRoot(), slug, `${old}.jsonl`))).toBe(false);
    expect(existsSync(source)).toBe(true);
    expect(await sessionOf(ref)).toMatchObject({ provider: 'claude', lifecycle: 'active', switching: null });
    expect((await sessionOf(ref)).previousAgents?.[0]?.carried).toBe('handover');
  });

  it('потолок машины полон: замена с форком встаёт в очередь пакетом передачи — копия убрана, привязка и ответ говорят handover', async () => {
    let ticket: MachineTicket = { kind: 'start', live: 0, limit: 2 };
    const r = rig({ capacity: { admit: async () => ticket, settle() {}, pump() {} } });
    const { ref } = await liveClaude(r);
    const old = (await sessionOf(ref)).providerSessionId!;
    const source = await transcriptOf(old);
    const before = await sha(source);
    // Потолок заполнился, пока агент жил: новому агенту места нет.
    ticket = { kind: 'queue', reason: 'machine-limit', live: 2, limit: 2 };

    expect(await r.sessions.switchAgent(ref, request('custom-claude-2', { carry: 'transcript' }))).toEqual({
      outcome: 'queued',
      carried: 'handover',
    });

    // Продолжение из очереди поднимет нового агента пакетом передачи (`awaitingAgent`), а не форком: записи говорят то же.
    const queued = await sessionOf(ref);
    expect(queued).toMatchObject({
      provider: 'custom-claude-2',
      lifecycle: 'sleeping',
      switching: { to: 'custom-claude-2' },
      queued: { reason: 'machine-limit' },
    });
    expect(queued.previousAgents?.[0]).toMatchObject({ providerSessionId: old, carried: 'handover' });
    expect(r.pty.get(ref)).toBeUndefined();
    // Копия в папке цели не осталась ни файлом, ни каталогом разговора; источник цел.
    expect(existsSync(path.join(targetRoot(), slug, `${old}.jsonl`))).toBe(false);
    expect(existsSync(path.join(targetRoot(), slug, old))).toBe(false);
    expect(await sha(source)).toBe(before);

    // Слот освободился: очередь поднимает нового агента с пакетом передачи, без форка.
    ticket = { kind: 'start', live: 0, limit: 2 };
    await r.sessions.launch(ref, 'resume', { by: 'human' });
    const { launch } = launches.at(-1)!;
    expect(launch.provider).toBe('custom-claude-2');
    expect(launch.args).not.toContain('--fork-session');
    expect(launch.args.join('\n')).toContain('HANDOVER-PACKAGE');
    expect(await sessionOf(ref)).toMatchObject({ lifecycle: 'active', switching: null });
  });

  it('удалённый аккаунт Claude: перенос из его оставшейся папки; switchOptions предлагает transcript', async () => {
    const r = rig();
    const ref = await r.sessions.create({ projectPath: project, workId, provider: 'custom-claude-2', label: '', task: 'x', parent: null });
    await r.sessions.stop(ref);
    const old = (await sessionOf(ref)).providerSessionId!;
    await mkdir(path.join(targetRoot(), slug), { recursive: true });
    await writeFile(path.join(targetRoot(), slug, `${old}.jsonl`), '{}\n');
    await writeCustomProviders([], customProvidersFile(home));

    const options = await r.sessions.switchOptions(ref);
    expect(options.targets.find((target) => target.id === 'claude')?.transcript).toBe(true);
    expect(await r.sessions.switchAgent(ref, request('claude', { carry: 'transcript' }))).toMatchObject({ carried: 'transcript' });
    expect(existsSync(path.join(sourceRoot(), slug, `${old}.jsonl`))).toBe(true);
  });

  it('копию, которую прежний хост не убрал после форка, снимает старт хоста; без форка — оставляет', async () => {
    const r = rig();
    const { ref } = await liveClaude(r);
    const old = (await sessionOf(ref)).providerSessionId!;
    await transcriptOf(old);
    await r.sessions.switchAgent(ref, request('custom-claude-2', { carry: 'transcript' }));
    const fork = (await sessionOf(ref)).providerSessionId!;
    const copy = path.join(targetRoot(), slug, `${old}.jsonl`);

    const restarted = rig();
    await restarted.works.refresh();
    await restarted.sessions.clearStaleSwitches();
    expect(existsSync(copy)).toBe(true);

    await writeFile(path.join(targetRoot(), slug, `${fork}.jsonl`), '{}\n');
    await restarted.sessions.clearStaleSwitches();
    expect(existsSync(copy)).toBe(false);
    expect(existsSync(path.join(sourceRoot(), slug, `${old}.jsonl`))).toBe(true);
  });
});

describe('ревью критика: восстановление и гонки (2026-10-31)', () => {
  const limitNeed = (): SessionNeed =>
    ({ kind: 'limit', since: new Date().toISOString(), detail: null, resetsAt: '2026-10-31T19:27:00.000Z', window: null, account: null }) as SessionNeed;

  it('№2: причина — по снимку до остановки: лимит остаётся limit в привязке, строке и письме', async () => {
    const r = rig();
    const { ref, roomId, leadId } = await liveClaude(r);
    await updateMap(project, workId, (map) => {
      map.sessions.find((candidate) => candidate.id === ref.sessionId)!.stuck = limitNeed();
    });
    await r.sessions.switchAgent(ref, request('custom-claude-2'));
    const after = await sessionOf(ref);
    expect(after.stuck).toBeNull();
    expect(after.previousAgents?.[0]?.reason).toBe('limit');
    const feed = readLetters(project, workId, { roomId, limit: 50 });
    expect(feed.some((message) => message.text === switchLine(ref.sessionId, 'Claude Code 2', null, 'Claude Code', 'limit'))).toBe(true);
    expect(feed.find((message) => message.from === 'parley' && message.to.includes(leadId))?.text).toContain('hit its usage limit');
  });

  it('№11: лимит сбросился и агент работает, пока пробовалась цель — busy без force, процесс жив', async () => {
    const r = rig();
    const { ref } = await liveClaude(r);
    await updateMap(project, workId, (map) => {
      map.sessions.find((candidate) => candidate.id === ref.sessionId)!.stuck = limitNeed();
    });
    duringProbe = async () => {
      await updateMap(project, workId, (map) => {
        map.sessions.find((candidate) => candidate.id === ref.sessionId)!.stuck = null;
      });
      activityState = 'working';
    };
    await expect(r.sessions.switchAgent(ref, request('custom-claude-2'))).rejects.toMatchObject({ data: { reason: 'busy' } });
    expect(r.pty.get(ref)).toBeDefined();
    expect((await sessionOf(ref)).provider).toBe('claude');
  });

  it('критик A38a m3: удержанная замена без записи в памяти ответов — тот же requestId к другому провайдеру conflict, к тому же held', async () => {
    const r = rig({ consents: { request: vi.fn() } as never });
    const { ref } = await liveClaude(r);
    expect(await r.sessions.switchAgent(ref, request('codex'))).toMatchObject({ outcome: 'held' });
    // Новый сервис — пустая память ответов, `switching` в карте остаётся.
    const fresh = rig({ consents: { request: vi.fn() } as never });
    await fresh.works.refresh();
    await expect(fresh.sessions.switchAgent(ref, request('custom-claude-2'))).rejects.toMatchObject({ code: 'conflict', message: 'this requestId was used for another switch' });
    expect(await fresh.sessions.switchAgent(ref, request('codex'))).toEqual({ outcome: 'held', carried: 'handover' });
    expect(await sessionOf(ref)).toMatchObject({ provider: 'codex', switching: { id: request('codex').requestId, to: 'codex' } });
  });

  it('№1: held Codex → перезапуск хоста снял switching → Deny не закрывает заменённую сессию', async () => {
    const r = rig({ consents: { request: vi.fn() } as never });
    const { ref } = await liveClaude(r);
    expect(await r.sessions.switchAgent(ref, request('codex'))).toMatchObject({ outcome: 'held' });
    const restarted = rig({ consents: { request: vi.fn() } as never });
    await restarted.works.refresh();
    await restarted.sessions.clearStaleSwitches();
    expect((await sessionOf(ref)).switching).toBeNull();

    const close = vi.fn(async () => {});
    const switched = vi.fn();
    const actions = createHeldLaunchActions({ launch: restarted.sessions.launch, close, retry: () => {}, switched });
    await actions.refuseLaunch({ ref, mode: 'launch', by: 'human' });
    expect(close).not.toHaveBeenCalled();
    expect(switched).toHaveBeenCalledWith(ref);
    expect(await sessionOf(ref)).toMatchObject({ provider: 'codex', lifecycle: 'sleeping', result: null });
  });

  it('№5: согласие на папку есть, а запуск отказал — switching снят, будильник сброшен', async () => {
    const r = rig({ consents: { request: vi.fn() } as never });
    const { ref } = await liveClaude(r);
    expect(await r.sessions.switchAgent(ref, request('codex'))).toMatchObject({ outcome: 'held' });
    r.switched.mockClear();
    await grantTrust(project, 'window');
    argMax = 10;
    const actions = createHeldLaunchActions({ launch: (target, mode, choice) => r.sessions.launch(target, mode, choice), close: vi.fn(), retry: () => {} });
    await expect(actions.continueLaunch({ ref, mode: 'launch', by: 'human' })).rejects.toThrow(/spawn/);
    expect(await sessionOf(ref)).toMatchObject({ provider: 'codex', lifecycle: 'sleeping', switching: null });
    expect(r.switched).toHaveBeenCalledWith(ref);
  });
});

describe('ревью №10: форк вышел, не записав разговор', () => {
  const slug = '-tmp-parley-switch-project';
  const sourceRoot = () => path.join(home, 'claude-projects');
  const targetRoot = () => path.join(customProviderDir('custom-claude-2', home), 'projects');

  async function forked(r: Rig): Promise<{ ref: SessionRef; old: string; fork: string }> {
    const { ref } = await liveClaude(r);
    const old = (await sessionOf(ref)).providerSessionId!;
    await mkdir(path.join(sourceRoot(), slug), { recursive: true });
    await writeFile(path.join(sourceRoot(), slug, `${old}.jsonl`), '{}\n');
    expect(await r.sessions.switchAgent(ref, request('custom-claude-2', { carry: 'transcript' }))).toMatchObject({ carried: 'transcript' });
    await r.sessions.stop(ref);
    return { ref, old, fork: (await sessionOf(ref)).providerSessionId! };
  }

  it('следующий подъём повторяет форк от прежнего разговора, а не стартует голым брифом под id форка', async () => {
    const r = rig();
    const { ref, old, fork } = await forked(r);
    await r.sessions.launch(ref, 'resume');
    const { launch } = launches.at(-1)!;
    const at = launch.args.indexOf('--resume');
    expect(launch.args.slice(at, at + 3)).toEqual(['--resume', old, '--fork-session']);
    const next = (await sessionOf(ref)).providerSessionId!;
    expect(next).not.toBe(fork);
    expect(launch.args[at + 4]).toBe(next);
  });

  it('прежнего разговора больше нет — запуск с пакетом передачи, привязка помечена handover', async () => {
    const r = rig();
    const { ref, old } = await forked(r);
    await rm(path.join(sourceRoot(), slug, `${old}.jsonl`));
    await rm(path.join(targetRoot(), slug, `${old}.jsonl`));
    r.handover.mockClear();
    await r.sessions.launch(ref, 'resume');
    const { launch } = launches.at(-1)!;
    expect(launch.args).not.toContain('--fork-session');
    expect(launch.args.join('\n')).toContain('HANDOVER-PACKAGE');
    expect(r.handover.mock.calls[0]?.[5]).toBe(old);
    expect((await sessionOf(ref)).previousAgents?.at(-1)?.carried).toBe('handover');
  });
});

describe('switchAgent: роль сессии при замене (случай 2.2)', () => {
  const claudeArchitect = { id: 'claude:architect', source: 'claude', provider: 'claude', name: 'architect', nativeAgent: 'architect', description: '', path: '/fixture.md', readOnly: false } as const;
  const codexArchitect = { id: 'codex:architect', source: 'codex', provider: 'codex', name: 'architect', description: '', path: '/fixture.toml', prompt: 'Architect.', model: null, effort: null, sandboxMode: null, readOnly: false } as const;
  const both = buildRoleCatalog({ roles: [codexArchitect, claudeArchitect], diagnostics: [], partial: false });
  const onlyClaude = buildRoleCatalog({ roles: [claudeArchitect], diagnostics: [], partial: false });
  const architect = { source: 'claude', name: 'architect' } as const;

  it('роль другого семейства: одноимённая роль цели, ответ и привязка это называют', async () => {
    const r = rig({ roleCatalog: async () => both });
    const ref = await r.sessions.create({ projectPath: project, workId, provider: 'claude', label: 'backend', task: 'do it', parent: null, role: architect });
    launches.length = 0;

    const answer = await r.sessions.switchAgent(ref, request('codex'));

    expect(answer).toEqual({ outcome: 'started', carried: 'handover', role: { from: 'claude:architect', to: 'codex:architect' } });
    const after = await sessionOf(ref);
    expect(after.role).toEqual({ source: 'codex', name: 'architect' });
    expect(after.previousAgents?.[0]?.role).toEqual(architect);
    expect(launches).toHaveLength(1);
    // Одно уведомление о роли (спека 2026-11-12, 2.5): первый запуск той же смены второго не шлёт.
    expect(notices.filter((notice) => notice.kind === 'role-missing')).toEqual([
      expect.objectContaining({ text: `${sessionMention(ref.sessionId)} continues on Codex as architect (codex): architect no longer applies.` }),
    ]);
  });

  it('одноимённой роли нет — без роли, запуск идёт', async () => {
    const r = rig({ roleCatalog: async () => onlyClaude });
    const ref = await r.sessions.create({ projectPath: project, workId, provider: 'claude', label: 'backend', task: 'do it', parent: null, role: architect });
    launches.length = 0;

    const answer = await r.sessions.switchAgent(ref, request('codex'));

    expect(answer).toMatchObject({ outcome: 'started', role: { from: 'claude:architect', to: null } });
    expect((await sessionOf(ref)).role).toBeNull();
    expect(launches).toHaveLength(1);
    expect(notices.filter((notice) => notice.kind === 'role-missing')).toHaveLength(1);
  });

  it('карта 0.32.0: Resume снимает чужую роль на первом запуске', async () => {
    const r = rig({ roleCatalog: async () => both });
    const ref = await r.sessions.create({ projectPath: project, workId, provider: 'claude', label: 'backend', task: 'do it', parent: null });
    await r.sessions.stop(ref);
    // Как `s-289` в карте 0.32.0: провайдер Claude, роль Codex, замена уже записана, разговора у нового агента нет.
    await updateMap(project, workId, (map) => {
      const session = map.sessions.find((candidate) => candidate.id === ref.sessionId)!;
      session.role = { source: 'codex', name: 'architect' };
      session.providerSessionId = null;
      session.lifecycle = 'sleeping';
      session.previousAgents = [
        {
          provider: 'codex', model: null, effort: null, providerSessionId: 'old-thread',
          startedAt: session.startedAt, endedAt: '2026-11-01T10:00:00.000Z', reason: 'manual', requestedBy: 'human',
          carried: 'handover', costUsd: null,
        },
      ];
    });
    launches.length = 0;
    notices.length = 0;

    await r.sessions.launch(ref, 'resume');

    expect((await sessionOf(ref)).role).toEqual({ source: 'claude', name: 'architect' });
    expect(launches).toHaveLength(1);
    expect(notices.filter((notice) => notice.kind === 'role-missing')).toHaveLength(1);
  });
});

describe('switchAgent: смена роли с подтверждением (спека 2026-11-12, 2.3–2.7)', () => {
  const architect = { source: 'builtin', name: 'architect' } as const;
  const ack = { from: 'builtin:architect', to: null };
  const roleNotices = () => notices.filter((notice) => notice.kind === 'role-missing');
  const mapFile = async () => JSON.stringify(await readMap(project, workId));

  async function codexArchitect(r: Rig): Promise<SessionRef> {
    process.env.PARLEY_QWEN_BIN = path.join(home, 'agent');
    const ref = await r.sessions.create({ projectPath: project, workId, provider: 'codex', label: 'arch', task: 'design', parent: null, role: architect });
    launches.length = 0;
    events.length = 0;
    notices.length = 0;
    return ref;
  }

  it('критерий 5: встроенный architect Codex → Qwen без подтверждения — conflict, карта та же, switching нет', async () => {
    const r = rig({ roleCatalog: async () => buildRoleCatalog() });
    const ref = await codexArchitect(r);
    const before = await mapFile();

    await expect(r.sessions.switchAgent(ref, request('qwen'))).rejects.toMatchObject({
      code: 'conflict',
      message: 'Architect is a read-only role and does not run on Qwen Code. The session will continue without a role, and can edit files and run commands. Confirm the role change in the Parley window to continue.',
    });

    expect(await mapFile()).toBe(before);
    expect((await sessionOf(ref)).switching ?? null).toBeNull();
    expect(events).toEqual([]);
    expect(launches).toHaveLength(0);
    expect(roleNotices()).toHaveLength(0);
  });

  it('критерий 5: с совпадающим подтверждением — замена, роль null в карте, architect в привязке, запуск идёт, одно уведомление', async () => {
    const r = rig({ roleCatalog: async () => buildRoleCatalog() });
    const ref = await codexArchitect(r);

    const answer = await r.sessions.switchAgent(ref, request('qwen', { roleChange: ack }));

    expect(answer).toEqual({ outcome: 'started', carried: 'handover', role: { from: 'builtin:architect', to: null } });
    const after = await sessionOf(ref);
    expect(after).toMatchObject({ provider: 'qwen', role: null, switching: null });
    expect(after.previousAgents?.at(-1)?.role).toEqual(architect);
    expect(launches).toHaveLength(1);
    expect(launches[0]?.launch.provider).toBe('qwen');
    expect(roleNotices()).toEqual([
      expect.objectContaining({
        text: `${sessionMention(ref.sessionId)} continues on Qwen Code without a role: Architect no longer applies, and the read-only restriction is lifted.`,
      }),
    ]);
  });

  it('подтверждение другой смены — отказ «has changed», карта та же', async () => {
    const r = rig({ roleCatalog: async () => buildRoleCatalog() });
    const ref = await codexArchitect(r);
    const before = await mapFile();

    await expect(r.sessions.switchAgent(ref, request('qwen', { roleChange: { from: 'builtin:architect', to: 'builtin:executor' } }))).rejects.toMatchObject({
      code: 'conflict',
      message: 'The role change has changed since it was shown: Architect is a read-only role and does not run on Qwen Code. The session will continue without a role, and can edit files and run commands. Open the dialog again.',
    });
    expect(await mapFile()).toBe(before);
    expect(launches).toHaveLength(0);
  });

  it('контроль: architect Codex → Claude и сессия без роли — роль та же, подтверждение не нужно, уведомления о роли нет', async () => {
    const r = rig({ roleCatalog: async () => buildRoleCatalog() });
    const ref = await codexArchitect(r);
    expect(await r.sessions.switchAgent(ref, request('claude'))).toEqual({ outcome: 'started', carried: 'handover' });
    expect((await sessionOf(ref)).role).toEqual(architect);

    const plain = await r.sessions.create({ projectPath: project, workId, provider: 'codex', label: 'plain', task: '', parent: null });
    expect(await r.sessions.switchAgent(plain, { ...request('qwen'), requestId: '00000000-0000-4000-8000-000000000002' })).toEqual({ outcome: 'started', carried: 'handover' });
    expect((await sessionOf(plain)).role ?? null).toBeNull();
    expect(roleNotices()).toHaveLength(0);
  });

  it('switchOptions и roleChangeFor: смена роли у каждой цели', async () => {
    const r = rig({ roleCatalog: async () => buildRoleCatalog() });
    const ref = await codexArchitect(r);

    const { targets } = await r.sessions.switchOptions(ref);

    expect(targets.find((target) => target.id === 'qwen')?.roleChange).toMatchObject({ from: 'builtin:architect', to: null, readOnlyLost: true });
    expect(targets.find((target) => target.id === 'claude')?.roleChange).toBeNull();
    expect(await r.sessions.roleChangeFor(ref, 'qwen')).toMatchObject({ readOnlyLost: true });
    expect(await r.sessions.roleChangeFor(ref, 'claude')).toBeNull();
    expect(await r.sessions.roleChangeFor(ref, 'no-such-provider')).toBeNull();
  });

  it('T3: карточка agent-switch несёт смену роли; allow без подтверждения отказан, с подтверждением — роль null в карте', async () => {
    const r = rig({ roleCatalog: async () => buildRoleCatalog() });
    const ref = await codexArchitect(r);
    let switched: Promise<unknown> | undefined;
    const consents = createConsentsService({
      home,
      host: { broadcast: () => {}, log: { info() {}, warn() {}, error() {} } },
      trust: { grant: async () => undefined },
      continueLaunch: async () => {},
      refuseLaunch: async () => {},
      isLive: async () => false,
      switchAgent: (target, switchRequest) => {
        const started = r.sessions.switchAgent(target, switchRequest);
        switched = started;
        return started;
      },
      tellRequester: async () => {},
      noticeFailure: () => {},
    });
    const roleChange = await r.sessions.roleChangeFor(ref, 'qwen');
    const card = consents.requestSwitch({
      ref, provider: 'qwen', providerLabel: 'Qwen Code', model: null, reason: 'limit', requestedBy: { sessionId: 's-99', label: 'lead' },
      ...(roleChange === null ? {} : { roleChange }),
    });
    expect(card).toMatchObject({ roleChange: { from: 'builtin:architect', to: null, readOnlyLost: true } });

    await expect(consents.decide(card.id, 'allow')).rejects.toMatchObject({ code: 'bad_request' });
    expect(consents.list()).toHaveLength(1);
    expect((await sessionOf(ref)).provider).toBe('codex');

    await consents.decide(card.id, 'allow', 'window', undefined, undefined, { from: 'builtin:architect', to: null });
    await vi.waitFor(async () => expect(await sessionOf(ref)).toMatchObject({ provider: 'qwen', role: null }));
    expect(roleNotices()).toHaveLength(1);
    // Запуск после смены ещё пишет в проект: уборка папки его ждёт.
    await switched;
    consents.stop();
  });

  it('F2: роль Codex с непрочитанными настройками — подтверждение обязательно (fail closed)', async () => {
    const codexReviewer = { id: 'codex:reviewer', source: 'codex', provider: 'codex', name: 'reviewer', description: '', path: '/fixture.toml', prompt: 'Review.', model: null, effort: null, sandboxMode: null, readOnly: false } as const;
    const claudeReviewer = { id: 'claude:reviewer', source: 'claude', provider: 'claude', name: 'reviewer', nativeAgent: 'reviewer', description: '', path: '/fixture.md', readOnly: false } as const;
    const catalog = buildRoleCatalog({ roles: [codexReviewer, claudeReviewer], diagnostics: [{ source: 'codex', code: 'context-unverified' }], partial: false });
    const r = rig({ roleCatalog: async () => catalog });
    const ref = await r.sessions.create({ projectPath: project, workId, provider: 'codex', label: 'rev', task: '', parent: null });
    await updateMap(project, workId, (map) => {
      map.sessions.find((candidate) => candidate.id === ref.sessionId)!.role = { source: 'codex', name: 'reviewer' };
    });
    const before = await mapFile();

    await expect(r.sessions.switchAgent(ref, request('claude'))).rejects.toMatchObject({
      code: 'conflict',
      message: 'reviewer may be a read-only role (its Codex settings could not be verified) and does not run on Claude Code. The session will continue as reviewer (claude), and can edit files and run commands. Confirm the role change in the Parley window to continue.',
    });
    expect(await mapFile()).toBe(before);

    expect(await r.sessions.switchAgent(ref, { ...request('claude'), requestId: '00000000-0000-4000-8000-000000000003', roleChange: { from: 'codex:reviewer', to: 'claude:reviewer' } })).toMatchObject({
      outcome: 'started', role: { from: 'codex:reviewer', to: 'claude:reviewer' },
    });
    expect((await sessionOf(ref)).role).toEqual({ source: 'claude', name: 'reviewer' });
  });

  it('F2/F4: застрявшая сессия с непрочитанной ролью Codex — отказ «may be», одно уведомление, карта та же', async () => {
    const codexReviewer = { id: 'codex:reviewer', source: 'codex', provider: 'codex', name: 'reviewer', description: '', path: '/fixture.toml', prompt: 'Review.', model: null, effort: null, sandboxMode: null, readOnly: false } as const;
    const catalog = buildRoleCatalog({ roles: [codexReviewer], diagnostics: [{ source: 'codex', code: 'context-unverified' }], partial: false });
    const r = rig({ roleCatalog: async () => catalog });
    const ref = await r.sessions.create({ projectPath: project, workId, provider: 'codex', label: 'rev', task: '', parent: null });
    await r.sessions.stop(ref);
    await updateMap(project, workId, (map) => {
      const session = map.sessions.find((candidate) => candidate.id === ref.sessionId)!;
      session.provider = 'claude';
      session.role = { source: 'codex', name: 'reviewer' };
      session.providerSessionId = null;
      session.lifecycle = 'sleeping';
      session.previousAgents = [
        {
          provider: 'codex', model: null, effort: null, providerSessionId: 'old-thread',
          startedAt: session.startedAt, endedAt: '2026-11-12T10:00:00.000Z', reason: 'manual', requestedBy: 'human',
          carried: 'handover', costUsd: null,
        },
      ];
    });
    const before = await mapFile();
    launches.length = 0;
    notices.length = 0;
    const refusal = `reviewer may be a read-only role (its Codex settings could not be verified) and does not run on Claude Code. Continue ${sessionMention(ref.sessionId)} on Codex again to keep the role; from there you can continue it on Claude Code without the role.`;

    await expect(r.sessions.launch(ref, 'resume')).rejects.toThrow(refusal);

    expect(await mapFile()).toBe(before);
    expect(launches).toHaveLength(0);
    expect(notices).toEqual([expect.objectContaining({ kind: 'role-missing', text: refusal })]);
  });

  it('2.6–2.7: застрявшая сессия (Qwen, architect, ждёт агента) — отказ запуска называет Codex, карта та же', async () => {
    const r = rig({ roleCatalog: async () => buildRoleCatalog() });
    const ref = await codexArchitect(r);
    await r.sessions.stop(ref);
    // Как замена 0.35.0: карта уже на Qwen с ролью architect, разговора у нового агента нет.
    await updateMap(project, workId, (map) => {
      const session = map.sessions.find((candidate) => candidate.id === ref.sessionId)!;
      session.provider = 'qwen';
      session.providerSessionId = null;
      session.lifecycle = 'sleeping';
      session.previousAgents = [
        {
          provider: 'codex', model: null, effort: null, providerSessionId: 'old-thread',
          startedAt: session.startedAt, endedAt: '2026-11-12T10:00:00.000Z', reason: 'manual', requestedBy: 'human',
          carried: 'handover', costUsd: null,
        },
      ];
    });
    const before = await mapFile();
    launches.length = 0;
    notices.length = 0;

    const refusal = `Architect is a read-only role and does not run on Qwen Code. Continue ${sessionMention(ref.sessionId)} on Codex again to keep the role; from there you can continue it on Qwen Code without the role.`;
    // F5: машинная метка — окно показывает текст хоста в тосте Resume.
    await expect(r.sessions.launch(ref, 'resume')).rejects.toMatchObject({ code: 'conflict', message: refusal, data: { reason: 'role-change' } });

    expect(await mapFile()).toBe(before);
    expect(launches).toHaveLength(0);
    // F4: окно показывает текст хоста у `role-missing` — ровно одно уведомление с текстом отказа.
    // F6: общий `launch-failed` не прячет его в строке статуса — отказ роли идёт только как `role-missing`.
    expect(notices).toEqual([expect.objectContaining({ kind: 'role-missing', text: refusal })]);
  });
});
