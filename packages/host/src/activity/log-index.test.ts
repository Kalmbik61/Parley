import { mkdir, mkdtemp, readFile, realpath, rename, rm, symlink, writeFile, appendFile, stat, utimes } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { WorkSession } from '@parley/core';
import { claudeRootFor, DEFAULT_TIMELINE_READER, createSessionIndexer, type TimelineReader } from '@parley/core';
import { createLogIndex } from './log-index.js';
import type { LogIndex } from './log-index.js';

/** После проверки ленты `own` (`lstat` файла) тест успевает подменить файл или папку, как это сделал бы агент. */
const checked = vi.hoisted(() => ({ after: undefined as ((file: string) => Promise<void>) | undefined }));
vi.mock('node:fs/promises', async (original) => {
  const actual = await original<typeof import('node:fs/promises')>();
  return {
    ...actual,
    lstat: async (file: string) => {
      const info = await actual.lstat(file);
      await checked.after?.(file);
      return info;
    },
  };
});

let claudeRoot = '';
let codexRoot = '';
let indexes: LogIndex[] = [];

beforeEach(async () => {
  claudeRoot = await mkdtemp(path.join(tmpdir(), 'parley-claude-'));
  codexRoot = await mkdtemp(path.join(tmpdir(), 'parley-codex-'));
});

afterEach(async () => {
  checked.after = undefined;
  for (const index of indexes) index.stop();
  indexes = [];
  await Promise.all([claudeRoot, codexRoot].map((dir) => rm(dir, { recursive: true, force: true })));
});

function index(options: Parameters<typeof createLogIndex>[1] = {}): LogIndex {
  const created = createLogIndex({ claudeRoot, codexRoot }, options);
  indexes.push(created);
  return created;
}

function session(over: Partial<WorkSession> = {}): WorkSession {
  return {
    id: 's-01',
    provider: 'claude',
    label: 'план',
    task: '',
    parent: null,
    contextFrom: [],
    lifecycle: 'active',
    result: null,
    resultAt: null,
    closedAt: null,
    history: [],
    startedAt: '2026-09-05T09:00:00.000Z',
    endedAt: null,
    pid: null,
    startedAtProcess: null,
    launchedBy: null,
    providerSessionId: null,
    metrics: null,
    summary: null,
    summarySource: null,
    artifacts: [],
    agent: null,
    ...over,
  };
}

async function writeClaudeSession(id: string, lines: string): Promise<string> {
  const dir = path.join(claudeRoot, '-proj');
  await mkdir(dir, { recursive: true });
  const file = path.join(dir, `${id}.jsonl`);
  await writeFile(file, lines);
  return file;
}

/**
 * `redo` повторяет запись раз в секунду: рекурсивный fs-наблюдатель включается не мгновенно, и запись сразу
 * после `start()` под нагрузкой уходила раньше него и терялась. Повторяется та же запись (тот же заголовок), так
 * что от повторов индекс не меняется — проверяется по-прежнему доставка через `watchSessions`, не опрос.
 */
const waitFor = async (
  check: () => boolean,
  timeoutMs = 5000,
  redo?: () => Promise<unknown>,
): Promise<void> => {
  const started = Date.now();
  let redoneAt = started;
  while (!check()) {
    const now = Date.now();
    if (now - started > timeoutMs) throw new Error('изменение не доехало до индекса');
    if (redo !== undefined && now - redoneAt >= 1000) {
      redoneAt = now;
      await redo();
    }
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
};

describe('createLogIndex', () => {
  it('indexes the selected open rollout via the configured root alias and rejects a foreign file', async () => {
    const id = '019ce3d5-584a-7be2-922e-b8185a8d7c19';
    const name = `rollout-2026-12-02T19-14-11-${id}.jsonl`;
    const alias = path.join(claudeRoot, 'profile-alias');
    await symlink(codexRoot, alias, 'dir');
    const idx = createLogIndex({ claudeRoot, codexRoot: alias });
    indexes.push(idx);
    const content = JSON.stringify({ type: 'session_meta', payload: { id, source: 'cli', thread_source: 'user' } }) + '\n';
    const foreign = path.join(claudeRoot, name);
    const opened = path.join(await realpath(codexRoot), name);
    await writeFile(foreign, content);
    await writeFile(opened, content);
    expect(await idx.reindexOpenCodexRollout(foreign)).toBeNull();
    expect(idx.codexThreadKind(id)).toBe('unknown');
    expect(await idx.reindexOpenCodexRollout(opened)).toBe(path.join(alias, name));
    expect(idx.openCodexRoot([path.join(alias, name)])).toBe(id);
    // Watcher already indexed the alias: a physical descriptor still resolves to it without indexing a duplicate.
    const seen: Array<string | undefined> = [];
    idx.onChange(change => { seen.push(change?.changedCodexThread); });
    expect(await idx.reindexOpenCodexRollout(opened)).toBe(path.join(alias, name));
    expect(seen).toEqual([]);
  });

  it('announces newly indexed Codex roots and recognizes only the sole indexed open root', async () => {
    const idx = index();
    const rootId = '019ce3d5-584a-7be2-922e-b8185a8d7c19';
    const otherId = '019ce3d5-9999-7be2-922e-b8185a8d7c00';
    const guardianId = '019ce3d5-aaaa-7be2-922e-b8185a8d0003';
    const file = (id: string) => path.join(codexRoot, `rollout-2026-12-02T19-14-11-${id}.jsonl`);
    const meta = async (id: string, extra: Record<string, unknown> = {}) => {
      await writeFile(file(id), JSON.stringify({ type: 'session_meta', payload: { id, source: 'cli', thread_source: 'user', ...extra } }) + '\n');
      await idx.reindex(file(id));
    };
    const announced: string[] = [];
    idx.onChange(change => { if (change?.newCodexRoot !== undefined) announced.push(change.newCodexRoot); });
    await meta(guardianId, { thread_source: 'guardian_review' });
    await meta(rootId);
    await meta(otherId);
    await idx.reindex(file(rootId));
    expect(announced).toEqual([rootId, otherId]);
    expect(idx.openCodexRoot([file(rootId), file(guardianId), file('unindexed')])).toBe(rootId);
    expect(idx.openCodexRoot([file(rootId), file(otherId)])).toBeNull();
    expect(idx.openCodexRoot([file(guardianId)])).toBeNull();
  });

  it('announces a new native root from a rollout created while the index is watching', async () => {
    const idx = index();
    const threadId = '019ce3d5-584a-7be2-922e-b8185a8d7c19';
    const dir = path.join(codexRoot, '2026', '12', '02');
    await mkdir(dir, { recursive: true });
    await idx.start();
    const file = path.join(dir, `rollout-2026-12-02T19-14-11-${threadId}.jsonl`);
    const create = () => writeFile(file, JSON.stringify({
      type: 'session_meta', payload: { id: threadId, session_id: threadId, source: 'cli', thread_source: 'user' },
    }) + '\n');
    let announced: string | undefined;
    idx.onChange(change => { announced = change?.newCodexRoot ?? announced; });
    await create();
    await waitFor(() => announced === threadId, 5_000, create);
    expect(idx.openCodexRoot([file])).toBe(threadId);
  });

  it('providerSessionId нет — index/log отдают undefined/null', async () => {
    const idx = index();
    await idx.start();
    expect(idx.index(session())).toBeUndefined();
    expect(idx.log(session())).toBeNull();
  });

  it('находит запись по providerSessionId после старта', async () => {
    await writeClaudeSession(
      's-01',
      `${JSON.stringify({
        type: 'user',
        sessionId: 's-01',
        timestamp: '2026-09-05T09:00:00.000Z',
        message: { role: 'user', content: 'привет' },
      })}\n${JSON.stringify({ type: 'custom-title', customTitle: 'заголовок', sessionId: 's-01' })}\n`,
    );

    const idx = index();
    await idx.start();

    const found = idx.index(session({ providerSessionId: 's-01' }));
    expect(found?.title).toBe('заголовок');
    expect(idx.log(session({ providerSessionId: 's-01' }))).toEqual({
      // Не `endedAt`: служебные записи после конца хода работой не считаются.
      lastRecordAt: found?.lastWorkRecordAt ?? null,
      lastUserRecordAt: found?.lastUserRecordAt ?? null,
      lastInterruptAt: null,
    });
  });

  it('log отдаёт lastApiError из индекса; у сессии без ошибки API поля нет', async () => {
    const text = "You've hit your session limit · resets 2:50pm (Europe/Moscow)";
    const record = (value: Record<string, unknown>): string => `${JSON.stringify(value)}\n`;
    await writeClaudeSession(
      'limited',
      record({
        type: 'user',
        sessionId: 'limited',
        timestamp: '2026-10-12T10:00:00.000Z',
        message: { role: 'user', content: 'продолжай' },
      }) +
        record({
          type: 'assistant',
          sessionId: 'limited',
          timestamp: '2026-10-12T10:01:00.000Z',
          isApiErrorMessage: true,
          error: 'rate_limit',
          apiErrorStatus: 429,
          message: { role: 'assistant', model: '<synthetic>', content: [{ type: 'text', text }] },
        }),
    );
    await writeClaudeSession(
      'plain',
      record({
        type: 'user',
        sessionId: 'plain',
        timestamp: '2026-10-12T10:00:00.000Z',
        message: { role: 'user', content: 'привет' },
      }),
    );

    const idx = index();
    await idx.start();

    expect(idx.log(session({ providerSessionId: 'limited' }))).toEqual({
      lastRecordAt: '2026-10-12T10:01:00.000Z',
      lastUserRecordAt: '2026-10-12T10:00:00.000Z',
      lastInterruptAt: null,
      lastApiError: { at: '2026-10-12T10:01:00.000Z', error: 'rate_limit', text },
    });
    expect(idx.log(session({ providerSessionId: 'plain' }))).not.toHaveProperty('lastApiError');
  });

  it('один и тот же нативный id у Claude и Codex друг друга не вытесняет: лог выбирает провайдер сессии', async () => {
    const id = '11111111-1111-1111-1111-111111111111';
    await writeClaudeSession(
      id,
      `${JSON.stringify({ type: 'assistant', sessionId: id, timestamp: '2026-10-04T12:00:00.000Z', message: { role: 'assistant' } })}\n`,
    );
    const dir = path.join(codexRoot, '2026', '10', '04');
    await mkdir(dir, { recursive: true });
    await writeFile(
      path.join(dir, `rollout-2026-10-04T12-00-01-${id}.jsonl`),
      `${JSON.stringify({ type: 'session_meta', timestamp: '2026-10-04T12:00:01.000Z', payload: { id, cwd: '/codex', source: 'cli' } })}\n`,
    );

    const idx = index();
    await idx.start();

    expect(idx.index(session({ provider: 'claude', providerSessionId: id }))?.provider).toBe('claude');
    expect(idx.index(session({ provider: 'codex', providerSessionId: id }))?.provider).toBe('codex');
    // GLM запускает Claude Code: его логи — логи Claude.
    expect(idx.index(session({ provider: 'glm', providerSessionId: id }))?.provider).toBe('claude');
  });

  it('без явных корней читает каталоги из PARLEY_CLAUDE_PROJECTS_DIR/PARLEY_CODEX_SESSIONS_DIR (lane-r3, п. 1)', async () => {
    // Так E2E окна уводят настоящий хост от истории человека: корни хосту не передать иначе.
    await writeClaudeSession(
      's-01',
      `${JSON.stringify({ type: 'custom-title', customTitle: 'из переменной', sessionId: 's-01' })}\n`,
    );
    process.env.PARLEY_CLAUDE_PROJECTS_DIR = claudeRoot;
    process.env.PARLEY_CODEX_SESSIONS_DIR = codexRoot;
    try {
      const created = createLogIndex();
      indexes.push(created);
      await created.start();
      expect(created.index(session({ providerSessionId: 's-01' }))?.title).toBe('из переменной');
    } finally {
      delete process.env.PARLEY_CLAUDE_PROJECTS_DIR;
      delete process.env.PARLEY_CODEX_SESSIONS_DIR;
    }
  });

  it('дописанный файл доезжает через watchSessions без опроса', async () => {
    await writeClaudeSession(
      's-01',
      `${JSON.stringify({ type: 'custom-title', customTitle: 'старое', sessionId: 's-01' })}\n`,
    );
    const idx = index();
    await idx.start();
    // Под общей сборкой пакетов файлы тестов идут параллельно — запас сверх
    // умолчания на случай задержки диска (works-service.test.ts знает эту же
    // болезнь у своего debounce-теста).
    await waitFor(() => idx.index(session({ providerSessionId: 's-01' }))?.title === 'старое', 15_000);

    const append = (): Promise<void> =>
      appendFile(
        path.join(claudeRoot, '-proj', 's-01.jsonl'),
        `${JSON.stringify({ type: 'custom-title', customTitle: 'новое', sessionId: 's-01' })}\n`,
      );
    await append();
    await waitFor(() => idx.index(session({ providerSessionId: 's-01' }))?.title === 'новое', 15_000, append);
  }, 40_000);

  it('onChange зовётся при изменении индекса', async () => {
    const idx = index();
    let calls = 0;
    idx.onChange(() => {
      calls += 1;
    });
    await idx.start();

    const write = (): Promise<string> =>
      writeClaudeSession(
        's-02',
        `${JSON.stringify({ type: 'custom-title', customTitle: 'новая', sessionId: 's-02' })}\n`,
      );
    await write();
    await waitFor(() => calls > 0, 15_000, write);
  }, 40_000);

  it('onChange отдаёт, какие сессии задела запись: своя и непривязанные — да, чужая — нет', async () => {
    const mine = await writeClaudeSession(
      's-mine',
      `${JSON.stringify({ type: 'custom-title', customTitle: 'моя', sessionId: 's-mine' })}\n`,
    );
    await writeClaudeSession(
      's-other',
      `${JSON.stringify({ type: 'custom-title', customTitle: 'чужая', sessionId: 's-other' })}\n`,
    );
    const idx = index();
    await idx.start();
    const seen: Array<Record<string, boolean>> = [];
    idx.onChange((change) => {
      if (change === undefined) return;
      seen.push({
        mine: change.affects(session({ providerSessionId: 's-mine' })),
        other: change.affects(session({ providerSessionId: 's-other' })),
        unlinked: change.affects(session({ providerSessionId: null })),
        unlinkedClosed: change.affects(session({ providerSessionId: null, lifecycle: 'sleeping' })),
      });
    });
    const append = (): Promise<void> =>
      appendFile(mine, `${JSON.stringify({ type: 'custom-title', customTitle: 'моя 2', sessionId: 's-mine' })}\n`);
    await append();
    // Запись самих файлов до `start()` тоже может прийти событием (чужим) — ищем то, что задело нашу сессию.
    await waitFor(() => seen.some((entry) => entry.mine), 15_000, append);
    expect(seen.find((entry) => entry.mine)).toEqual({ mine: true, other: false, unlinked: true, unlinkedClosed: false });
    for (const entry of seen) expect(entry.unlinked).toBe(true);
  }, 40_000);

  describe('usage: потомки (P36c)', () => {
    const THREAD = '22222222-2222-2222-2222-222222222222';
    const AT = '2026-10-04T12:00:00.000Z';

    /** Rollout Codex: тред `id`, необязательные признаки родства и накопленный итог (вход без кэша — `input`). */
    async function writeThread(
      id: string,
      input: number,
      payload: Record<string, unknown> = {},
      file = `rollout-2026-10-04T12-00-00-${id}.jsonl`,
    ): Promise<void> {
      const dir = path.join(codexRoot, '2026', '10', '04');
      await mkdir(dir, { recursive: true });
      await writeFile(
        path.join(dir, file),
        [
          { type: 'session_meta', timestamp: AT, payload: { id, cwd: '/codex', source: 'cli', ...payload } },
          {
            type: 'event_msg',
            timestamp: AT,
            payload: { type: 'token_count', info: { total_token_usage: { input_tokens: input, cached_input_tokens: 0, output_tokens: 1 } } },
          },
        ]
          .map((record) => JSON.stringify(record))
          .join('\n'),
      );
    }

    const codex = (id: string) => session({ provider: 'codex', providerSessionId: id });

    it('Codex: потомки по цепочке parent_thread_id (дети и внуки) входят в итог родителя, у потомка — только его цепочка', async () => {
      await writeThread(THREAD, 100);
      await writeThread('child-1', 10, { parent_thread_id: THREAD });
      await writeThread('grandchild-1', 1, { parent_thread_id: 'child-1' });
      const idx = index();
      await idx.start();

      expect(idx.usage(codex(THREAD))).toMatchObject({ input: 111, coverage: 'conversation-and-descendants' });
      expect(idx.usage(codex('child-1'))).toMatchObject({ input: 11, coverage: 'conversation-and-descendants' });
      expect(idx.usage(codex('grandchild-1'))).toMatchObject({ input: 1, coverage: 'conversation' });
    });

    it('childLogs: файлы прямых субагентов треда, у сессии без журнала — пусто', async () => {
      await writeThread(THREAD, 100);
      await writeThread('th-a', 1, { parent_thread_id: THREAD });
      await writeThread('th-b', 1, { parent_thread_id: THREAD });
      await writeThread('th-other', 1, { parent_thread_id: 'чужой-родитель' });
      const idx = index();
      await idx.start();

      expect(idx.childLogs(codex(THREAD)).map((child) => child.threadId).sort()).toEqual(['th-a', 'th-b']);
      expect(idx.childLogs(codex(THREAD)).every((child) => child.file.endsWith('.jsonl'))).toBe(true);
      expect(idx.childLogs(codex('нет-такого'))).toEqual([]);
    });

    it('Codex: цикл в родстве не зацикливает обход, а потомок с двумя файлами одного треда считается один раз', async () => {
      await writeThread('loop-a', 100, { parent_thread_id: 'loop-b' });
      await writeThread('loop-b', 10, { parent_thread_id: 'loop-a' });
      await writeThread(THREAD, 100);
      await writeThread('child-2', 10, { parent_thread_id: THREAD });
      // Откатанный тред: второй rollout того же треда (`_<rollout>` в имени) с тем же session_meta.
      await writeThread('child-2', 10, { parent_thread_id: THREAD }, `rollout-2026-10-04T12-00-00-child-2_other.jsonl`);
      const idx = index();
      await idx.start();

      expect(idx.usage(codex('loop-a'))).toMatchObject({ input: 110, coverage: 'conversation-and-descendants' });
      expect(idx.usage(codex(THREAD))).toMatchObject({ input: 110 });
    });

    it('Codex: форк и потомок без наблюдений — итог неполный, их цифры не прибавлены', async () => {
      await writeThread(THREAD, 100);
      await writeThread('fork-1', 5000, { parent_thread_id: THREAD, forked_from_id: THREAD });
      await writeFile(
        path.join(codexRoot, '2026', '10', '04', 'rollout-2026-10-04T12-00-00-silent-1.jsonl'),
        `${JSON.stringify({ type: 'session_meta', timestamp: AT, payload: { id: 'silent-1', cwd: '/codex', source: 'cli', parent_thread_id: THREAD } })}\n`,
      );
      const idx = index();
      await idx.start();

      expect(idx.usage(codex(THREAD))).toMatchObject({ input: 100, completeness: 'partial', coverage: 'conversation' });
    });

    it('Claude: итог записи уже включает подагентов; лога нет — undefined', async () => {
      const id = 's-claude';
      const answer = (msg: string, input: number) =>
        `${JSON.stringify({ type: 'assistant', sessionId: id, timestamp: AT, message: { role: 'assistant', id: msg, usage: { input_tokens: input, output_tokens: 1 } } })}\n`;
      await writeClaudeSession(id, answer('msg_p', 100));
      await mkdir(path.join(claudeRoot, '-proj', id, 'subagents'), { recursive: true });
      await writeFile(path.join(claudeRoot, '-proj', id, 'subagents', 'agent-a1.jsonl'), answer('msg_a', 30));
      const idx = index();
      await idx.start();

      expect(idx.usage(session({ providerSessionId: id }))).toMatchObject({ input: 130, coverage: 'conversation-and-descendants' });
      expect(idx.usage(session({ providerSessionId: 'нет-такого' }))).toBeUndefined();
      expect(idx.usage(session())).toBeUndefined();
    });
  });

  describe('usageIn: срез по окнам (спека расхода токенов, 5.3)', () => {
    const windows = [{ from: '2026-10-14T10:00:00.000Z', to: null }];
    const answer = (id: string, msg: string, at: string, input: number): string =>
      `${JSON.stringify({ type: 'assistant', sessionId: id, timestamp: at, message: { role: 'assistant', id: msg, usage: { input_tokens: input, output_tokens: 1 } } })}\n`;

    async function writeRollout(id: string, points: Array<[string, number]>, meta: Record<string, unknown> = {}): Promise<void> {
      const dir = path.join(codexRoot, '2026', '10', '14');
      await mkdir(dir, { recursive: true });
      const lines = [
        { type: 'session_meta', timestamp: points[0]![0], payload: { id, cwd: '/codex', source: 'cli', ...meta } },
        ...points.map(([at, input]) => ({
          type: 'event_msg',
          timestamp: at,
          payload: { type: 'token_count', info: { total_token_usage: { input_tokens: input, cached_input_tokens: 0, output_tokens: 1 } } },
        })),
      ];
      await writeFile(path.join(dir, `rollout-2026-10-14T09-00-00-${id}.jsonl`), lines.map((line) => JSON.stringify(line)).join('\n'));
    }

    it('Claude: только ответы внутри окна, подагенты — тем же окном; лога нет — undefined', async () => {
      const id = 's-slice';
      await writeClaudeSession(id, answer(id, 'm1', '2026-10-14T09:00:00.000Z', 100) + answer(id, 'm2', '2026-10-14T11:00:00.000Z', 10));
      await mkdir(path.join(claudeRoot, '-proj', id, 'subagents'), { recursive: true });
      await writeFile(path.join(claudeRoot, '-proj', id, 'subagents', 'agent-a1.jsonl'), answer(id, 'a1', '2026-10-14T11:30:00.000Z', 5));
      const idx = index();
      await idx.start();

      expect(await idx.usageIn(session({ providerSessionId: id }), windows)).toMatchObject({ input: 15 });
      expect(await idx.usageIn(session({ providerSessionId: 'нет-такого' }), windows)).toBeUndefined();
    });

    it('Codex: накопитель родителя и порождённого треда режутся окном', async () => {
      await writeRollout('p-thread', [['2026-10-14T09:00:00.000Z', 100], ['2026-10-14T11:00:00.000Z', 160]]);
      await writeRollout('c-thread', [['2026-10-14T09:30:00.000Z', 10], ['2026-10-14T11:30:00.000Z', 40]], { parent_thread_id: 'p-thread' });
      const idx = index();
      await idx.start();

      expect(await idx.usageIn(session({ provider: 'codex', providerSessionId: 'p-thread' }), windows)).toMatchObject({
        input: 90,
        cacheWrite: null,
        coverage: 'conversation-and-descendants',
      });
    });

    it('повторный срез без новых записей берётся из кэша, дописанный лог — пересчитывается', async () => {
      const id = 's-cache';
      const file = await writeClaudeSession(id, answer(id, 'm1', '2026-10-14T11:00:00.000Z', 10));
      const idx = index();
      await idx.start();
      const ref = session({ providerSessionId: id });

      const first = await idx.usageIn(ref, windows);
      expect(await idx.usageIn(ref, windows)).toBe(first);
      await appendFile(file, answer(id, 'm2', '2026-10-14T11:10:00.000Z', 5));
      expect(await idx.usageIn(ref, windows)).toMatchObject({ input: 15 });
    });
  });
  describe('usageIn: шкалы расхода', () => {
    const windows = [{ from: '2026-10-14T10:00:00.000Z', to: null }];
    const answer = (id: string, msg: string, at: string, input: number): string =>
      `${JSON.stringify({ type: 'assistant', sessionId: id, timestamp: at, message: { role: 'assistant', id: msg, usage: { input_tokens: input, output_tokens: 1 } } })}\n`;
    /** Читатель-счётчик: помнит, с какого байта открывали каждый файл. */
    function countingReader(): { reader: TimelineReader; opens: Array<{ file: string; start: number }> } {
      const opens: Array<{ file: string; start: number }> = [];
      return {
        opens,
        reader: {
          stat: (file) => DEFAULT_TIMELINE_READER.stat(file),
          open: (file, start) => {
            opens.push({ file, start });
            return DEFAULT_TIMELINE_READER.open(file, start);
          },
        },
      };
    }

    it('дописанный лог читается с прежнего offset, а не целиком', async () => {
      const id = 's-tail';
      const first = answer(id, 'm1', '2026-10-14T11:00:00.000Z', 10);
      const file = await writeClaudeSession(id, first);
      const { reader, opens } = countingReader();
      const idx = index({ reader });
      await idx.start();
      const ref = session({ providerSessionId: id });

      expect(await idx.usageIn(ref, windows)).toMatchObject({ input: 10 });
      await appendFile(file, answer(id, 'm2', '2026-10-14T11:10:00.000Z', 5));
      expect(await idx.usageIn(ref, windows)).toMatchObject({ input: 15 });

      expect(opens.map((open) => open.start)).toEqual([0, Buffer.byteLength(first)]);
    });

    it('два одновременных usageIn одного участника дочитывают файл один раз', async () => {
      const id = 's-shared';
      await writeClaudeSession(id, answer(id, 'm1', '2026-10-14T11:00:00.000Z', 10));
      const { reader, opens } = countingReader();
      const idx = index({ reader });
      await idx.start();
      const ref = session({ providerSessionId: id });

      const [a, b] = await Promise.all([idx.usageIn(ref, windows), idx.usageIn(ref, windows)]);

      expect(a).toMatchObject({ input: 10 });
      expect(b).toMatchObject({ input: 10 });
      expect(opens).toHaveLength(1);
    });

    it('упавшее дочитывание не остаётся идущим: следующий вызов читает заново', async () => {
      const id = 's-fail';
      await writeClaudeSession(id, answer(id, 'm1', '2026-10-14T11:00:00.000Z', 10));
      let failing = true;
      const reader: TimelineReader = {
        stat: async (file) => {
          if (failing) throw new Error('EIO');
          return DEFAULT_TIMELINE_READER.stat(file);
        },
        open: (file, start) => DEFAULT_TIMELINE_READER.open(file, start),
      };
      const idx = index({ reader });
      await idx.start();
      const ref = session({ providerSessionId: id });

      await expect(idx.usageIn(ref, windows)).rejects.toThrow('EIO');
      failing = false;
      expect(await idx.usageIn(ref, windows)).toMatchObject({ input: 10 });
    });

    it('новый файл подагента попадает в срез после TTL обнаружения', async () => {
      const id = 's-ttl';
      await writeClaudeSession(id, answer(id, 'm1', '2026-10-14T11:00:00.000Z', 10));
      let clock = 1_000;
      const idx = index({ now: () => clock, subagentTtlMs: 30_000 });
      await idx.start();
      const ref = session({ providerSessionId: id });

      expect(await idx.usageIn(ref, windows)).toMatchObject({ input: 10 });
      await mkdir(path.join(claudeRoot, '-proj', id, 'subagents'), { recursive: true });
      await writeFile(path.join(claudeRoot, '-proj', id, 'subagents', 'agent-a1.jsonl'), answer(id, 'a1', '2026-10-14T11:30:00.000Z', 5));

      clock += 29_000;
      expect(await idx.usageIn(ref, windows)).toMatchObject({ input: 10 });
      clock += 2_000;
      expect(await idx.usageIn(ref, windows)).toMatchObject({ input: 15 });
    });

    it('шкалы вытесняются по LRU при переполнении', async () => {
      const files: string[] = [];
      for (const id of ['s-a', 's-b', 's-c']) files.push(await writeClaudeSession(id, answer(id, 'm1', '2026-10-14T11:00:00.000Z', 10)));
      const { reader, opens } = countingReader();
      const idx = index({ reader, timelineCacheSize: 2 });
      await idx.start();
      const ref = (id: string) => session({ providerSessionId: id });

      await idx.usageIn(ref('s-a'), windows);
      await idx.usageIn(ref('s-b'), windows);
      await idx.usageIn(ref('s-c'), windows); // вытесняет s-a
      const before = opens.length;
      // Другие окна — срез не из кэша срезов; шкала s-b жива (файл не вырос — не открывается), шкала s-a вытеснена.
      const other = [{ from: '2026-10-14T10:30:00.000Z', to: null }];
      await idx.usageIn(ref('s-b'), other);
      expect(opens).toHaveLength(before);
      await idx.usageIn(ref('s-a'), other);
      expect(opens).toHaveLength(before + 1);
      expect(opens.at(-1)).toEqual({ file: files[0], start: 0 });
    });
  });

  describe('reindex: перечитывание rollout Codex без событий fs.watch', () => {
    const rolloutRecord = (type: string, at: string): string =>
      `${JSON.stringify({ type: 'event_msg', timestamp: at, payload: { type } })}\n`;

    async function writeRollout(id: string): Promise<string> {
      const dir = path.join(codexRoot, '2026', '10', '04');
      await mkdir(dir, { recursive: true });
      const file = path.join(dir, `rollout-2026-10-04T12-00-00-${id}.jsonl`);
      await writeFile(
        file,
        `${JSON.stringify({ type: 'session_meta', timestamp: '2026-10-04T12:00:00.000Z', payload: { id, cwd: '/codex', source: 'cli' } })}\n` +
          rolloutRecord('task_started', '2026-10-04T12:00:01.000Z'),
      );
      return file;
    }

    it('дозапись видна после reindex(file), слушатели onChange зовутся', async () => {
      const file = await writeRollout('re-1');
      const idx = index();
      await idx.start();
      const codex = session({ provider: 'codex', providerSessionId: 're-1' });
      expect(idx.index(codex)?.lastTurnEvent?.type).toBe('task_started');

      let calls = 0;
      idx.onChange(() => (calls += 1));
      await appendFile(file, rolloutRecord('task_complete', '2026-10-04T12:00:09.000Z'));
      await idx.reindex(file);

      expect(idx.index(codex)?.lastTurnEvent).toMatchObject({ type: 'task_complete' });
      expect(calls).toBeGreaterThan(0);
    });

    it('reindex идёт через индексатор: дозапись читается с места, а не целиком', async () => {
      const file = await writeRollout('re-tail');
      const opens: Array<{ file: string; start: number }> = [];
      const reader: TimelineReader = {
        stat: (f) => DEFAULT_TIMELINE_READER.stat(f),
        open: (f, start) => {
          opens.push({ file: f, start });
          return DEFAULT_TIMELINE_READER.open(f, start);
        },
      };
      const idx = index({ indexer: createSessionIndexer({ reader }) });
      await idx.start();
      const codex = session({ provider: 'codex', providerSessionId: 're-tail' });

      await idx.reindex(file);
      const before = opens.length;
      const size = (await DEFAULT_TIMELINE_READER.stat(file)).size;
      await appendFile(file, rolloutRecord('task_complete', '2026-10-04T12:00:09.000Z'));
      await idx.reindex(file);

      expect(idx.index(codex)?.lastTurnEvent).toMatchObject({ type: 'task_complete' });
      expect(opens.slice(before).map((open) => open.start)).toEqual([size]);
    });

    it('живое изменение файла (watchSessions) тоже идёт через индексатор', async () => {
      const id = 's-live';
      const first = `${JSON.stringify({ type: 'custom-title', customTitle: 'старое', sessionId: id })}\n`;
      const file = await writeClaudeSession(id, first);
      const opens: number[] = [];
      const reader: TimelineReader = {
        stat: (f) => DEFAULT_TIMELINE_READER.stat(f),
        open: (f, start) => {
          if (f === file) opens.push(start);
          return DEFAULT_TIMELINE_READER.open(f, start);
        },
      };
      const idx = index({ indexer: createSessionIndexer({ reader }) });
      await idx.start();
      const append = (): Promise<void> =>
        appendFile(file, `${JSON.stringify({ type: 'custom-title', customTitle: 'новое', sessionId: id })}\n`);
      await append();
      await waitFor(() => idx.index(session({ providerSessionId: id }))?.title === 'новое', 15_000, append);

      // Первое живое чтение — с нуля (состояния ещё нет), следующее — только дописанное.
      expect(opens.length).toBeGreaterThan(0);
      const size = (await DEFAULT_TIMELINE_READER.stat(file)).size;
      const again = (): Promise<void> =>
        appendFile(file, `${JSON.stringify({ type: 'custom-title', customTitle: 'третье', sessionId: id })}\n`);
      await again();
      await waitFor(() => idx.index(session({ providerSessionId: id }))?.title === 'третье', 15_000, again);
      expect(opens.at(-1)).toBeGreaterThanOrEqual(size);
    }, 40_000);

    it('файла нет — запись убирается из индекса', async () => {
      const file = await writeRollout('re-2');
      const idx = index();
      await idx.start();
      const codex = session({ provider: 'codex', providerSessionId: 're-2' });
      expect(idx.index(codex)).toBeDefined();

      await rm(file);
      await idx.reindex(file);

      expect(idx.index(codex)).toBeUndefined();
    });

    it('остановленный индекс ничего не делает', async () => {
      const file = await writeRollout('re-3');
      const idx = index();
      await idx.start();
      let calls = 0;
      idx.onChange(() => (calls += 1));
      idx.stop();
      await idx.reindex(file);
      expect(calls).toBe(0);
    });
  });

  describe('reindex: карты по одному файлу равны полной сборке', () => {
    interface Meta {
      id: string;
      parent?: string;
    }
    const AT = '2026-10-04T12:00:00.000Z';

    async function put(name: string, meta: Meta): Promise<string> {
      const dir = path.join(codexRoot, '2026', '10', '04');
      await mkdir(dir, { recursive: true });
      const file = path.join(dir, name);
      await writeFile(
        file,
        `${JSON.stringify({
          type: 'session_meta',
          timestamp: AT,
          payload: { id: meta.id, cwd: '/codex', source: 'cli', ...(meta.parent === undefined ? {} : { parent_thread_id: meta.parent }) },
        })}\n`,
      );
      return file;
    }

    /** Индексатор без памяти: файл, переписанный под другим id, читается заново, а не дочитывается с прежнего состояния. */
    const stateless = (): ReturnType<typeof createSessionIndexer> => ({
      claude: (...args) => createSessionIndexer().claude(...args),
      codex: (file) => createSessionIndexer().codex(file),
    });

    const codexSession = (id: string): WorkSession => session({ provider: 'codex', providerSessionId: id });

    it('reindex: из двух файлов с одним id побеждает перечитанный последним; удалён победитель — виден оставшийся', async () => {
      const first = await put('rollout-2026-10-04T12-00-00-dup.jsonl', { id: 'dup' });
      const second = await put('rollout-2026-10-04T12-00-00-dup_other.jsonl', { id: 'dup' });
      const idx = index({ indexer: stateless() });
      await idx.start();

      await idx.reindex(first);
      await idx.reindex(second);
      expect(idx.index(codexSession('dup'))?.file).toBe(second);
      await idx.reindex(first);
      expect(idx.index(codexSession('dup'))?.file).toBe(first);

      await rm(first);
      await idx.reindex(first);
      expect(idx.index(codexSession('dup'))?.file).toBe(second);
      await rm(second);
      await idx.reindex(second);
      expect(idx.index(codexSession('dup'))).toBeUndefined();
    });

    it('reindex: потомок с другим parent_thread_id переходит к новому родителю; удалённый пропадает из childLogs', async () => {
      await put('rollout-2026-10-04T12-00-00-pa.jsonl', { id: 'pa' });
      await put('rollout-2026-10-04T12-00-00-pb.jsonl', { id: 'pb' });
      const child = await put('rollout-2026-10-04T12-00-00-kid.jsonl', { id: 'kid', parent: 'pa' });
      const idx = index({ indexer: stateless() });
      await idx.start();
      const threads = (parent: string): string[] => idx.childLogs(codexSession(parent)).map((entry) => entry.threadId);
      expect(threads('pa')).toEqual(['kid']);

      await put('rollout-2026-10-04T12-00-00-kid.jsonl', { id: 'kid', parent: 'pb' });
      await idx.reindex(child);
      expect(threads('pa')).toEqual([]);
      expect(threads('pb')).toEqual(['kid']);

      await rm(child);
      await idx.reindex(child);
      expect(threads('pb')).toEqual([]);
    });

    it('последовательность правок по одному файлу даёт то же, что полная сборка по файлам в порядке перечитывания', async () => {
      const names = ['f1', 'f2', 'f3', 'kid'].map((name) => `rollout-2026-10-04T12-00-00-${name}.jsonl`);
      const [f1, f2, f3, kid] = names as [string, string, string, string];
      const initial: Array<[string, Meta]> = [
        [f1, { id: 'A' }],
        [f2, { id: 'dupe' }],
        [kid, { id: 'K', parent: 'A' }],
      ];
      // Модель: файлы в порядке последнего перечитывания; полная сборка — победитель по id последний, дети — по parent.
      const model = new Map<string, Meta>();
      for (const [name, meta] of initial) {
        await put(name, meta);
        model.set(name, meta);
      }
      const idx = index({ indexer: stateless() });
      await idx.start();
      const file = (name: string): string => path.join(codexRoot, '2026', '10', '04', name);

      const check = (): void => {
        const winners = new Map<string, string>();
        for (const [name, meta] of model) winners.set(meta.id, file(name));
        for (const id of ['A', 'B', 'K', 'dupe']) {
          expect(idx.index(codexSession(id))?.file, `индекс ${id}`).toBe(winners.get(id));
        }
        for (const parent of ['A', 'B']) {
          const expected = winners.has(parent)
            ? [...model].filter(([, meta]) => meta.parent === parent).map(([name, meta]) => `${meta.id}\u0000${file(name)}`).sort()
            : [];
          const actual = idx.childLogs(codexSession(parent)).map((entry) => `${entry.threadId}\u0000${entry.file}`).sort();
          expect(actual, `дети ${parent}`).toEqual(expected);
        }
      };
      const change = async (name: string, meta: Meta | null): Promise<void> => {
        if (meta === null) await rm(file(name));
        else await put(name, meta);
        model.delete(name);
        if (meta !== null) model.set(name, meta);
        await idx.reindex(file(name));
        check();
      };

      check();
      await change(f3, { id: 'dupe' }); // второй файл с тем же id: побеждает перечитанный последним
      await change(f2, { id: 'dupe' }); // перечитан первый: победитель теперь он
      await change(f2, { id: 'B' }); // у файла сменился id: dupe вернулся к f3
      await change(kid, { id: 'K', parent: 'B' }); // ребёнок переехал к другому родителю
      await change(f3, null); // файл пропал: у dupe победителя нет
      await change(f1, null); // пропал родитель A
      await change(f1, { id: 'A' }); // вернулся
    });
  });

  // Несколько корней Claude: свои провайдеры пишут историю в свою папку (спека своих провайдеров 5.6).
  describe('корни своих провайдеров', () => {
    const answer = (id: string, msg: string, at: string, input: number): string =>
      `${JSON.stringify({ type: 'assistant', sessionId: id, timestamp: at, message: { role: 'assistant', id: msg, usage: { input_tokens: input, output_tokens: 1 } } })}\n`;
    let customRoot = '';
    beforeEach(async () => {
      customRoot = await mkdtemp(path.join(tmpdir(), 'parley-custom-'));
    });
    afterEach(async () => {
      await rm(customRoot, { recursive: true, force: true });
    });
    const customIndex = (roots: string[] = [customRoot], ownFeeds: string[] = []): LogIndex => {
      const created = createLogIndex({ claudeRoot, codexRoot, customRoots: () => roots, ownFeedRoots: async () => ownFeeds });
      indexes.push(created);
      return created;
    };
    const writeCustom = async (root: string, id: string, lines: string): Promise<string> => {
      const dir = path.join(root, '-proj');
      await mkdir(dir, { recursive: true });
      const file = path.join(dir, `${id}.jsonl`);
      await writeFile(file, lines);
      return file;
    };

    it('транскрипт в корне своего провайдера, лежавший до старта, попадает в индекс; index(session) находит его по uuid', async () => {
      const id = 'c-before';
      const file = await writeCustom(customRoot, id, `${JSON.stringify({ type: 'custom-title', customTitle: 'свой', sessionId: id })}\n`);
      const idx = customIndex();
      await idx.start();
      const found = idx.index(session({ provider: 'custom-kimi', providerSessionId: id }));
      expect(found?.title).toBe('свой');
      expect(found?.file).toBe(file);
    });

    it('resolves historical Claude-family logs within the owned provider root, even for colliding native ids', async () => {
      const provider = 'custom-history-reader';
      const ownRoot = claudeRootFor(provider);
      const nativeId = 'historical-id';
      const stamp = '2026-09-05T09:00:00.000Z';
      const ownFile = await writeCustom(ownRoot, nativeId, answer(nativeId, 'own', stamp, 1));
      const defaultFile = await writeClaudeSession(nativeId, answer(nativeId, 'default', stamp, 1));
      const idx = customIndex([ownRoot]);
      await idx.start();
      const binding = { id: 'segment', providerSessionId: nativeId, model: null, endedAt: stamp };
      expect(idx.historyLog({ ...binding, provider })).toEqual({ file: ownFile, root: ownRoot });
      expect(idx.historyLog({ ...binding, provider: 'claude' })).toEqual({ file: defaultFile, root: claudeRoot });
      expect(idx.historyLog({ ...binding, provider: 'custom-different' })).toBeNull();
    });

    it('watchClaudeRoot: новый корень после старта — живые записи индексируются', async () => {
      const idx = customIndex([]);
      await idx.start();
      idx.watchClaudeRoot(customRoot);
      const id = 'c-live';
      const write = (): Promise<string> =>
        writeCustom(customRoot, id, `${JSON.stringify({ type: 'custom-title', customTitle: 'живой', sessionId: id })}\n`);
      await write();
      await waitFor(() => idx.index(session({ provider: 'custom-kimi', providerSessionId: id }))?.title === 'живой', 15_000, write);
    }, 40_000);

    it('повторный watchClaudeRoot не плодит наблюдателей: одна запись даёт не больше событий, чем при одном вызове', async () => {
      // Один и тот же сценарий для корня с одним вызовом и корня с тремя: число событий onChange не растёт.
      const events = async (calls: number): Promise<number> => {
        const root = await mkdtemp(path.join(tmpdir(), 'parley-custom-'));
        try {
          const idx = customIndex([]);
          await idx.start();
          for (let i = 0; i < calls; i += 1) idx.watchClaudeRoot(root);
          // Пробная запись до счётчика: рекурсивный наблюдатель включается не мгновенно, и единственная измеряемая
          // запись сразу после watchClaudeRoot под нагрузкой терялась. Пока проба не видна в индексе, наблюдатель
          // не доказан живым; повторы пробы идут до регистрации onChange и счёт не искажают.
          const probeId = `c-probe-${calls}`;
          const probe = (): Promise<string> =>
            writeCustom(root, probeId, `${JSON.stringify({ type: 'custom-title', customTitle: 'проба', sessionId: probeId })}\n`);
          await probe();
          await waitFor(() => idx.index(session({ provider: 'custom-kimi', providerSessionId: probeId }))?.title === 'проба', 15_000, probe);
          // Запоздалое событие самой пробы не должно попасть в счёт.
          await new Promise((resolve) => setTimeout(resolve, 300));
          let count = 0;
          idx.onChange(() => {
            count += 1;
          });
          const id = `c-once-${calls}`;
          await writeCustom(root, id, `${JSON.stringify({ type: 'custom-title', customTitle: 'раз', sessionId: id })}\n`);
          await waitFor(() => idx.index(session({ provider: 'custom-kimi', providerSessionId: id }))?.title === 'раз', 15_000);
          await new Promise((resolve) => setTimeout(resolve, 600));
          return count;
        } finally {
          await rm(root, { recursive: true, force: true });
        }
      };
      const single = await events(1);
      const triple = await events(3);
      expect(triple).toBeLessThanOrEqual(single);
    }, 40_000);

    it('корень, добавленный через watchClaudeRoot, пока start() ещё строит индекс, не теряется', async () => {
      const early = await writeCustom(customRoot, 'c-race', `${JSON.stringify({ type: 'custom-title', customTitle: 'гонка', sessionId: 'c-race' })}\n`);
      const idx = customIndex([]);
      const starting = idx.start();
      idx.watchClaudeRoot(customRoot);
      await starting;
      // Лежавший до старта транскрипт проиндексирован…
      expect(idx.index(session({ provider: 'custom-kimi', providerSessionId: 'c-race' }))?.file).toBe(early);
      // …и корень на наблюдении: живая запись доезжает без перезапуска.
      const write = (): Promise<string> =>
        writeCustom(customRoot, 'c-race-live', `${JSON.stringify({ type: 'custom-title', customTitle: 'живой', sessionId: 'c-race-live' })}\n`);
      await write();
      await waitFor(() => idx.index(session({ provider: 'custom-kimi', providerSessionId: 'c-race-live' }))?.title === 'живой', 15_000, write);
    }, 40_000);

    it('usageIn для custom-сессии считает подагентов от своего корня, не от ~/.claude/projects', async () => {
      const id = 'c-usage';
      await writeCustom(customRoot, id, answer(id, 'm1', '2026-10-14T11:00:00.000Z', 10));
      await mkdir(path.join(customRoot, '-proj', id, 'subagents'), { recursive: true });
      await writeFile(path.join(customRoot, '-proj', id, 'subagents', 'agent-a1.jsonl'), answer(id, 'a1', '2026-10-14T11:30:00.000Z', 5));
      const idx = customIndex();
      await idx.start();
      const windows = [{ from: '2026-10-14T10:00:00.000Z', to: null }];
      expect(await idx.usageIn(session({ provider: 'custom-kimi', providerSessionId: id }), windows)).toMatchObject({ input: 15 });
    });

    it('watchOwnRoot (12.5): живая лента видна, ссылка наружу — нет; после снятия файлы корня забыты', async () => {
      const outsideRoot = path.join(customRoot, '..', `${path.basename(customRoot)}-outside`);
      const outside = await writeCustom(outsideRoot, 'c-outside', `${JSON.stringify({ type: 'custom-title', customTitle: 'чужой', sessionId: 'c-outside' })}\n`);
      const idx = customIndex([]);
      await idx.start();
      // Настоящий путь, как у `state` запуска: ссылок в пути лента не допускает.
      const live = await realpath(customRoot);
      const release = idx.watchOwnRoot(live);
      expect(idx.ownRoots()).toEqual([live]);
      await mkdir(path.join(customRoot, '-proj'), { recursive: true });
      await symlink(outside, path.join(customRoot, '-proj', 'c-link.jsonl'));
      const write = (): Promise<string> =>
        writeCustom(customRoot, 'c-own', `${JSON.stringify({ type: 'custom-title', customTitle: 'own', sessionId: 'c-own' })}\n`);
      await write();
      const own = session({ provider: 'custom-kimi', providerSessionId: 'c-own' });
      await waitFor(() => idx.index(own)?.title === 'own', 15_000, write);
      expect(idx.index(session({ provider: 'custom-kimi', providerSessionId: 'c-link' }))).toBeUndefined();
      expect(idx.index(session({ provider: 'custom-kimi', providerSessionId: 'c-outside' }))).toBeUndefined();
      release();
      expect(idx.ownRoots()).toEqual([]);
      expect(idx.index(own)).toBeUndefined();
      await rm(outsideRoot, { recursive: true, force: true });
    }, 40_000);

    it('watchOwnRoot у Codex (12.7): тред своего корня, ссылка наружу не видна; перенесённая лента находится и после перезапуска', async () => {
      const live = path.join(await realpath(customRoot), 'sessions');
      const meta = (id: string, extra: object = {}) => `${JSON.stringify({ type: 'session_meta', timestamp: '2026-12-12T10:00:00.000Z', payload: { id, cwd: '/copy', source: 'cli', ...extra } })}\n`;
      const failed = `${JSON.stringify({ type: 'event_msg', timestamp: '2026-12-12T10:00:05.000Z', payload: { type: 'task_complete', turn_id: 't', error: { message: 'x', codex_error_info: 'other' } } })}\n`;
      const [ROOT, CHILD, HUMAN] = ['01a26aac-0000-7000-8000-000000000001', '01a26aab-0000-7000-8000-000000000002', '01a26aaa-0000-7000-8000-000000000003'];
      const name = (id: string, at: string) => `rollout-2026-12-12T${at}-${id}.jsonl`;
      await mkdir(live, { recursive: true });
      const human = path.join(await realpath(customRoot), '..', name(HUMAN!, '09-00-00'));
      await writeFile(human, meta(HUMAN!));
      const idx = customIndex([]);
      await idx.start();
      const release = idx.watchOwnRoot(live, 'codex');
      expect(idx.ownCodexThread(live)).toBeNull();
      await symlink(human, path.join(live, name(HUMAN!, '09-00-00')));
      // Дочерний тред старше корневого по имени, но корнем ленты не бывает.
      await writeFile(path.join(live, name(CHILD!, '09-30-00')), meta(CHILD!, { parent_thread_id: ROOT }));
      const write = () => writeFile(path.join(live, name(ROOT!, '10-00-00')), meta(ROOT!) + failed);
      await write();
      await waitFor(() => idx.ownCodexThread(live)?.id === ROOT, 15_000, write);
      expect(idx.ownCodexThread(live)?.lastTurnEvent).toMatchObject({ type: 'task_complete', error: { info: 'other' } });
      const own = session({ provider: 'codex', providerSessionId: ROOT });
      expect(idx.index(own)?.id).toBe(ROOT);
      expect(idx.index(session({ provider: 'codex', providerSessionId: HUMAN }))).toBeUndefined();
      release();
      expect(idx.index(own)).toBeUndefined();
      await idx.addOwnFeed(live);
      expect(idx.index(own)?.id).toBe(ROOT);
      const again = customIndex([], [live]);
      await again.start();
      expect(again.index(own)?.id).toBe(ROOT);
      await rm(human);
    }, 40_000);

    it('watchOwnRoot у Qwen (12.9): беседа своего корня, ссылка наружу не видна; перенесённая лента находится и после перезапуска', async () => {
      const live = path.join(await realpath(customRoot), 'projects');
      const [OWN, HUMAN] = ['11111111-1111-4111-8111-111111111111', '22222222-2222-4222-8222-222222222222'];
      const text = (id: string) => `${JSON.stringify({ uuid: `u-${id}`, parentUuid: null, sessionId: id, timestamp: '2026-12-12T10:00:00.000Z', type: 'user', cwd: '/copy', version: '0.29.6', message: { role: 'user', parts: [{ text: 'hello' }] } })}\n`;
      const chats = path.join(live, '-copy', 'chats');
      await mkdir(chats, { recursive: true });
      const human = path.join(await realpath(customRoot), '..', `${HUMAN}.jsonl`);
      await writeFile(human, text(HUMAN!));
      const idx = customIndex([]);
      await idx.start();
      const release = idx.watchOwnRoot(live, 'qwen');
      await symlink(human, path.join(chats, `${HUMAN}.jsonl`));
      const write = () => writeFile(path.join(chats, `${OWN}.jsonl`), text(OWN!));
      await write();
      const own = session({ provider: 'qwen', providerSessionId: OWN });
      await waitFor(() => idx.index(own)?.id === OWN, 15_000, write);
      expect(idx.index(session({ provider: 'qwen', providerSessionId: HUMAN }))).toBeUndefined();
      release();
      expect(idx.index(own)).toBeUndefined();
      await idx.addOwnFeed(live);
      expect(idx.index(own)?.id).toBe(OWN);
      const again = customIndex([], [live]);
      await again.start();
      expect(again.index(own)?.id).toBe(OWN);
      await rm(human);
    }, 40_000);

    describe('подмена живой ленты own после проверки', () => {
      const [OWN, HUMAN] = ['01a26aac-0000-7000-8000-000000000001', '01a26aaa-0000-7000-8000-000000000003'];
      const log = (id: string, tokens: number) => [
        { type: 'session_meta', timestamp: '2026-12-12T10:00:00.000Z', payload: { id, cwd: '/copy', source: 'cli' } },
        { type: 'event_msg', timestamp: '2026-12-12T10:00:05.000Z', payload: { type: 'token_count', info: {
          total_token_usage: { input_tokens: tokens, cached_input_tokens: 0, output_tokens: 0, reasoning_output_tokens: 0, total_tokens: tokens },
          last_token_usage: { input_tokens: tokens, cached_input_tokens: 0, output_tokens: 0, reasoning_output_tokens: 0, total_tokens: tokens } } } },
      ].map((row) => `${JSON.stringify(row)}\n`).join('');
      /** Лента запуска и журнал человека с тем же именем файла; `swap` ставит ссылку вместо файла или его папки. */
      async function feed(what: 'file' | 'folder') {
        const base = await realpath(customRoot);
        const [live, human] = [path.join(base, 'sessions'), path.join(base, 'human')];
        const name = `rollout-2026-12-12T10-00-00-${OWN}.jsonl`;
        const file = path.join(live, '12', name);
        await mkdir(path.dirname(file), { recursive: true });
        await mkdir(human);
        await writeFile(path.join(human, name), log(HUMAN!, 777));
        await writeFile(file, log(OWN!, 5));
        let swapped = false;
        const swap = async (): Promise<void> => {
          if (swapped) return;
          swapped = true;
          const at = what === 'file' ? file : path.dirname(file);
          await rename(at, path.join(base, 'moved'));
          await symlink(what === 'file' ? path.join(human, name) : human, at);
        };
        const idx = customIndex([]);
        const release = idx.watchOwnRoot(live, 'codex');
        return { idx, file, swap, release, swapped: () => swapped };
      }
      const of = (id: string) => session({ provider: 'codex', providerSessionId: id });
      const windows = [{ from: '2026-12-12T00:00:00.000Z', to: null }];

      it.each(['file', 'folder'] as const)('индекс (%s): чужой журнал не прочитан', async (what) => {
        const { idx, file, swap, swapped } = await feed(what);
        checked.after = async (checkedFile) => { if (checkedFile === file) await swap(); };
        await idx.reindex(file);
        expect(swapped()).toBe(true);
        expect(idx.index(of(HUMAN!))).toBeUndefined();
        await idx.reindex(file);
        expect(idx.index(of(HUMAN!))).toBeUndefined();
      });

      it.each(['file', 'folder'] as const)('расход (%s): чужой журнал не прочитан, и после снятия наблюдения', async (what) => {
        const { idx, file, swap, release } = await feed(what);
        await idx.reindex(file);
        expect(await idx.usageIn(of(OWN!), windows)).toMatchObject({ input: 5 });
        await swap();
        // Запись в индексе ещё есть, а на месте файла уже ссылка.
        expect((await idx.usageIn(of(OWN!), [{ from: '2026-12-11T00:00:00.000Z', to: null }]))?.input).not.toBe(777);
        const racing = idx.usageIn(of(OWN!), [{ from: '2026-12-10T00:00:00.000Z', to: null }]);
        release();
        expect((await racing)?.input).not.toBe(777);
      });

      it.each(['file', 'folder'] as const)('индекс для итоговых метрик (%s): своя лента, после подмены — ничего', async (what) => {
        const { idx, file, swap } = await feed(what);
        await idx.reindex(file);
        expect((await idx.ownLogIndex(of(OWN!)))?.id).toBe(OWN);
        await swap();
        expect(await idx.ownLogIndex(of(OWN!))).toBeNull();
      });
    });

    it('остановка индекса закрывает и наблюдателей добавленных корней', async () => {
      const idx = customIndex([]);
      await idx.start();
      idx.watchClaudeRoot(customRoot);
      idx.stop();
      let calls = 0;
      idx.onChange(() => {
        calls += 1;
      });
      await writeCustom(customRoot, 'c-after-stop', `${JSON.stringify({ type: 'custom-title', customTitle: 'x', sessionId: 'c-after-stop' })}\n`);
      await new Promise((resolve) => setTimeout(resolve, 800));
      expect(calls).toBe(0);
      expect(idx.index(session({ providerSessionId: 'c-after-stop' }))).toBeUndefined();
      // Корень, добавленный после остановки, наблюдателя не получает: запись в него не индексируется.
      const lateRoot = await mkdtemp(path.join(tmpdir(), 'parley-custom-'));
      try {
        idx.watchClaudeRoot(lateRoot);
        await writeCustom(lateRoot, 'c-late', `${JSON.stringify({ type: 'custom-title', customTitle: 'поздно', sessionId: 'c-late' })}\n`);
        await new Promise((resolve) => setTimeout(resolve, 800));
        expect(calls).toBe(0);
        expect(idx.index(session({ providerSessionId: 'c-late' }))).toBeUndefined();
      } finally {
        await rm(lateRoot, { recursive: true, force: true });
      }
    });
  });
});

describe('кэш индекса между запусками', () => {
  let cacheDir = '';
  let cacheFile = '';

  beforeEach(async () => {
    // Временный каталог вместо домашнего: ~/.parley тесты не трогают.
    cacheDir = await mkdtemp(path.join(tmpdir(), 'parley-log-cache-'));
    cacheFile = path.join(cacheDir, 'log-index-cache.json');
  });
  afterEach(async () => {
    await rm(cacheDir, { recursive: true, force: true });
  });

  const cached = (version = 'v1') => index({ cache: { file: cacheFile, version } });
  const titled = (id: string, title: string): string =>
    `${JSON.stringify({ type: 'user', sessionId: id, timestamp: '2026-09-05T09:00:00.000Z', message: { role: 'user', content: 'привет' } })}\n` +
    `${JSON.stringify({ type: 'custom-title', customTitle: title, sessionId: id })}\n`;
  const titleOf = (idx: LogIndex, id: string): string | null | undefined => idx.index(session({ providerSessionId: id }))?.title;
  /** Три сессии Claude и один rollout Codex. */
  async function writeHistory(): Promise<string[]> {
    const files = [
      await writeClaudeSession('a', titled('a', 'title-a')),
      await writeClaudeSession('b', titled('b', 'title-b')),
      await writeClaudeSession('c', titled('c', 'title-c')),
    ];
    const dir = path.join(codexRoot, '2026', '10', '04');
    await mkdir(dir, { recursive: true });
    const rollout = path.join(dir, 'rollout-2026-10-04T12-00-01-x1.jsonl');
    await writeFile(
      rollout,
      `${JSON.stringify({ timestamp: '2026-10-04T12:00:01.000Z', type: 'session_meta', payload: { id: 'x1', cwd: '/tmp/p' } })}\n`,
    );
    return [...files, rollout];
  }
  const readCache = async (): Promise<{ format: number; version: string; entries: Record<string, { key: string; index: { title?: string } }> }> =>
    JSON.parse(await readFile(cacheFile, 'utf8'));

  it('первый старт пишет файл: format 1, версия, ключи — пути всех логов', async () => {
    const files = await writeHistory();
    const stats = await cached().start();

    expect(stats).toEqual({ files: 4, parsed: 4 });
    const written = await readCache();
    expect(written.format).toBe(1);
    expect(written.version).toBe('v1');
    expect(Object.keys(written.entries).sort()).toEqual([...files].sort());
    expect((await stat(cacheFile)).mode & 0o777).toBe(0o600);
  });

  it('второй старт по неизменённому дереву ничего не разбирает; запись берётся из кэша', async () => {
    await writeHistory();
    await cached().start();
    const written = await readCache();
    const entry = Object.values(written.entries).find((value) => value.index.title === 'title-b');
    if (entry === undefined) throw new Error('нет записи b');
    entry.index.title = 'из кэша';
    await writeFile(cacheFile, JSON.stringify(written));

    const second = cached();
    expect(await second.start()).toEqual({ files: 4, parsed: 0 });
    expect(titleOf(second, 'b')).toBe('из кэша');
    expect(titleOf(second, 'a')).toBe('title-a');
  });

  it('дописанный файл разбирается заново', async () => {
    const [a] = await writeHistory();
    await cached().start();
    await appendFile(a as string, `${JSON.stringify({ type: 'custom-title', customTitle: 'новый', sessionId: 'a' })}\n`);

    const second = cached();
    expect(await second.start()).toEqual({ files: 4, parsed: 1 });
    expect(titleOf(second, 'a')).toBe('новый');
  });

  it('усечённый файл разбирается заново', async () => {
    const [a] = await writeHistory();
    await cached().start();
    await writeFile(a as string, titled('a', 'short').split('\n')[0] + '\n');

    const second = cached();
    expect((await second.start())?.parsed).toBe(1);
    expect(titleOf(second, 'a')).not.toBe('title-a');
  });

  it('файл заменён другим того же размера с возвращённым mtime — разбирается заново', async () => {
    const [a] = await writeHistory();
    await cached().start();
    const before = await stat(a as string);
    const replacement = `${a}.new`;
    await writeFile(replacement, titled('a', 'title-Z'));
    expect((await stat(replacement)).size).toBe(before.size);
    await utimes(replacement, before.atime, before.mtime);
    await rename(replacement, a as string);

    const second = cached();
    expect((await second.start())?.parsed).toBe(1);
    expect(titleOf(second, 'a')).toBe('title-Z');
  });

  it('исчезнувший файл выпадает из нового кэша', async () => {
    const [a] = await writeHistory();
    await cached().start();
    await rm(a as string);

    const second = cached();
    expect(await second.start()).toEqual({ files: 3, parsed: 0 });
    expect(Object.keys((await readCache()).entries)).not.toContain(a);
    expect(titleOf(second, 'a')).toBeUndefined();
  });

  it.each([
    ['битый JSON', () => '{"format":1,'],
    ['чужой format', (text: string) => text.replace('"format":1', '"format":2')],
    ['чужая версия', (text: string) => text.replace('"version":"v1"', '"version":"v0"')],
    ['не объект', () => '[]'],
    ['запись с чужим путём в index.file', (text: string) => text.replaceAll('"file":"', '"file":"/elsewhere')],
  ])('%s: полный разбор, файл переписан годным', async (_name, damage) => {
    await writeHistory();
    await cached().start();
    await writeFile(cacheFile, damage(await readFile(cacheFile, 'utf8')));

    expect(await cached().start()).toEqual({ files: 4, parsed: 4 });
    const written = await readCache();
    expect(written.version).toBe('v1');
    expect(Object.keys(written.entries)).toHaveLength(4);
    expect(await cached().start()).toEqual({ files: 4, parsed: 0 });
  });

  it('другая версия хоста при годном файле — полный разбор', async () => {
    await writeHistory();
    await cached().start();
    expect(await cached('v2').start()).toEqual({ files: 4, parsed: 4 });
    expect((await readCache()).version).toBe('v2');
  });

  it('cache: null — файл не пишется', async () => {
    await writeHistory();
    await index({ cache: null }).start();
    await expect(stat(cacheFile)).rejects.toMatchObject({ code: 'ENOENT' });
  });
});
