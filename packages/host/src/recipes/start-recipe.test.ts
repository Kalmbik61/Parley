import { mkdir, mkdtemp, rm, writeFile, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  addRoom,
  archiveRoom,
  buildRoleCatalog,
  configPath,
  createPendingSession,
  createWork,
  readStoredMap,
  recipeStartKey,
  saveConfig,
  setWorkStatus,
  sessionMention,
  SYSTEM,
  updateMap,
} from '@parley/core';
import type { ParleyConfig, ProviderRow, WindowWorkMap } from '@parley/core';
import type { HostContext } from '../context.js';
import type { ActivityService } from '../activity/activity-service.js';
import { createPtyManager } from '../pty/pty-manager.js';
import { createSessionsService } from '../sessions/sessions-service.js';
import type { CreatedSession, CreateSessionInput, SessionsService } from '../sessions/sessions-service.js';
import type { WorksService } from '../works/works-service.js';
import { HostError } from '../errors.js';
import { createRecipeStarter } from './start-recipe.js';
import type { RecipeStarterDeps, StartRecipeInput } from './start-recipe.js';

const STUB = fileURLToPath(new URL('../../test/stub-agent.mjs', import.meta.url));

// Каждый запуск поднимает настоящие процессы заглушки агента (до четырёх на вызов): под нагрузкой пяти секунд мало.
vi.setConfig({ testTimeout: 60_000 });

/** Минимальные заглушки, как в `sessions-service.test.ts`: сервису сессий нужны только эти поля. */
function fakeHost(): HostContext {
  return ({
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
  }) as unknown as HostContext;
}

function fakeWorks(): WorksService {
  return ({
    start: async () => {},
    snapshot: () => ({ entries: [], branches: {} }),
    entry: () => undefined,
    firstReadDone: () => false,
    onChange: () => () => {},
    stop: async () => {},
  }) as unknown as WorksService;
}

function fakeActivity(): ActivityService {
  return ({
    start: async () => {},
    get: () => undefined,
    markSeen: () => {},
    logFile: () => null,
    onChange: () => () => {},
    stop: async () => {},
  }) as unknown as ActivityService;
}

const CLAUDE: ProviderRow = { id: 'claude', label: 'Claude', family: 'claude', available: true, needs: null, models: null, effort: false, limits: null };

let project = '';
let workId = '';
let caller = '';
let service: SessionsService;
let calls: CreateSessionInput[];
const savedEnv: Record<string, string | undefined> = {};

beforeEach(async () => {
  for (const [key, value] of Object.entries({ PARLEY_CLAUDE_BIN: STUB, PARLEY_SKILL_NAVIGATOR: '0' })) {
    savedEnv[key] = process.env[key];
    process.env[key] = value;
  }
  project = await mkdtemp(path.join(tmpdir(), 'parley-start-recipe-'));
  workId = (await createWork(project, { title: 'Recipes', goal: '' })).work.id;
  caller = await createPendingSession(project, workId, { provider: 'claude', label: 'Human main', task: 'Coordinate', parent: null, contextFrom: [] });
  service = createSessionsService(fakeHost(), fakeWorks(), createPtyManager(fakeHost()), fakeActivity());
  calls = [];
});

afterEach(async () => {
  await service.stopAll();
  for (const [key, value] of Object.entries(savedEnv)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  // Настройки лимитов живут в доме-песочнице процесса: следующий тест начинает с умолчаний.
  await rm(configPath(), { force: true });
  await rm(project, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
});

/** Стартер на настоящем `SessionsService`; `wrap` подменяет создание сессии (сбой строки, очередь машины). */
function starter(options: {
  providers?: ProviderRow[];
  wrap?: (input: CreateSessionInput, real: (input: CreateSessionInput) => Promise<CreatedSession>) => Promise<CreatedSession>;
} = {}) {
  const deps: RecipeStarterDeps = {
    createSession: async (input) => {
      calls.push(input);
      const real = (next: CreateSessionInput) => service.create(next);
      return options.wrap === undefined ? real(input) : options.wrap(input, real);
    },
    roleCatalog: async () => buildRoleCatalog(),
    providers: async () => options.providers ?? [CLAUDE],
    now: () => Date.now(),
  };
  return createRecipeStarter(deps);
}

const input = (over: Partial<StartRecipeInput> = {}): StartRecipeInput => ({
  projectPath: project,
  workId,
  recipeId: 'builtin:plan-build',
  goal: 'Export a room plan as CSV. Acceptance: the button downloads a file.',
  starter: { kind: 'session', sessionId: caller },
  ...over,
});

const stored = (): WindowWorkMap => readStoredMap(project, workId);
const others = (map: WindowWorkMap) => map.sessions.filter((session) => session.id !== caller);

/** Отказ хоста: код ответа агенту — `data.code`. */
async function refusedWith(promise: Promise<unknown>): Promise<{ code: unknown; message: string; data: Record<string, unknown> }> {
  const error = await promise.then(() => null, (reason: unknown) => reason);
  expect(error).toBeInstanceOf(HostError);
  const host = error as HostError;
  return { code: host.data?.['code'], message: host.message, data: host.data ?? {} };
}

async function writeRecipe(name: string, text: string): Promise<void> {
  await mkdir(path.join(project, '.parley', 'recipes'), { recursive: true });
  await writeFile(path.join(project, '.parley', 'recipes', `${name}.md`), text);
}

const projectRecipe = (mode: string, agents: string) =>
  `---\nname: Mine\ndescription: Own recipe\nmode: ${mode}\nagents:\n${agents}---\nMy playbook.\n`;
const TWO_AGENTS = '  - role: builtin:planner\n    lead: true\n  - role: builtin:critic\n';

describe('запуск рецепта с хоста (спека запуска рецепта, 3, 5, 6)', () => {
  it('plan-build от сессии человека: 4 сессии с recipeStart, origin и createdBy, комната verified, строка ленты первой, письмо с целью, без приглашений', async () => {
    const goal = input().goal;
    const result = await starter().start(input());
    const map = stored();
    const key = recipeStartKey(caller, 'builtin:plan-build', goal);

    expect(result).toMatchObject({ workId, recipeId: 'builtin:plan-build', mode: 'verified', existing: false });
    expect(result).not.toHaveProperty('queued');
    expect(result).not.toHaveProperty('held');
    expect(result.sessionIds).toHaveLength(4);
    expect(result.leadSessionId).toBe(result.sessionIds[0]);

    const created = result.sessionIds.map((id) => map.sessions.find((session) => session.id === id)!);
    expect(created.map((session) => session.role)).toEqual([
      { source: 'builtin', name: 'planner' },
      { source: 'builtin', name: 'critic' },
      { source: 'builtin', name: 'executor' },
      { source: 'builtin', name: 'reviewer' },
    ]);
    created.forEach((session, row) => {
      expect(session).toMatchObject({ origin: 'agent', createdBy: caller, recipeStart: { key, row } });
    });
    expect(created[0]!.task).toBe(`You lead a Parley room started from the recipe "Plan & build" by ${caller}. Its goal arrives as a letter in a moment; the playbook is in your Parley context or arrives as a letter. Wait with wait_for("inbox", 1500), then plan with the human.`);
    expect(created[1]!.task).toBe('You are a participant of a Parley room started from the recipe "Plan & build". Your part arrives from the room lead as a letter: wait for it with wait_for("inbox", 1500).');

    const room = map.rooms.find((candidate) => candidate.id === result.roomId)!;
    expect(room).toMatchObject({
      creator: caller, ownerId: caller, lead: result.leadSessionId, mode: 'verified',
      members: result.sessionIds, start: { by: caller, key }, recipe: { id: 'builtin:plan-build' },
    });

    const feed = map.messages.filter((message) => message.roomId === room.id);
    expect(feed[0]).toMatchObject({ from: SYSTEM, text: expect.stringContaining(`Started by ${sessionMention(caller)} from recipe `) });
    const fromCaller = map.messages.filter((message) => message.from === caller);
    // Письмо от владельца — только одно: цель ведущему; приглашений участникам нет.
    expect(fromCaller).toHaveLength(1);
    expect(fromCaller[0]).toMatchObject({ to: [result.leadSessionId], roomId: room.id, kind: 'note', text: goal });
  });

  it('builtin:review (режим free) — отказ mode, ни одной сессии', async () => {
    const refused = await refusedWith(starter().start(input({ recipeId: 'builtin:review' })));
    expect(refused.code).toBe('mode');
    expect(refused.message).toBe('mode: recipe builtin:review runs in free mode, where work starts without a plan the human accepts; ask the human to start it from the New session or room dialog.');
    expect(calls).toHaveLength(0);
    expect(others(stored())).toHaveLength(0);
  });

  it('рецепт проекта в режиме discussion — mode; в режиме checklist — запускается', async () => {
    await writeRecipe('talk', projectRecipe('discussion', TWO_AGENTS));
    await writeRecipe('steps', projectRecipe('checklist', TWO_AGENTS).replace('name: Mine', 'name: Steps'));
    expect((await refusedWith(starter().start(input({ recipeId: 'project:talk' })))).code).toBe('mode');
    expect(calls).toHaveLength(0);

    const result = await starter().start(input({ recipeId: 'project:steps' }));
    expect(result).toMatchObject({ mode: 'checklist', existing: false });
    expect(result.sessionIds).toHaveLength(2);
    expect(stored().rooms.find((room) => room.id === result.roomId)?.mode).toBe('checklist');
  });

  it('два одновременных одинаковых вызова — одна комната, 4 сессии, тот же roomId', async () => {
    const shared = starter();
    const [first, second] = await Promise.all([shared.start(input()), shared.start(input())]);
    expect(second.roomId).toBe(first.roomId);
    expect(second.sessionIds).toEqual(first.sessionIds);
    expect(calls).toHaveLength(4);
    const map = stored();
    expect(others(map)).toHaveLength(4);
    expect(map.rooms.filter((room) => room.start !== undefined)).toHaveLength(1);

    // Третий вызов после — готовая комната, ничего не создано.
    const again = await shared.start(input({ goal: `  ${input().goal}  ` }));
    expect(again).toMatchObject({ roomId: first.roomId, existing: true, sessionIds: first.sessionIds, leadSessionId: first.leadSessionId });
    expect(calls).toHaveLength(4);
  });

  it('тот же ключ идёт дольше 300 с — второй вызов получает starting, первый заканчивает сам', async () => {
    let release: () => void = () => {};
    const gate = new Promise<void>((resolve) => { release = resolve; });
    const shared = starter({ wrap: async (next, real) => { await gate; return real(next); } });
    const first = shared.start(input());
    await vi.waitFor(() => expect(calls).toHaveLength(1));
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    try {
      const second = refusedWith(shared.start(input()));
      await vi.advanceTimersByTimeAsync(300_000);
      const refused = await second;
      expect(refused.code).toBe('starting');
      expect(refused.message).toBe('starting: a start with the same recipe and goal is still in progress; call start_recipe again in a minute.');
    } finally {
      vi.useRealTimers();
    }
    release();
    expect((await first).sessionIds).toHaveLength(4);
    expect(stored().rooms.filter((room) => room.start !== undefined)).toHaveLength(1);
  });

  it('сессии созданы, комнаты нет (перезапуск хоста между ними) — повтор новых сессий не создаёт, комната из них', async () => {
    const key = recipeStartKey(caller, 'builtin:plan-build', input().goal);
    const at = new Date().toISOString();
    const roles = ['planner', 'critic', 'executor', 'reviewer'];
    const earlier: string[] = [];
    for (const [row, name] of roles.entries()) {
      const created = await service.create({
        projectPath: project, workId, provider: 'claude', label: '', task: 'Wait for the room.', parent: null,
        requestedBy: caller, recipeStart: { key, row, at }, role: { source: 'builtin', name },
      });
      earlier.push(created.sessionId);
    }

    const result = await starter().start(input());
    expect(calls).toHaveLength(0);
    expect(result.sessionIds).toEqual(earlier);
    expect(stored().rooms.find((room) => room.id === result.roomId)?.members).toEqual(earlier);
  });

  it('сбой третьей строки — partial с двумя id; повтор новым стартером (перезапуск) создаёт третью и четвёртую и комнату', async () => {
    let n = 0;
    const failing = starter({
      wrap: async (next, real) => {
        n += 1;
        if (n === 3) throw new Error('worktree could not be created');
        return real(next);
      },
    });
    const refused = await refusedWith(failing.start(input()));
    expect(refused.code).toBe('partial');
    const firstTwo = refused.data['sessionIds'] as string[];
    expect(firstTwo).toHaveLength(2);
    expect(refused.data['failed']).toMatchObject({ row: 3, role: 'builtin:executor', message: 'worktree could not be created' });
    expect(refused.message).toContain(`partial: created ${firstTwo.join(', ')}; row 3 (builtin:executor) failed: worktree could not be created.`);
    expect(refused.message).toContain('Do not put these sessions in a room yourself.');
    expect(stored().rooms).toHaveLength(0);

    calls = [];
    const result = await starter().start(input());
    expect(calls.map((call) => call.recipeStart?.row)).toEqual([2, 3]);
    expect(result.sessionIds.slice(0, 2)).toEqual(firstTwo);
    expect(result.sessionIds).toHaveLength(4);
    expect(others(stored())).toHaveLength(4);
  });

  describe('сессия строки потеряна до записи комнаты — partial без комнаты, повтор создаёт строку заново', () => {
    const loseFirstRow = async (lose: (sessionId: string) => Promise<void>) => {
      let first = '';
      let n = 0;
      const losing = starter({
        wrap: async (next, real) => {
          n += 1;
          const created = await real(next);
          if (n === 1) first = created.sessionId;
          // Вторая строка создана — первую закрыли или забрали в другую комнату, пока создавались следующие.
          if (n === 2) await lose(first);
          return created;
        },
      });
      const refused = await refusedWith(losing.start(input()));
      expect(refused.code).toBe('partial');
      expect(refused.message).toContain(`the room was not created: session ${first} of row 1 was closed or joined another room`);
      expect(refused.data['sessionIds']).not.toContain(first);
      expect(refused.data['sessionIds']).toHaveLength(3);
      expect(stored().rooms.filter((room) => room.start !== undefined)).toHaveLength(0);

      calls = [];
      const retried = await starter().start(input());
      expect(calls.map((call) => call.recipeStart?.row)).toEqual([0]);
      expect(retried.sessionIds[0]).not.toBe(first);
      expect(retried.sessionIds.slice(1)).toEqual(refused.data['sessionIds']);
      expect(stored().rooms.find((room) => room.id === retried.roomId)?.members).not.toContain(first);
    };

    it('закрыта', async () => {
      await loseFirstRow((sessionId) => service.close({ projectPath: project, workId, sessionId }, 'human'));
    });

    it('вошла в другую комнату', async () => {
      await loseFirstRow(async (sessionId) => {
        await updateMap(project, workId, (map) => {
          addRoom(map, { title: 'Elsewhere', creator: 'human', ownerId: null, members: [sessionId], lead: sessionId });
        });
      });
    });
  });

  it('вызывающего закрыли до записи комнаты — partial с его отказом, комнаты нет, созданные сессии названы', async () => {
    let n = 0;
    const closing = starter({
      wrap: async (next, real) => {
        n += 1;
        const created = await real(next);
        // Последняя строка создана — человек закрыл вызывающего, пока запуск не дошёл до комнаты.
        if (n === 4) await service.close({ projectPath: project, workId, sessionId: caller }, 'human');
        return created;
      },
    });
    const refused = await refusedWith(closing.start(input()));
    expect(refused.code).toBe('partial');
    expect(refused.message).toContain('the room was not created: caller-unavailable: this session is no longer available.');
    const created = refused.data['sessionIds'] as string[];
    expect(created).toHaveLength(4);
    expect(created).toEqual(calls.map((_, index) => stored().sessions.find((session) => session.recipeStart?.row === index)?.id));
    const map = stored();
    expect(map.rooms).toHaveLength(0);
    expect(map.messages.filter((message) => message.from === caller)).toHaveLength(0);
  });

  it('комната ключа в архиве — новый вызов собирает новую комнату из новых сессий', async () => {
    const shared = starter();
    const first = await shared.start(input());
    await updateMap(project, workId, (map, letters) => { archiveRoom(map, letters, first.roomId); });

    const second = await shared.start(input());
    expect(second.existing).toBe(false);
    expect(second.roomId).not.toBe(first.roomId);
    expect(second.sessionIds.some((id) => first.sessionIds.includes(id))).toBe(false);
    const map = stored();
    expect(map.rooms.find((room) => room.id === first.roomId)?.members).toEqual(first.sessionIds);
    expect(others(map)).toHaveLength(8);
  });

  describe('бюджет до первой сессии: отказ своим кодом, ни одной сессии', () => {
    const refusedBefore = async (config: Partial<ParleyConfig>, expected: { code: string; scope: string }) => {
      await saveConfig(config);
      const refused = await refusedWith(starter().start(input()));
      expect(refused.code).toBe(expected.code);
      expect(refused.data['scope']).toBe(expected.scope);
      expect(refused.message).toContain('Only the human can raise this limit');
      expect(calls).toHaveLength(0);
      const map = stored();
      expect(others(map).filter((session) => session.recipeStart !== undefined)).toHaveLength(0);
      expect(map.rooms.filter((room) => room.start !== undefined)).toHaveLength(0);
    };

    it('новые сессии работы', async () => {
      await refusedBefore({ workNewSessions: 3 }, { code: 'new-sessions', scope: 'work' });
    });

    it('новые сессии комнаты вызывающего', async () => {
      const peer = await createPendingSession(project, workId, { provider: 'claude', label: 'Peer', task: 'Help', parent: null, contextFrom: [] });
      await updateMap(project, workId, (map) => {
        addRoom(map, { title: 'Plain', creator: 'human', ownerId: null, members: [caller, peer], lead: caller });
      });
      await refusedBefore({ roomNewSessions: 3 }, { code: 'new-sessions', scope: 'room' });
    });

    it('одновременно живущие сессии работы', async () => {
      await refusedBefore({ workConcurrent: 3 }, { code: 'concurrent', scope: 'work' });
    });

    it('бюджет писем работы', async () => {
      const peer = await createPendingSession(project, workId, { provider: 'claude', label: 'Peer', task: 'Help', parent: null, contextFrom: [] });
      await updateMap(project, workId, (_map, letters) => {
        letters.add({ from: peer, to: [caller], roomId: null, kind: 'note', text: 'hello' });
      });
      await refusedBefore({ workMessages: 1 }, { code: 'messages', scope: 'work' });
    });

    it('личный потолок писем вызывающего', async () => {
      const peer = await createPendingSession(project, workId, { provider: 'claude', label: 'Peer', task: 'Help', parent: null, contextFrom: [] });
      await updateMap(project, workId, (_map, letters) => {
        letters.add({ from: caller, to: [peer], roomId: null, kind: 'note', text: 'hello' });
      });
      await saveConfig({ messageRate: 1 });
      const refused = await refusedWith(starter().start(input()));
      expect(refused.code).toBe('messages');
      expect(refused.message).toContain('too many messages: 1 from this session in the last hour (limit 1)');
      expect(calls).toHaveLength(0);
    });
  });

  it('машина в пределе — сессии создаются, queued по каждой; машина свободна — без queued и held', async () => {
    const busy = await starter({ wrap: async (next, real) => ({ ...(await real(next)), queued: 'machine-limit' }) }).start(input());
    expect(busy.sessionIds).toHaveLength(4);
    expect(busy.queued).toEqual(Object.fromEntries(busy.sessionIds.map((id) => [id, 'machine-limit'])));
    expect(busy).not.toHaveProperty('held');
    expect(stored().rooms.find((room) => room.id === busy.roomId)).toBeDefined();
  });

  it('исполнитель, созданный человеком, — role; сессия с origin agent — origin; карта не изменилась', async () => {
    const executor = await createPendingSession(project, workId, { provider: 'claude', label: 'Exec', task: 'Build', parent: null, contextFrom: [], role: { source: 'builtin', name: 'executor' } });
    const agentMade = await createPendingSession(project, workId, { provider: 'claude', label: 'Made', task: 'Build', parent: null, contextFrom: [], origin: 'agent' });
    const before = stored();

    const role = await refusedWith(starter().start(input({ starter: { kind: 'session', sessionId: executor } })));
    expect(role.code).toBe('role');
    expect(role.message).toBe('role: start_recipe is not for the built-in executor role; ask the human or a session that leads or plans.');
    const origin = await refusedWith(starter().start(input({ starter: { kind: 'session', sessionId: agentMade } })));
    expect(origin.code).toBe('origin');
    expect(origin.message).toBe(`origin: ${agentMade} was created by another session; only a session the human started may start a recipe. Ask the human.`);

    expect(calls).toHaveLength(0);
    const after = stored();
    expect(after.sessions).toEqual(before.sessions);
    expect(after.rooms).toEqual(before.rooms);
    expect(after.messages).toEqual(before.messages);
  });

  it("сессия доски (launchBy: 'board', origin board) с ролью builtin:planner — отказ origin; карта не изменилась", async () => {
    const board = await service.create({
      projectPath: project, workId, provider: 'claude', label: 'b-012 · Planner · bd7-1', task: 'Started from the board', parent: null,
      role: { source: 'builtin', name: 'planner' }, launchBy: 'board', deferLaunch: true,
    });
    const before = stored();

    const origin = await refusedWith(starter().start(input({ starter: { kind: 'session', sessionId: board.sessionId } })));
    expect(origin.code).toBe('origin');
    expect(origin.message).toBe(`origin: ${board.sessionId} was created by the board; only a session the human started may start a recipe. Ask the human.`);

    expect(calls).toHaveLength(0);
    const after = stored();
    expect(after.sessions).toEqual(before.sessions);
    expect(after.rooms).toEqual(before.rooms);
  });

  it('четвёртый запуск за час — recipe-limit; упавший (partial) запуск занимает место', async () => {
    const debug = (goal: string): StartRecipeInput => input({ recipeId: 'builtin:debug', goal });
    await starter().start(debug('First bug'));
    let n = 0;
    const failing = starter({
      wrap: async (next, real) => {
        n += 1;
        if (n === 2) throw new Error('provider vanished');
        return real(next);
      },
    });
    expect((await refusedWith(failing.start(debug('Second bug')))).code).toBe('partial');
    await starter().start(debug('Third bug'));
    calls = [];

    const refused = await refusedWith(starter().start(debug('Fourth bug')));
    expect(refused.code).toBe('recipe-limit');
    expect(refused.message).toBe('recipe-limit: 3 recipe starts in this workspace in the last hour (limit 3). Wait, use a room you own, or ask the human.');
    expect(calls).toHaveLength(0);
  });

  it('две комнаты и частичный запуск за час — повтор той же цели достраивает комнату; четвёртый отдельный запуск — recipe-limit', async () => {
    const debug = (goal: string): StartRecipeInput => input({ recipeId: 'builtin:debug', goal });
    await starter().start(debug('First bug'));
    await starter().start(debug('Second bug'));
    let n = 0;
    const failing = starter({
      wrap: async (next, real) => {
        n += 1;
        if (n === 2) throw new Error('provider vanished');
        return real(next);
      },
    });
    const partial = await refusedWith(failing.start(debug('Third bug')));
    expect(partial.code).toBe('partial');

    const retried = await starter().start(debug('Third bug'));
    expect(retried.existing).toBe(false);
    expect(retried.sessionIds[0]).toBe((partial.data['sessionIds'] as string[])[0]);
    expect(retried.sessionIds).toHaveLength(2);
    calls = [];

    const refused = await refusedWith(starter().start(debug('Fourth bug')));
    expect(refused.code).toBe('recipe-limit');
    expect(calls).toHaveLength(0);
    expect(stored().rooms.filter((room) => room.start !== undefined)).toHaveLength(3);
  });

  it('модель вне списка провайдера уходит без модели, а не падает bad_request', async () => {
    await writeRecipe('models', projectRecipe('verified', '  - role: builtin:planner\n    lead: true\n    provider: claude\n    model: retired-model\n  - role: builtin:critic\n    provider: claude\n    model: sonnet\n'));
    const withModels: ProviderRow = { ...CLAUDE, models: [{ id: 'sonnet', label: 'Sonnet' }] as ProviderRow['models'] };
    const result = await starter({ providers: [withModels] }).start(input({ recipeId: 'project:models' }));
    expect(result.sessionIds).toHaveLength(2);
    expect(calls[0]).not.toHaveProperty('model');
    expect(calls[1]?.model).toBe('sonnet');
  });

  it('рецепт с удалённым режимом autonomous — mode с причиной, ни одной сессии, файл прежний', async () => {
    await writeRecipe('auto', projectRecipe('autonomous', TWO_AGENTS));
    const refused = await refusedWith(starter().start(input({ recipeId: 'project:auto' })));
    expect(refused.code).toBe('mode');
    expect(refused.message).toContain('the Autonomous mode, which was removed');
    expect(calls).toHaveLength(0);
    expect(others(stored())).toHaveLength(0);
    expect(await readFile(path.join(project, '.parley', 'recipes', 'auto.md'), 'utf8')).toBe(projectRecipe('autonomous', TWO_AGENTS));
  });

  it('несуществующий рецепт — recipe-missing; рецепт с отсутствующей ролью — recipe-not-ready', async () => {
    expect((await refusedWith(starter().start(input({ recipeId: 'project:nothing' })))).code).toBe('recipe-missing');
    await writeRecipe('ghost', projectRecipe('verified', '  - role: claude:ghost\n    lead: true\n  - role: builtin:critic\n'));
    const refused = await refusedWith(starter().start(input({ recipeId: 'project:ghost' })));
    expect(refused.code).toBe('recipe-not-ready');
    expect(refused.message).toBe('recipe-not-ready: row 1 (claude:ghost) is role-missing; fix the recipe or ask the human.');
    expect(calls).toHaveLength(0);
  });

  it('провайдер строки недоступен на машине — provider, ни одной сессии', async () => {
    const refused = await refusedWith(starter({ providers: [{ ...CLAUDE, available: false }] }).start(input()));
    expect(refused.code).toBe('provider');
    expect(refused.message).toBe('provider: provider "claude" for row 1 is not available on this machine; pick another with provider.');
    expect(calls).toHaveLength(0);
  });

});

describe('ветка board (спека диспетчера, «Интерфейс с sg-98»; план доски, 2.1)', () => {
  const KEY = 'board:b-012:bd7-1';
  const BRIEF = 'Card b-012: export the room plan as CSV.\nAcceptance: the button downloads a file.';
  const board = (over: Partial<StartRecipeInput> = {}): StartRecipeInput => input({
    goal: 'Export a room plan as CSV', starter: { kind: 'board', cardId: 'b-012' }, key: KEY, brief: BRIEF, provider: 'claude', ...over,
  });

  it('plan-build: 4 сессии launchBy board, origin board, recipeStart, без createdBy; комната human/null; задачи с brief; цель от human', async () => {
    const result = await starter().start(board());
    const map = stored();
    expect(result).toMatchObject({ workId, recipeId: 'builtin:plan-build', mode: 'verified', existing: false });
    expect(result.sessionIds).toHaveLength(4);
    expect(calls).toHaveLength(4);
    calls.forEach((call) => {
      expect(call.launchBy).toBe('board');
      expect(call).not.toHaveProperty('requestedBy');
      expect(call.task).toContain(BRIEF);
    });
    const created = result.sessionIds.map((id) => map.sessions.find((session) => session.id === id)!);
    created.forEach((session, row) => {
      expect(session).toMatchObject({ origin: 'board', recipeStart: { key: KEY, row } });
      expect(session.createdBy).toBeUndefined();
    });
    expect(created[0]!.task).toContain('started from the recipe "Plan & build" by the board from card b-012.');

    const room = map.rooms.find((candidate) => candidate.id === result.roomId)!;
    expect(room).toMatchObject({ creator: 'human', ownerId: null, lead: result.leadSessionId, members: result.sessionIds, start: { by: 'board', key: KEY } });
    const feed = map.messages.filter((message) => message.roomId === room.id);
    expect(feed[0]).toMatchObject({ from: SYSTEM, text: 'Started from board card b-012 with recipe Plan & build' });
    expect(feed.filter((message) => message.from === 'human')).toEqual([
      expect.objectContaining({ to: [result.leadSessionId], kind: 'note', text: 'Export a room plan as CSV' }),
    ]);

    // Повтор той же попытки — та же комната, ничего нового.
    const again = await starter().start(board());
    expect(again).toMatchObject({ roomId: result.roomId, existing: true });
    expect(calls).toHaveLength(4);
  });

  it('workNewSessions вмещает 3, команда — 4: new-sessions до первой сессии', async () => {
    await saveConfig({ workNewSessions: 3 });
    const refused = await refusedWith(starter().start(board()));
    expect(refused.code).toBe('new-sessions');
    expect(refused.data['scope']).toBe('work');
    expect(calls).toHaveLength(0);
    expect(others(stored())).toHaveLength(0);
  });

  it('работа в архиве — workspace-archived до первой сессии', async () => {
    await setWorkStatus(project, workId, 'archived');
    const refused = await refusedWith(starter().start(board()));
    expect(refused.code).toBe('workspace-archived');
    expect(refused.message).toBe('workspace-archived: the workspace is archived.');
    expect(calls).toHaveLength(0);
  });

  it('бюджет писем работы исчерпан — доска всё равно создаёт комнату и шлёт цель ведущему', async () => {
    const peer = await createPendingSession(project, workId, { provider: 'claude', label: 'Peer', task: 'Help', parent: null, contextFrom: [] });
    await updateMap(project, workId, (_map, letters) => {
      letters.add({ from: peer, to: [caller], roomId: null, kind: 'note', text: 'hello' });
    });
    await saveConfig({ workMessages: 1 });
    const result = await starter().start(board());
    const map = stored();
    expect(map.rooms.find((room) => room.id === result.roomId)).toBeDefined();
    expect(map.messages.filter((message) => message.from === 'human' && message.roomId === result.roomId)).toHaveLength(1);
  });

  it('доска запускает free рецепт; сессия с тем же рецептом — mode (правило sg-98 не тронуто)', async () => {
    const result = await starter().start(board({ recipeId: 'builtin:review' }));
    expect(result).toMatchObject({ mode: 'free', existing: false });
    const refused = await refusedWith(starter().start(input({ recipeId: 'builtin:review' })));
    expect(refused.code).toBe('mode');
  });

  it('ключ не по форме или чужой карточки, нет провайдера — bad_request, ни одной сессии', async () => {
    const noKey = board();
    delete noKey.key;
    const noProvider = board();
    delete noProvider.provider;
    for (const wrong of [noKey, board({ key: 'board:b-099:bd7-1' }), board({ key: 'b-012' }), noProvider, board({ brief: 'x'.repeat(4097) })]) {
      const refused = await refusedWith(starter().start(wrong));
      expect(refused.code).toBe('bad_request');
    }
    expect(calls).toHaveLength(0);
  });
});
