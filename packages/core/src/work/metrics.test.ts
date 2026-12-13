import { mkdtemp, mkdir, rm, utimes, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { SESSION_1 as SESSION_1_NUMBERS, writeClaudeSessions } from '../../test/claude-sessions.js';
import { PROVIDERS } from '../providers.js';
import { indexSessionFile } from '../session-index.js';
import { addSession, transitionSession } from './map.js';
import { finishSession, linkProviderSession, readSessionMetrics, silenceMs, sleepSessions } from './metrics.js';
import { createWork, readMap, updateMap, workVersion } from './store.js';

/** Три выдуманные сессии Claude во временном каталоге (`test/claude-sessions.ts`). */
let FIXTURES = '';

beforeAll(async () => {
  FIXTURES = await mkdtemp(path.join(tmpdir(), 'parley-claude-sessions-'));
  await writeClaudeSessions(FIXTURES);
});

afterAll(async () => {
  await rm(FIXTURES, { recursive: true, force: true });
});

/**
 * Числа `session-1`: восемь ответов модели, каждый из двух записей с общим id (учитывается один раз), семь вызовов
 * инструментов, 24 записи с шагом 15 с — вывод из примера в `test/claude-sessions.ts`.
 */
const SESSION_1 = SESSION_1_NUMBERS;

let home = '';
let project = '';
let codexRoot = '';
let claudeRoot = '';

beforeEach(async () => {
  home = await mkdtemp(path.join(tmpdir(), 'parley-home-'));
  project = await mkdtemp(path.join(tmpdir(), 'parley-project-'));
  codexRoot = await mkdtemp(path.join(tmpdir(), 'parley-codex-'));
  claudeRoot = await mkdtemp(path.join(tmpdir(), 'parley-claude-'));
  process.env.PARLEY_HOME = home;
});

afterEach(async () => {
  delete process.env.PARLEY_HOME;
  await Promise.all(
    [home, project, codexRoot, claudeRoot].map((dir) => rm(dir, { recursive: true, force: true })),
  );
});

const line = (record: unknown) => `${JSON.stringify(record)}\n`;

/** Кладёт rollout-лог в <root>/<Y>/<M>/<D>/, как это делает Codex. */
async function writeRollout(
  day: string,
  id: string,
  { cwd, at, tools = [] }: { cwd: string; at: string; tools?: string[] },
): Promise<void> {
  const dir = path.join(codexRoot, ...day.split('-'));
  await mkdir(dir, { recursive: true });
  const lines = [
    line({
      timestamp: at,
      type: 'session_meta',
      payload: { id, timestamp: at, cwd, cli_version: '0.80.0' },
    }),
    line({
      timestamp: at,
      type: 'turn_context',
      payload: { type: 'turn_context', cwd, model: 'gpt-5.1-codex' },
    }),
    ...tools.map((name) =>
      line({
        timestamp: at,
        type: 'response_item',
        payload: { type: 'function_call', name, call_id: 'call_1', arguments: '{}' },
      }),
    ),
    line({
      timestamp: '2026-03-12T10:20:00.000Z',
      type: 'event_msg',
      payload: {
        type: 'token_count',
        info: {
          total_token_usage: {
            input_tokens: 1200,
            cached_input_tokens: 1000,
            output_tokens: 340,
          },
        },
      },
    }),
  ].join('');
  await writeFile(path.join(dir, `rollout-${day}T10-00-00-${id}.jsonl`), lines);
}

/** Лог Claude в раскладке ~/.claude/projects/<slug>/<uuid>.jsonl. */
async function writeClaudeLog(slug: string, id: string, lines: string): Promise<void> {
  await mkdir(path.join(claudeRoot, slug), { recursive: true });
  await writeFile(path.join(claudeRoot, slug, `${id}.jsonl`), lines);
}

describe('readSessionMetrics', () => {
  it('считает метрики сессии Claude по id её лога', async () => {
    const found = await readSessionMetrics('claude', 'session-1', { claudeRoot: FIXTURES });

    expect(found).not.toBeNull();
    expect(found?.metrics.durationMs).toBe(SESSION_1.durationMs);
    expect(found?.metrics.tokens).toEqual(SESSION_1.tokens);
    expect(found?.metrics.toolCalls).toEqual(SESSION_1.toolCalls);
    // Время последней записи нужно панели ДЕТАЛИ: «молчит 14м» (дизайн TUI, раздел 3).
    expect(found?.lastRecordAt).toBe(SESSION_1.lastRecordAt);
  });

  it('считает метрики сессии Codex через её адаптер', async () => {
    await writeRollout('2026-03-12', '00000000-0000-7000-8000-000000000001', {
      cwd: '/home/dev/проект',
      at: '2026-03-12T10:00:00.000Z',
      tools: ['shell', 'shell', 'apply_patch'],
    });

    const found = await readSessionMetrics('codex', '00000000-0000-7000-8000-000000000001', {
      codexRoot,
    });

    expect(found?.metrics.toolCalls).toEqual({ shell: 2, apply_patch: 1 });
    // У Codex input включает кэш — адаптер его вычитает, cacheWrite там нет.
    expect(found?.metrics.tokens).toEqual({
      input: 200,
      output: 340,
      cacheRead: 1000,
      cacheWrite: 0,
    });
    expect(found?.metrics.durationMs).toBe(20 * 60 * 1000);
    expect(found?.lastRecordAt).toBe('2026-03-12T10:20:00.000Z');
  });

  it('лога с таким id нет — null, а не нулевые метрики', async () => {
    expect(await readSessionMetrics('claude', 'нет-такой', { claudeRoot: FIXTURES })).toBeNull();
  });

  it('GLM reads the Claude-family transcript adapter', async () => {
    expect(await readSessionMetrics('glm', 'session-1', { claudeRoot: FIXTURES })).toEqual(
      await readSessionMetrics('claude', 'session-1', { claudeRoot: FIXTURES }),
    );
    expect(await readSessionMetrics('glm', 'session-1', { claudeRoot: FIXTURES })).not.toBeNull();
  });

  it('в логе нет ни одной записи с usage — токены null, а не нули', async () => {
    await writeClaudeLog(
      '-Users-dev-пусто',
      'пустая',
      line({
        type: 'user',
        timestamp: '2026-09-02T10:00:00.000Z',
        message: { role: 'user', content: 'привет' },
      }) +
        line({
          type: 'user',
          timestamp: '2026-09-02T10:00:30.000Z',
          message: { role: 'user', content: 'ещё раз' },
        }),
    );

    const found = await readSessionMetrics('claude', 'пустая', { claudeRoot });

    expect(found?.metrics.tokens).toBeNull();
    expect(found?.metrics.durationMs).toBe(30_000);
    expect(found?.metrics.toolCalls).toEqual({});
  });
});

describe('метрики своего провайдера (спека своих провайдеров 5.6)', () => {
  it('custom-*: лог читается из projects его папки, а не из ~/.claude', async () => {
    const dir = path.join(home, 'providers', 'custom-kimi', 'projects', '-p');
    await mkdir(dir, { recursive: true });
    await writeFile(
      path.join(dir, 'abc.jsonl'),
      line({ type: 'user', sessionId: 'abc', timestamp: '2026-03-12T10:00:00.000Z', message: { role: 'user', content: 'hi' } }),
    );
    const found = await readSessionMetrics('custom-kimi', 'abc');
    expect(found).not.toBeNull();
    expect(await readSessionMetrics('custom-other', 'abc')).toBeNull();
  });
});

describe('linkProviderSession', () => {
  const START = '2026-03-12T09:59:59.000Z';

  it('находит сессию Codex по cwd и времени запуска', async () => {
    await writeRollout('2026-03-12', 'чужой-каталог', {
      cwd: '/home/dev/другой',
      at: '2026-03-12T10:00:01.000Z',
    });
    await writeRollout('2026-03-12', 'наша-сессия', {
      cwd: '/home/dev/проект',
      at: '2026-03-12T10:00:02.000Z',
    });

    const id = await linkProviderSession(
      PROVIDERS.codex,
      { cwd: '/home/dev/проект', startedAt: START },
      { codexRoot },
    );

    expect(id).toBe('наша-сессия');
  });

  it('сессия того же каталога, начавшаяся до запуска, — не наша', async () => {
    await writeRollout('2026-03-12', 'старая', {
      cwd: '/home/dev/проект',
      at: '2026-03-12T09:00:00.000Z',
    });

    const id = await linkProviderSession(
      PROVIDERS.codex,
      { cwd: '/home/dev/проект', startedAt: START },
      { codexRoot },
    );

    expect(id).toBeNull();
  });

  it('из нескольких подходящих берёт ближайшую к запуску', async () => {
    await writeRollout('2026-03-12', 'вторая', {
      cwd: '/home/dev/проект',
      at: '2026-03-12T10:05:00.000Z',
    });
    await writeRollout('2026-03-12', 'первая', {
      cwd: '/home/dev/проект',
      at: '2026-03-12T10:00:03.000Z',
    });

    const id = await linkProviderSession(
      PROVIDERS.codex,
      { cwd: '/home/dev/проект', startedAt: START },
      { codexRoot },
    );

    expect(id).toBe('первая');
  });

  it('провайдер задаёт id снаружи (claude) — привязка не нужна, null', async () => {
    const id = await linkProviderSession(
      PROVIDERS.claude,
      { cwd: '/home/dev/project', startedAt: '2026-08-26T12:00:00.000Z' },
      { claudeRoot: FIXTURES },
    );

    expect(id).toBeNull();
  });

  it('файл, не тронутый после запуска, кандидатом не считается', async () => {
    await writeRollout('2026-03-12', 'подделка', {
      cwd: '/home/dev/проект',
      at: '2026-03-12T10:00:02.000Z',
    });
    // Логи провайдера читаются десятками мегабайт: разбирать те, что не менялись
    // после запуска процесса, незачем — сессия дописывает свой файл всегда.
    const file = path.join(
      codexRoot,
      '2026',
      '03',
      '12',
      'rollout-2026-03-12T10-00-00-подделка.jsonl',
    );
    await utimes(file, new Date('2026-03-11T00:00:00.000Z'), new Date('2026-03-11T00:00:00.000Z'));

    const id = await linkProviderSession(
      PROVIDERS.codex,
      { cwd: '/home/dev/проект', startedAt: START },
      { codexRoot },
    );

    expect(id).toBeNull();
  });

  it('GLM with externally assigned session id needs no cwd/time linking', async () => {
    const id = await linkProviderSession(
      PROVIDERS.glm,
      { cwd: '/home/dev/проект', startedAt: START },
      { codexRoot },
    );

    expect(id).toBeNull();
  });
});

describe('молчание лога', () => {
  const NOW = Date.parse('2026-09-02T12:00:00.000Z');

  it('время простоя считается от последней записи лога', () => {
    expect(silenceMs('2026-09-02T11:46:00.000Z', NOW)).toBe(14 * 60 * 1000);
  });

  it('записей нет — простой не от чего считать', () => {
    expect(silenceMs(null, NOW)).toBeNull();
  });

  it('битая дата — тоже нечего считать', () => {
    expect(silenceMs('позавчера', NOW)).toBeNull();
  });
});

/** Заводит работу с одной запущенной сессией, привязанной к логу. */
async function workWithActiveSession(providerSessionId: string | null): Promise<string> {
  const map = await createWork(project, { title: 'Авторизация' });
  await updateMap(project, map.work.id, (current) => {
    const session = addSession(current, {
      provider: 'claude',
      label: 'план',
      task: 'Составить план',
    });
    transitionSession(current, session.id, 'active', { at: '2030-01-01T00:00:00.000Z' });
    session.providerSessionId = providerSessionId;
  });
  return map.work.id;
}

describe('finishSession', () => {
  it('фиксирует метрики в карте при уходе в sleeping', async () => {
    const workId = await workWithActiveSession('session-1');

    await finishSession(project, workId, 's-01', 'sleeping', {
      claudeRoot: FIXTURES,
      at: '2030-01-01T00:10:00.000Z',
      exitCode: 0,
    });

    const [session] = (await readMap(project, workId)).sessions;
    expect(session?.lifecycle).toBe('sleeping');
    expect(session?.endedAt).toBe('2030-01-01T00:10:00.000Z');
    expect(session?.metrics).toEqual({
      durationMs: SESSION_1.durationMs,
      tokens: SESSION_1.tokens,
      toolCalls: SESSION_1.toolCalls,
      // Снимок помнит разговор и запуск процесса, при которых снят (P36); процесс здесь не Parley — эпохи нет.
      usage: expect.objectContaining({
        binding: 'session-1',
        epoch: null,
        // Сон — закрытый период.
        closed: true,
        source: 'frozen-snapshot',
        stale: false,
        // Подагенты сессии лежат рядом с её журналом: их токены входят в снимок (P36c), а `tokens` — только собственный лог.
        coverage: 'conversation-and-descendants',
        completeness: 'complete',
      }),
    });
    expect(session?.metrics?.usage?.input).toBeGreaterThan(SESSION_1.tokens.input);
    expect(session?.metrics?.usage?.output).toBeGreaterThan(SESSION_1.tokens.output);
    expect(session?.history.at(-1)).toEqual({
      event: 'sleeping',
      at: '2030-01-01T00:10:00.000Z',
      exitCode: 0,
    });
  });

  it('фиксирует метрики и при отчёте агента (done)', async () => {
    const workId = await workWithActiveSession('session-1');

    await finishSession(project, workId, 's-01', 'done', { claudeRoot: FIXTURES });

    const [session] = (await readMap(project, workId)).sessions;
    expect(session?.result).toBe('done');
    // Итог процесс не меняет (спецификация 7.1).
    expect(session?.lifecycle).toBe('active');
    expect(session?.metrics?.tokens).toEqual(SESSION_1.tokens);
  });

  it('снимок при отчёте несёт эпоху запуска процесса: по возобновлении его не примут за цифры нового запуска', async () => {
    const workId = await workWithActiveSession('session-1');
    await updateMap(project, workId, (current) => {
      current.sessions[0]!.startedAtProcess = '2030-01-01T00:00:01.000Z';
    });

    await finishSession(project, workId, 's-01', 'done', { claudeRoot: FIXTURES });

    const [session] = (await readMap(project, workId)).sessions;
    // Отчёт снимает цифры посреди работы: сессия идёт и пишет дальше, период не закрыт.
    expect(session?.metrics?.usage).toMatchObject({ binding: 'session-1', epoch: '2030-01-01T00:00:01.000Z', closed: false });
  });

  it('Codex: ненаблюдаемая запись в кэш в снимке — null, а не измеренный ноль', async () => {
    await writeRollout('2026-03-12', '00000000-0000-7000-8000-000000000001', {
      cwd: '/home/dev/проект',
      at: '2026-03-12T10:00:00.000Z',
      tools: [],
    });
    const map = await createWork(project, { title: 'Codex' });
    await updateMap(project, map.work.id, (current) => {
      const session = addSession(current, { provider: 'codex', label: 'план', task: 'Составить план' });
      transitionSession(current, session.id, 'active', { at: '2026-03-12T10:00:00.000Z' });
      session.providerSessionId = '00000000-0000-7000-8000-000000000001';
    });

    await finishSession(project, map.work.id, 's-01', 'done', { codexRoot });

    const [session] = (await readMap(project, map.work.id)).sessions;
    expect(session?.metrics?.usage).toMatchObject({
      input: 200,
      output: 340,
      cacheRead: 1000,
      cacheWrite: null,
      totalInput: 1200,
    });
  });

  it('сессия не привязана к логу — статус меняется, метрики остаются null', async () => {
    const workId = await workWithActiveSession(null);

    await finishSession(project, workId, 's-01', 'sleeping', { claudeRoot: FIXTURES });

    const [session] = (await readMap(project, workId)).sessions;
    expect(session?.lifecycle).toBe('sleeping');
    expect(session?.metrics).toBeNull();
  });

  it('лог провайдера уже почистили — статус меняется, метрики остаются null', async () => {
    const workId = await workWithActiveSession('никакого-лога-нет');

    await finishSession(project, workId, 's-01', 'sleeping', { claudeRoot: FIXTURES });

    const [session] = (await readMap(project, workId)).sessions;
    expect(session?.lifecycle).toBe('sleeping');
    expect(session?.metrics).toBeNull();
  });

  it('finishSession с logFileOf берёт известный путь', async () => {
    const workId = await workWithActiveSession('session-1');
    // Корень истории пуст: без известного пути лог не найти.
    await finishSession(project, workId, 's-01', 'sleeping', {
      claudeRoot,
      logFileOf: () => path.join(FIXTURES, '-work-project-1', 'session-1.jsonl'),
    });

    const [session] = (await readMap(project, workId)).sessions;
    expect(session?.metrics?.durationMs).toBe(SESSION_1.durationMs);
    expect(session?.metrics?.tokens).toEqual(SESSION_1.tokens);
  });

  it('logIndexOf отвечает сам — файл по пути не открывается; прочесть не удалось — сон без метрик', async () => {
    const file = path.join(FIXTURES, '-work-project-1', 'session-1.jsonl');
    const logFileOf = () => file;
    const held = await workWithActiveSession('session-1');
    const own = { ...(await indexSessionFile(file, FIXTURES)), durationMs: 42 };
    await finishSession(project, held, 's-01', 'sleeping', { claudeRoot, logFileOf, logIndexOf: async () => own });
    expect((await readMap(project, held)).sessions[0]?.metrics?.durationMs).toBe(42);

    const refused = await workWithActiveSession('session-1');
    await finishSession(project, refused, 's-01', 'sleeping', { claudeRoot, logFileOf, logIndexOf: async () => null });
    expect((await readMap(project, refused)).sessions[0]).toMatchObject({ lifecycle: 'sleeping', metrics: null });

    const usual = await workWithActiveSession('session-1');
    await finishSession(project, usual, 's-01', 'sleeping', { claudeRoot, logFileOf, logIndexOf: () => undefined });
    expect((await readMap(project, usual)).sessions[0]?.metrics?.durationMs).toBe(SESSION_1.durationMs);
  });

  it('logFileOf не знает лога, и лога нет вовсе — прежний итог остаётся, не нули', async () => {
    const workId = await workWithActiveSession('session-1');
    const previous = { durationMs: 5, tokens: { input: 1, output: 2, cacheRead: 3, cacheWrite: 4 }, toolCalls: { Bash: 1 } };
    await updateMap(project, workId, (current) => {
      const target = current.sessions[0];
      if (target !== undefined) target.metrics = previous;
    });

    await finishSession(project, workId, 's-01', 'sleeping', { claudeRoot, logFileOf: () => null });

    const [session] = (await readMap(project, workId)).sessions;
    expect(session?.lifecycle).toBe('sleeping');
    expect(session?.metrics).toEqual(previous);
  });

  it('sleepSessions с logFileOf берёт известный путь', async () => {
    const workId = await workWithActiveSession('session-1');

    const slept = await sleepSessions(project, workId, ['s-01'], {
      claudeRoot,
      logFileOf: () => path.join(FIXTURES, '-work-project-1', 'session-1.jsonl'),
    });

    expect(slept).toEqual(['s-01']);
    const [session] = (await readMap(project, workId)).sessions;
    expect(session?.metrics?.durationMs).toBe(SESSION_1.durationMs);
  });

  it('недопустимый переход — карта в базе не меняется', async () => {
    const map = await createWork(project, { title: 'Авторизация' });
    await updateMap(project, map.work.id, (current) => {
      addSession(current, { provider: 'claude', label: 'план', task: 'Составить план' });
    });
    const before = workVersion(project, map.work.id);

    // pending → sleeping в таблице переходов нет: процесс ещё не запускали.
    await expect(finishSession(project, map.work.id, 's-01', 'sleeping')).rejects.toThrow(
      /invalid transition/,
    );
    expect(workVersion(project, map.work.id)).toBe(before);
  });

  it('уход в sleeping уже спящей сессии — пустая запись, без ошибки', async () => {
    const workId = await workWithActiveSession('session-1');
    // Так сессию усыпила бы сверка живости, пока выход процесса читал логи.
    await updateMap(project, workId, (current) => {
      current.sessions[0]!.autoSleepPending = { reason: 'idle', at: '2026-08-26T13:00:00.000Z', waitTarget: null };
      transitionSession(current, 's-01', 'sleeping', { at: '2026-08-26T13:00:01.000Z' });
    });
    const before = workVersion(project, workId);

    await finishSession(project, workId, 's-01', 'sleeping', { exitCode: 0 });

    expect(workVersion(project, workId)).toBe(before);
    const [session] = (await readMap(project, workId)).sessions;
    expect(session?.history.filter((step) => step.event === 'sleeping')).toHaveLength(1);
    expect(session?.autoSleep).toBeDefined();
  });

  it('сессии с таким id нет — ошибка', async () => {
    const workId = await workWithActiveSession('session-1');

    await expect(finishSession(project, workId, 's-99', 'done')).rejects.toThrow(/s-99/);
  });
});
