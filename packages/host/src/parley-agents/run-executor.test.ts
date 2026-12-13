import { readFileSync, statSync } from 'node:fs';
import { mkdir, mkdtemp, readdir, realpath, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  AGENT_RUN_ENV_DROP,
  AGENT_RUN_MCP_NAME,
  AGENT_RUN_MIN_VERSIONS,
  PROVIDERS,
  agentFileText,
  agentRunCommand,
  agentRunPrompt,
  readParleyAgent,
  runToolNames,
  type ProviderEntry,
} from '@parley/core';
import type { TurnEnd, TurnHandle, TurnSpec } from '../assistant/turn.js';
import { agentRunBlockText } from './run-ready.js';
import { RUN_FINISH_GRACE_MS, RUN_MINUTES_DEFAULT, RUN_WATCH_MS, createRunExecutor, type RunExecutorDeps, type RunRequest, type RunResult } from './run-executor.js';
import { createRunTokens, type RunFinish, type RunTokens } from './run-tokens.js';

// Подмена `node:fs/promises` нужна одному тесту: медленная запись конфига MCP. Без `gate` вызовы идут в настоящий fs.
const slowWrite = vi.hoisted(() => ({ gate: null as Promise<void> | null, entered: null as (() => void) | null }));
vi.mock('node:fs/promises', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs/promises')>();
  return {
    ...actual,
    writeFile: async (...args: Parameters<typeof actual.writeFile>) => {
      const file = String(args[0]);
      if (slowWrite.gate === null || !file.endsWith('mcp.json')) return actual.writeFile(...args);
      // Запись, которая ещё идёт, когда остановка уже пришла: ворота открываются позже, и только тогда папка и файл появляются.
      slowWrite.entered?.();
      await slowWrite.gate;
      await actual.mkdir(path.dirname(file), { recursive: true });
      return actual.writeFile(...args);
    },
  };
});

const entry = PROVIDERS.claude as unknown as ProviderEntry;
/** Минимальная версия CLI для запуска без человека: из кода ядра, а не из текста теста. */
const MIN_VERSION = AGENT_RUN_MIN_VERSIONS[entry.runner.command]!;
const [MAJOR, MINOR, PATCH] = MIN_VERSION.split('.').map(Number) as [number, number, number];
const AGENT = { name: 'Reviewer', description: 'Reads the repo', tools: ['files', 'git'] as ('files' | 'git')[], instructions: 'Look at recent commits and report.' };
const INIT = { type: 'system', subtype: 'init', session_id: 'sid-1', tools: ['mcp__parley-agent__finish'], mcp_servers: [{ name: 'parley-agent', status: 'connected' }] };
const DELTA = (text: string) => ({ type: 'stream_event', event: { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text } } });
const RESULT_OK = { type: 'result', subtype: 'success', is_error: false, result: 'x', total_cost_usd: 0.5, usage: { input_tokens: 10, output_tokens: 20 } };
const MAX_TURNS = { type: 'result', subtype: 'error_max_turns', is_error: true, errors: ['max turns'] };
const FOREIGN = { type: 'assistant', message: { content: [{ type: 'tool_use', id: 't1', name: 'Bash', input: { command: 'ls' } }] } };

let home = '';
beforeEach(async () => {
  home = await mkdtemp(path.join(tmpdir(), 'parley-run-'));
  await mkdir(path.join(home, 'agents'), { recursive: true });
  await writeFile(path.join(home, 'agents', 'reviewer.md'), agentFileText(AGENT));
});
afterEach(async () => {
  slowWrite.gate = null;
  slowWrite.entered = null;
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  await rm(home, { recursive: true, force: true });
});

const request = (extra: Partial<RunRequest> = {}): RunRequest => ({
  runId: 'run-1', agent: 'reviewer', expectedHash: null, projectPath: '/work/app', task: 'Check the last commits', provider: 'claude', model: null, maxMinutes: 10, ...extra,
});
/** Агент так, как его прочитал бы исполнитель: ожидания выводятся из каталога, а не из текста теста. */
async function storedAgent() {
  const parsed = await readParleyAgent('reviewer', home);
  if (parsed?.status !== 'valid') throw new Error('the test agent must be valid');
  return parsed.agent;
}
const runDir = (runId = 'run-1'): string => path.join(home, 'agents', 'runs', runId);
const tokenOf = (spec: TurnSpec): string => {
  const at = spec.args.indexOf('--mcp-config');
  const config = JSON.parse(readFileSync(spec.args[at + 1] as string, 'utf8')) as { mcpServers: Record<string, { env: Record<string, string> }> };
  return config.mcpServers[AGENT_RUN_MCP_NAME]!.env.PARLEY_AGENT_RUN_TOKEN as string;
};

interface Ctx {
  spec: TurnSpec;
  token: string;
  tokens: RunTokens;
  onEvent: (event: never) => void;
  /** Строки сырого потока: через `spec.parse`, события — в `onEvent`, как делает runTurn. */
  feed(...lines: unknown[]): void;
  resolve(end: TurnEnd): void;
}
interface Options {
  /** Концовка по умолчанию; `null` — запуск висит, пока его не отменят или не завершат вручную. */
  end?: TurnEnd | null;
  during?(ctx: Ctx): void;
  deps?: Partial<RunExecutorDeps>;
  provider?: ProviderEntry;
  /** Ручка без поля pid (подставные ручки ассистента его не задают). */
  noPid?: boolean;
}

function setup(options: Options = {}) {
  const real = createRunTokens(() => 7);
  const issued: string[] = [];
  const tokens: RunTokens = { ...real, issue: (...args) => { const token = real.issue(...args); issued.push(token); return token; } };
  const specs: TurnSpec[] = [];
  const logs: string[] = [];
  const started = vi.fn();
  let resolveDone: (end: TurnEnd) => void = () => {};
  const done = new Promise<TurnEnd>((resolve) => { resolveDone = resolve; });
  const cancel = vi.fn(() => resolveDone({ ok: false, kind: 'cancelled', message: 'cancelled' }));
  const run = vi.fn((spec: TurnSpec, onEvent: (event: never) => void): TurnHandle => {
    specs.push(spec);
    const ctx: Ctx = {
      spec, token: tokenOf(spec), tokens, onEvent,
      feed: (...lines) => {
        for (const line of lines) for (const event of spec.parse(typeof line === 'string' ? line : JSON.stringify(line))) onEvent(event as never);
      },
      resolve: (end) => resolveDone(end),
    };
    options.during?.(ctx);
    const end = options.end === undefined ? ({ ok: true } as TurnEnd) : options.end;
    if (end !== null) resolveDone(end);
    return { cancel, done, ...(options.noPid === true ? {} : { pid: 4242 }) };
  });
  const execute = createRunExecutor({
    home,
    providers: async () => ({ claude: options.provider ?? entry }),
    ready: async () => null,
    version: async () => MIN_VERSION,
    launchEnv: async () => ({ PATH: '/usr/bin' }),
    binary: async (command) => `/bin/${command}`,
    tokens,
    endpointUrl: () => 'http://127.0.0.1:9/agent-run',
    started,
    run: run as unknown as NonNullable<RunExecutorDeps['run']>,
    now: () => 1000,
    log: (line) => logs.push(line),
    ...(options.deps ?? {}),
  });
  return { execute, run, specs, cancel, tokens, issued, started, logs, resolve: (end: TurnEnd) => resolveDone(end) };
}

const finishWith = (outcome: RunFinish['outcome'] = 'done', summary = 'All good.') => (ctx: Ctx) => {
  // как маршрут: сначала резерв вызова, потом ссылка на него
  ctx.tokens.reserve('run-1');
  ctx.tokens.recordTool('run-1', 'read_file', true);
  ctx.tokens.recordFinish('run-1', { outcome, summary });
};
const stateOf = (result: RunResult): string => (result.end.state === 'failed' ? `failed:${result.end.reason}` : result.end.state);
/** После любого конца запуска: токен отозван, записи забраны, папки запуска нет. */
async function expectClean(s: ReturnType<typeof setup>, runId = 'run-1'): Promise<void> {
  for (const token of s.issued) expect(s.tokens.admissionOf(token)).toBeNull();
  expect(s.tokens.peek(runId)).toEqual({ calls: 0, toolRefs: [], finish: null });
  expect(await readdir(path.join(home, 'agents')).then((names) => names.includes('runs') ? readdir(path.join(home, 'agents', 'runs')) : [])).toEqual([]);
}

it('собирает одну очищенную заметку между вызовами и сохраняет остаток в конце хода', async () => {
  const addNote = vi.fn(() => 1);
  const call = { type: 'assistant', message: { content: [{ type: 'tool_use', name: 'mcp__parley-agent__read_file', input: {} }] } };
  const s = setup({
    deps: { journal: { addNote } },
    during(ctx) {
      ctx.feed(INIT, call, DELTA('Read ' + ctx.token.slice(0, 12)), DELTA(ctx.token.slice(12)), call);
      expect(addNote.mock.calls).toEqual([['run-1', 'Read [redacted]']]);
      ctx.feed(DELTA('Before HTTP'));
      ctx.tokens.flushNote('run-1');
      ctx.feed(call, DELTA('Finished'), RESULT_OK);
      finishWith()(ctx);
    },
  });
  expect(stateOf(await s.execute(request()).done)).toBe('done');
  expect(addNote.mock.calls).toEqual([['run-1', 'Read [redacted]'], ['run-1', 'Before HTTP'], ['run-1', 'Finished']]);
});

it('запуск под общей песочницей: токен отозван на выходе CLI, а не когда закрылись трубы', async () => {
  const issued: string[] = [];
  const real = createRunTokens(() => 7);
  const tokens: RunTokens = { ...real, issue: (...args) => { const token = real.issue(...args); issued.push(token); return token; } };
  let afterExit: unknown = 'not asked';
  const execute = createRunExecutor({
    home,
    providers: async () => ({ qwen: PROVIDERS.qwen }),
    ready: async () => null,
    version: async () => '9.0.0',
    launchEnv: async () => ({ PATH: '/usr/bin' }),
    binary: async (command) => `/bin/${command}`,
    tokens,
    endpointUrl: () => 'http://127.0.0.1:9/agent-run',
    shared: {
      admit: async () => null,
      reap: async () => ({ ok: true, killed: 0, left: 0 }),
      prepare: async (input) => ({
        command: '/usr/bin/sandbox-exec', args: [], env: {}, cwd: input.clonePath, runService: 'dev.parley.own.test', attempt: path.dirname(input.clonePath),
        state: path.join(path.dirname(input.clonePath), 'state'), proxy: { port: 1, refusals: () => [], close: async () => {} }, finish: async () => null,
      }),
    },
    // CLI вышел, а трубы ещё открыты: `done` не приходит, пока их держит потомок.
    run: ((spec: TurnSpec): TurnHandle => ({
      pid: 4242,
      cancel: () => {},
      done: Promise.resolve().then(() => {
        spec.exit?.(0, null);
        afterExit = tokens.admissionOf(issued[0]!);
        return { ok: true } as TurnEnd;
      }),
    })) as unknown as NonNullable<RunExecutorDeps['run']>,
  });
  await execute(request({ provider: 'qwen' })).done;
  expect(issued).toHaveLength(1);
  expect(afterExit).toBeNull();
});

describe('вход вырезается раньше обрезки текста', () => {
  it('«последние слова»: хвост, начавшийся посередине токена, его остаток не оставляет', async () => {
    let token = '';
    const s = setup({ during(ctx) { token = ctx.token; ctx.feed(INIT, DELTA(`${ctx.token}${'x'.repeat(470)}`), RESULT_OK); } });
    const result = await s.execute(request()).done;
    expect(stateOf(result)).toBe('failed:no-result');
    expect(result.end.summary).not.toContain(token.slice(-20));
  });

  it('длинная ошибка CLI: обрезка посередине токена не оставляет его начала', async () => {
    let token = '';
    const s = setup({ end: null, during(ctx) { token = ctx.token; ctx.resolve({ ok: false, kind: 'start', message: `${'y'.repeat(480)}${ctx.token}` }); } });
    const result = await s.execute(request()).done;
    expect(stateOf(result)).toBe('failed:start');
    expect(result.end.summary).not.toContain(token.slice(0, 16));
  });
});

describe('исполнитель запуска: шаги 1–2 не запускают процесс', () => {
  it('агента нет — agent-missing', async () => {
    const s = setup();
    const result = await s.execute(request({ agent: 'nobody' })).done;
    expect(stateOf(result)).toBe('failed:agent-missing');
    expect(result.agentHash).toBeNull();
    expect(s.run).not.toHaveBeenCalled();
    expect(s.issued).toEqual([]);
  });

  it('агент неверный — agent-invalid', async () => {
    await writeFile(path.join(home, 'agents', 'broken.md'), 'no frontmatter here');
    const s = setup();
    const result = await s.execute(request({ agent: 'broken' })).done;
    expect(stateOf(result)).toBe('failed:agent-invalid');
    expect(s.run).not.toHaveBeenCalled();
    expect(s.issued).toEqual([]);
  });

  it('хеш не совпал — agent-changed; хеш null («Run now») не сверяется', async () => {
    const s = setup();
    const changed = await s.execute(request({ expectedHash: 'deadbeef' })).done;
    expect(stateOf(changed)).toBe('failed:agent-changed');
    expect(changed.agentHash).toMatch(/^[0-9a-f]{64}$/);
    expect(s.run).not.toHaveBeenCalled();
    const match = await s.execute(request({ expectedHash: changed.agentHash })).done;
    expect(stateOf(match)).not.toBe('failed:agent-changed');
    const manual = await s.execute(request({ runId: 'run-2', expectedHash: null })).done;
    expect(stateOf(manual)).not.toBe('failed:agent-changed');
  });

  it('провайдера нет, команда чужая, семейство не допущено, ready отказал — provider-not-ready', async () => {
    const custom = { ...entry, runner: { ...entry.runner, command: 'evil-claude' } } as ProviderEntry;
    const cases: Array<[Options, string]> = [
      [{ deps: { providers: async () => ({}) } }, 'Unknown provider'],
      [{ provider: custom }, "can't run agents"],
      [{ provider: PROVIDERS.codex as unknown as ProviderEntry }, "can't run agents"],
      [{ deps: { ready: async () => 'Claude CLI 2.0.0 is older than 2.1.337' } }, 'older than 2.1.337'],
    ];
    for (const [options, text] of cases) {
      const s = setup(options);
      const result = await s.execute(request()).done;
      expect(stateOf(result)).toBe('failed:provider-not-ready');
      expect(result.end.summary).toContain(text);
      expect(s.run).not.toHaveBeenCalled();
      expect(s.issued).toEqual([]);
    }
  });

  it('id провайдера из прототипа объекта (constructor, __proto__, toString) — неизвестный провайдер, процесса и токена нет', async () => {
    for (const provider of ['constructor', '__proto__', 'toString']) {
      const s = setup();
      const result = await s.execute(request({ provider })).done;
      expect(stateOf(result)).toBe('failed:provider-not-ready');
      expect(result.end.summary).toBe(`Unknown provider ${provider}.`);
      expect(s.run).not.toHaveBeenCalled();
      expect(s.issued).toEqual([]);
      await expectClean(s);
    }
  });

  it('адреса маршрута нет — start; значение с дефисом и неверный id — start', async () => {
    for (const [options, req] of [
      [{ deps: { endpointUrl: () => null } }, request()],
      [{}, request({ model: '--evil' })],
      [{}, request({ runId: '../escape' })],
    ] as Array<[Options, RunRequest]>) {
      const s = setup(options);
      const result = await s.execute(req).done;
      expect(stateOf(result)).toBe('failed:start');
      expect(s.run).not.toHaveBeenCalled();
      expect(s.issued).toEqual([]);
    }
  });
});

describe('исполнитель запуска: версию CLI держит сам исполнитель', () => {
  const older = `${MAJOR}.${MINOR}.${PATCH - 1}`;
  const newer = `${MAJOR}.${MINOR}.${PATCH + 1}`;

  it('версия неизвестна (null) — provider-not-ready с названием причины; ready «всё хорошо» этого не обходит', async () => {
    const version = vi.fn(async () => null);
    const s = setup({ deps: { ready: async () => null, version } });
    const result = await s.execute(request()).done;
    expect(stateOf(result)).toBe('failed:provider-not-ready');
    expect(result.end.summary).toBe(`${agentRunBlockText(entry, 'version-unknown')} (version-unknown)`);
    expect(version).toHaveBeenCalledWith(entry.runner.command);
    expect(s.run).not.toHaveBeenCalled();
    expect(s.issued).toEqual([]);
    await expectClean(s);
  });

  it('версия старше минимума — provider-not-ready, процесса и токена нет', async () => {
    const s = setup({ deps: { version: async () => older } });
    const result = await s.execute(request()).done;
    expect(stateOf(result)).toBe('failed:provider-not-ready');
    expect(result.end.summary).toBe(`${agentRunBlockText(entry, 'version-old')} (version-old)`);
    expect(result.end.summary).toContain(MIN_VERSION);
    expect(s.run).not.toHaveBeenCalled();
    expect(s.issued).toEqual([]);
    await expectClean(s);
  });

  it('минимум и версия новее — запуск идёт', async () => {
    for (const version of [MIN_VERSION, newer, `${MAJOR + 1}.0.0`]) {
      const s = setup({ deps: { version: async () => version } });
      expect(stateOf(await s.execute(request()).done)).toBe('failed:no-result');
      expect(s.run).toHaveBeenCalledTimes(1);
      expect(s.issued).toHaveLength(1);
    }
  });

  it('ready отказал — версию не спрашивают; версия спрашивается после ready и до адреса маршрута и токена', async () => {
    const refused = vi.fn(async () => null);
    const first = setup({ deps: { ready: async () => 'Sign in first', version: refused } });
    expect(stateOf(await first.execute(request()).done)).toBe('failed:provider-not-ready');
    expect(refused).not.toHaveBeenCalled();
    // версия старая и адреса маршрута нет: отказ по версии приходит раньше, чем «Parley is still starting»
    const endpointUrl = vi.fn(() => null);
    const second = setup({ deps: { version: async () => older, endpointUrl } });
    expect(stateOf(await second.execute(request()).done)).toBe('failed:provider-not-ready');
    expect(endpointUrl).not.toHaveBeenCalled();
  });
});

describe('исполнитель запуска: допуск, папки, аргументы, окружение', () => {
  it('использует имя, инструкции и инструменты из снимка черновика без файла агента', async () => {
    await rm(path.join(home, 'agents', 'reviewer.md'));
    const draft = { ...AGENT, name: 'Trial reviewer', instructions: 'Inspect only the README.', tools: [] };
    const task = 'Check the docs';
    let admission: unknown;
    const s = setup({ during: (ctx) => {
      admission = ctx.tokens.admissionOf(ctx.token);
      ctx.tokens.recordFinish('run-1', { outcome: 'done', summary: 'Draft checked.' });
    } });
    const result = await s.execute(request({ agent: '~draft', draftText: agentFileText(draft), task })).done;
    expect(result.end.state).toBe('done');
    const tools = runToolNames(draft.tools);
    const expected = agentRunCommand(entry, {
      prompt: `Task: ${task}`,
      mcpConfig: path.join(runDir(), 'mcp.json'),
      systemPrompt: agentRunPrompt({ ...draft, task, project: '/work/app', tools }),
    })!;
    expect(s.specs[0]?.args).toEqual(expected.args);
    expect(admission).toMatchObject({ agent: '~draft', tools });
    expect((await readdir(path.join(home, 'agents'))).filter((file) => file.endsWith('.md'))).toEqual([]);
  });

  it('допуск — имена инструментов групп агента и finish; токен из mcp.json действует во время запуска', async () => {
    let seen: unknown = null;
    const s = setup({ during: (ctx) => { seen = ctx.tokens.admissionOf(ctx.token); }, end: { ok: true } });
    await s.execute(request()).done;
    expect(seen).toEqual({ runId: 'run-1', agent: 'reviewer', projectPath: '/work/app', tools: runToolNames((await storedAgent()).tools) });
    expect((seen as { tools: string[] }).tools).toContain('finish');
    expect(Object.isFrozen(seen)).toBe(true);
  });

  it('mcp.json 0600 в папке 0700, рабочая папка 0700; после конца папки запуска нет', async () => {
    const modes: Record<string, number> = {};
    const s = setup({
      during: (ctx) => {
        const at = ctx.spec.args.indexOf('--mcp-config');
        const file = ctx.spec.args[at + 1] as string;
        expect(file).toBe(path.join(runDir(), 'mcp.json'));
        modes.file = statSync(file).mode & 0o777;
        modes.dir = statSync(runDir()).mode & 0o777;
        modes.work = statSync(ctx.spec.cwd).mode & 0o777;
      },
    });
    const result = await s.execute(request()).done;
    expect(modes).toEqual({ file: 0o600, dir: 0o700, work: 0o700 });
    expect(await readdir(path.join(home, 'agents', 'runs'))).toEqual([]);
    expect(s.specs[0]!.cwd).toBe(path.join(home, 'agents', 'workdir'));
    expect(stateOf(result)).toBe('failed:no-result');
  });

  it('условие 1 и 5: аргументы — ровно agentRunCommand; {prompt} — «Task: » и текст, ведущий дефис задания не флаг', async () => {
    const task = '--do-things';
    const agent = await storedAgent();
    const s = setup();
    await s.execute(request({ task, model: 'haiku' })).done;
    const expected = agentRunCommand(entry, {
      prompt: `Task: ${task}`,
      model: 'haiku',
      mcpConfig: path.join(runDir(), 'mcp.json'),
      systemPrompt: agentRunPrompt({ name: agent.name, instructions: agent.instructions, task, project: '/work/app', tools: runToolNames(agent.tools) }),
    })!;
    expect(s.specs[0]!.args).toEqual(expected.args);
    expect(s.specs[0]!.command).toBe(`/bin/${expected.command}`);
    expect(s.specs[0]!.args[s.specs[0]!.args.indexOf('-p') + 1]).toBe(`Task: ${task}`);
    // без модели флаг `--model` уходит вместе со значением
    const bare = setup();
    await bare.execute(request()).done;
    expect(bare.specs[0]!.args).not.toContain('--model');
  });

  it('условие 2: переменные сессии не доходят до процесса ни из launchEnv, ни из окружения хоста', async () => {
    vi.stubEnv('CLAUDE_CODE_ENTRYPOINT', 'cli');
    // старый префикс HARNAS_ тоже не доходит до процесса: и из launchEnv, и из окружения хоста
    vi.stubEnv('HARNAS_SESSION_ID', 's-old');
    const dirty = {
      PATH: '/usr/bin', KEEP_ME: '1', CLAUDECODE: '1', CLAUDE_CODE_SSE_PORT: '5', CLAUDE_EFFORT: 'high', CLAUDE_PID: '9',
      PARLEY_HOME: '/h', PARLEY_SESSION_ID: 's-1', HARNAS_HOME: '/old', HARNAS_SESSION_ID: 's-old', HARNAS_ASSISTANT_URL: 'http://127.0.0.1:1',
    };
    const s = setup({ deps: { launchEnv: async () => dirty } });
    await s.execute(request()).done;
    const env = s.specs[0]!.env;
    expect(Object.keys(env).filter((name) => AGENT_RUN_ENV_DROP.test(name))).toEqual([]);
    expect(env).toEqual({ PATH: '/usr/bin', KEEP_ME: '1' });
  });

  it('условие 3: у рабочей папки и у предков нет .git — иначе start без запуска процесса', async () => {
    await writeFile(path.join(await realpath(home), '.git'), 'gitdir: elsewhere');
    const above = setup();
    const result = await above.execute(request()).done;
    expect(stateOf(result)).toBe('failed:start');
    expect(result.end.summary).toContain('git repository');
    expect(above.run).not.toHaveBeenCalled();
    await expectClean(above);
    await rm(path.join(home, '.git'));
    await mkdir(path.join(home, 'agents', 'workdir', '.git'), { recursive: true });
    const inside = setup();
    expect(stateOf(await inside.execute(request()).done)).toBe('failed:start');
    expect(inside.run).not.toHaveBeenCalled();
    await rm(path.join(home, 'agents', 'workdir', '.git'), { recursive: true });
    const clean = setup();
    expect(stateOf(await clean.execute(request()).done)).toBe('failed:no-result');
    expect(clean.run).toHaveBeenCalledTimes(1);
  });
});

describe('исполнитель запуска: поток и сторож', () => {
  it('условие 4: событие модели раньше стартового — отмена с tool-escape', async () => {
    const s = setup({ end: null, during: (ctx) => ctx.feed(DELTA('hello'), INIT) });
    const result = await s.execute(request()).done;
    expect(stateOf(result)).toBe('failed:tool-escape');
    expect(s.cancel).toHaveBeenCalled();
    await expectClean(s);
  });

  it('условие 4: стартовое событие без списка tools стартом не считается', async () => {
    const bare = { type: INIT.type, subtype: INIT.subtype, session_id: INIT.session_id, mcp_servers: INIT.mcp_servers };
    const s = setup({ end: null, during: (ctx) => ctx.feed(bare, DELTA('hello')) });
    expect(stateOf(await s.execute(request()).done)).toBe('failed:tool-escape');
  });

  it('стартовое событие вперёд — запуск идёт; строки до него без событий модели допустимы', async () => {
    const s = setup({
      during: (ctx) => {
        ctx.feed({ type: 'system', subtype: 'status' }, INIT, DELTA('thinking'), RESULT_OK);
        finishWith('done', 'Reviewed.')(ctx);
      },
    });
    const result = await s.execute(request()).done;
    expect(result.end).toEqual({ state: 'done', summary: 'Reviewed.' });
    expect(s.cancel).not.toHaveBeenCalled();
  });

  it('событие хука до стартового — отмена с tool-escape, в итоге имя хука (без hook_name — просто hook)', async () => {
    const named = setup({ end: null, during: (ctx) => ctx.feed({ type: 'system', subtype: 'hook_started', hook_name: 'SessionStart:startup' }, INIT) });
    const result = await named.execute(request()).done;
    expect(stateOf(result)).toBe('failed:tool-escape');
    expect(result.end.summary).toContain('hook:SessionStart:startup');
    expect(named.cancel).toHaveBeenCalled();
    await expectClean(named);
    const bare = setup({ end: null, during: (ctx) => ctx.feed({ type: 'system', subtype: 'hook_response' }, INIT) });
    const bareResult = await bare.execute(request()).done;
    expect(stateOf(bareResult)).toBe('failed:tool-escape');
    expect(bareResult.end.summary).toContain('hook');
    expect(bareResult.end.summary).not.toContain('hook:');
    expect(bare.cancel).toHaveBeenCalled();
    await expectClean(bare);
  });

  it('чужой инструмент в потоке отменяет запуск сразу: tool-escape, дальнейший поток не читается', async () => {
    const texts: string[] = [];
    const s = setup({
      end: null,
      during: (ctx) => {
        ctx.feed(INIT, FOREIGN);
        // после тревоги строки разбор не проходят
        const after = ctx.spec.parse(JSON.stringify(DELTA('late')));
        texts.push(...after.map((event) => event.type));
      },
    });
    const result = await s.execute(request()).done;
    expect(stateOf(result)).toBe('failed:tool-escape');
    expect(result.end.summary).toContain('Bash');
    expect(s.cancel).toHaveBeenCalled();
    expect(texts).toEqual([]);
    await expectClean(s);
  });

  it('чужой сервер MCP в стартовом событии — tool-escape', async () => {
    const s = setup({ end: null, during: (ctx) => ctx.feed({ ...INIT, mcp_servers: [{ name: 'parley-agent' }, { name: 'stranger' }] }) });
    expect(stateOf(await s.execute(request()).done)).toBe('failed:tool-escape');
  });

  it('тревога сильнее записанного finish: запуск не доказан, итог не «done»', async () => {
    const s = setup({ end: null, during: (ctx) => { ctx.feed(INIT); finishWith()(ctx); ctx.feed(FOREIGN); } });
    expect(stateOf(await s.execute(request()).done)).toBe('failed:tool-escape');
  });

  it('предел ходов CLI без finish — turn-limit; записанный finish важнее', async () => {
    const limited = setup({ end: { ok: false, kind: 'other', message: 'max turns' }, during: (ctx) => ctx.feed(INIT, MAX_TURNS) });
    expect(stateOf(await limited.execute(request()).done)).toBe('failed:turn-limit');
    const finished = setup({ end: { ok: false, kind: 'other', message: 'max turns' }, during: (ctx) => { ctx.feed(INIT, MAX_TURNS); finishWith('nothing', 'Nothing to do.')(ctx); } });
    expect((await finished.execute(request()).done).end).toEqual({ state: 'nothing', summary: 'Nothing to do.' });
  });

  it('id сессии провайдера, расход, вызовы и pid сохранены; started получил pid', async () => {
    const s = setup({
      during: (ctx) => {
        ctx.feed(INIT, DELTA('ok'), RESULT_OK);
        // как маршрут: счётчик ведёт reserve, recordTool дописывает только ссылку
        ctx.tokens.reserve('run-1');
        ctx.tokens.recordTool('run-1', 'read_file', true);
        ctx.tokens.reserve('run-1');
        ctx.tokens.recordTool('run-1', 'git_log', false);
        ctx.tokens.recordFinish('run-1', { outcome: 'done', summary: 'Done.' });
      },
    });
    const result = await s.execute(request()).done;
    expect(result).toEqual({
      end: { state: 'done', summary: 'Done.' },
      agentHash: result.agentHash,
      calls: 2,
      toolRefs: [{ tool: 'read_file', ok: true, at: 7 }, { tool: 'git_log', ok: false, at: 7 }],
      usage: { inputTokens: 10, outputTokens: 20, costUsd: 0.5 },
      providerSessionId: 'sid-1',
    });
    expect(s.started).toHaveBeenCalledWith('run-1', 4242);
  });

  it('pid не задан у ручки — started получает null', async () => {
    const s = setup({ noPid: true });
    await s.execute(request()).done;
    expect(s.started).toHaveBeenCalledWith('run-1', null);
  });
});

describe('исполнитель запуска: итоги', () => {
  it('finish во время запуска даёт исход из записи хоста: done, nothing, needs_human', async () => {
    for (const outcome of ['done', 'nothing', 'needs_human'] as const) {
      const s = setup({ during: finishWith(outcome, `Result ${outcome}.`) });
      expect((await s.execute(request()).done).end).toEqual({ state: outcome, summary: `Result ${outcome}.` });
      await expectClean(s);
    }
  });

  it('finish, записанный до сбоя процесса, важнее сбоя: код выхода, limit, предел времени, отмена', async () => {
    for (const end of [
      { ok: false, kind: 'other', message: 'exit 1' },
      { ok: false, kind: 'limit', message: 'limit' },
      { ok: false, kind: 'timeout', message: 'slow' },
      { ok: false, kind: 'cancelled', message: 'cancelled' },
    ] as TurnEnd[]) {
      const s = setup({ end, during: finishWith('done', 'Finished first.') });
      expect((await s.execute(request()).done).end).toEqual({ state: 'done', summary: 'Finished first.' });
    }
  });

  it('текст модели не итог: процесс кончился без finish — no-result с хвостом текста до 500 знаков', async () => {
    const long = `${'a'.repeat(900)}THE END`;
    const s = setup({ during: (ctx) => ctx.feed(INIT, DELTA(long), RESULT_OK) });
    const result = await s.execute(request()).done;
    expect(stateOf(result)).toBe('failed:no-result');
    expect(result.end.summary).toContain('THE END');
    expect(result.end.summary.length).toBeLessThan(700);
    expect(result.end.summary).not.toContain('a'.repeat(600));
    const crashed = setup({ end: { ok: false, kind: 'other', message: 'the CLI exited with code 1' }, during: (ctx) => ctx.feed(INIT, DELTA('partial')) });
    const crash = await crashed.execute(request()).done;
    expect(stateOf(crash)).toBe('failed:no-result');
    expect(crash.end.summary).toContain('partial');
  });

  it('ошибка в потоке CLI без finish — other с текстом ошибки', async () => {
    const s = setup({
      end: { ok: false, kind: 'other', message: 'bad' },
      during: (ctx) => ctx.feed(INIT, { type: 'result', subtype: 'success', is_error: true, result: 'Invalid model' }),
    });
    const result = await s.execute(request()).done;
    expect(stateOf(result)).toBe('failed:other');
    expect(result.end.summary).toContain('Invalid model');
  });

  it('сбой с лимитом — limit; сбой старта — start; собственный таймер хода — timeout', async () => {
    const cases: Array<[TurnEnd, string]> = [
      [{ ok: false, kind: 'limit', message: 'You hit your limit' }, 'failed:limit'],
      [{ ok: false, kind: 'start', message: 'spawn ENOENT' }, 'failed:start'],
      [{ ok: false, kind: 'timeout', message: 'no answer in 600 s' }, 'failed:timeout'],
    ];
    for (const [end, state] of cases) {
      const s = setup({ end });
      expect(stateOf(await s.execute(request()).done)).toBe(state);
      await expectClean(s);
    }
  });

  it('отмена снаружи — interrupted; токен отозван сразу, поздний finish не записывается', async () => {
    const s = setup({ end: null });
    const handle = s.execute(request());
    await vi.waitFor(() => expect(s.run).toHaveBeenCalled());
    const token = s.issued[0]!;
    handle.cancel();
    expect(s.tokens.admissionOf(token)).toBeNull();
    expect(s.tokens.recordFinish('run-1', { outcome: 'done', summary: 'late' })).toBe(false);
    const result = await handle.done;
    expect(result.end.state).toBe('interrupted');
    expect(s.cancel).toHaveBeenCalled();
    await expectClean(s);
  });

  it('отмена до старта процесса — interrupted, процесс не запускается, токен не выдавался', async () => {
    // Порядок подготовки: бинарь и окружение — до токена, поэтому на зависшем `launchEnv` токена ещё нет.
    let release: (value: NodeJS.ProcessEnv) => void = () => {};
    const gate = new Promise<NodeJS.ProcessEnv>((resolve) => { release = resolve; });
    const entered = vi.fn();
    const s = setup({ deps: { launchEnv: () => { entered(); return gate; } } });
    const handle = s.execute(request());
    await vi.waitFor(() => expect(entered).toHaveBeenCalled());
    expect(s.issued).toEqual([]);
    handle.cancel();
    release({});
    expect((await handle.done).end.state).toBe('interrupted');
    expect(s.run).not.toHaveBeenCalled();
    expect(s.issued).toEqual([]);
    await expectClean(s);
  });
});

describe('исполнитель запуска: настенные часы и таймеры', () => {
  it('предел минут по часам: таймер почти не шёл, а часы ушли вперёд — запуск отменяется как timeout', async () => {
    vi.useFakeTimers();
    let clock = 1_000_000;
    const s = setup({ end: null, deps: { now: () => clock } });
    const handle = s.execute(request({ maxMinutes: 5 }));
    await vi.waitFor(() => expect(s.run).toHaveBeenCalled());
    // Ноутбук проспал 6 минут: сработал один шаг проверки, а таймер хода не дожил.
    clock += 6 * 60_000;
    await vi.advanceTimersByTimeAsync(RUN_WATCH_MS);
    const result = await handle.done;
    expect(stateOf(result)).toBe('failed:timeout');
    expect(result.end.summary).toContain('5 minutes');
    expect(s.cancel).toHaveBeenCalled();
    expect(s.specs[0]!.timeoutMs).toBe(5 * 60_000);
  });

  it('пока часы в пределе, проверка ничего не отменяет; maxMinutes не число — по умолчанию', async () => {
    vi.useFakeTimers();
    let clock = 1_000_000;
    const s = setup({ end: null, deps: { now: () => clock } });
    const handle = s.execute(request({ maxMinutes: Number.NaN }));
    await vi.waitFor(() => expect(s.run).toHaveBeenCalled());
    expect(s.specs[0]!.timeoutMs).toBe(RUN_MINUTES_DEFAULT * 60_000);
    clock += 60_000;
    await vi.advanceTimersByTimeAsync(RUN_WATCH_MS * 2);
    expect(s.cancel).not.toHaveBeenCalled();
    s.resolve({ ok: true });
    await handle.done;
  });

  it('таймер проверки: unref(), снимается в finally при любом конце', async () => {
    const spy = vi.spyOn(globalThis, 'setInterval');
    const s = setup({ end: null });
    const handle = s.execute(request());
    await vi.waitFor(() => expect(spy.mock.calls.some((call) => call[1] === RUN_WATCH_MS)).toBe(true));
    const timer = spy.mock.results[spy.mock.calls.findIndex((call) => call[1] === RUN_WATCH_MS)]!.value as NodeJS.Timeout;
    expect(timer.hasRef()).toBe(false);
    s.resolve({ ok: true });
    await handle.done;
  });

  it('таймеры сняты после успеха, сбоя и исключения', async () => {
    vi.useFakeTimers();
    for (const options of [{ during: finishWith() }, { end: { ok: false, kind: 'other', message: 'x' } as TurnEnd }]) {
      const s = setup(options);
      await s.execute(request()).done;
      expect(vi.getTimerCount()).toBe(0);
    }
  });
});

describe('исполнитель запуска: уборка при любом выходе', () => {
  it('успех: токен отозван, записи забраны, папки запуска нет, токена нет в итоге, аргументах и журнале', async () => {
    const s = setup({ during: finishWith('done', 'Fine.') });
    const result = await s.execute(request()).done;
    expect(result.end.state).toBe('done');
    await expectClean(s);
    const secret = s.issued[0]!;
    expect(JSON.stringify(result)).not.toContain(secret);
    expect(s.specs[0]!.args.join(' ')).not.toContain(secret);
    expect(s.logs.join('\n')).not.toContain(secret);
  });

  it('сбой: то же, и токен вырезается из текста, если CLI повторил его в ошибке', async () => {
    const s = setup({
      end: { ok: false, kind: 'other', message: 'x' },
      during: (ctx) => ctx.feed(INIT, { type: 'result', subtype: 'success', is_error: true, result: `auth failed for ${ctx.token}` }),
    });
    const result = await s.execute(request()).done;
    expect(stateOf(result)).toBe('failed:other');
    expect(JSON.stringify(result)).not.toContain(s.issued[0]!);
    expect(result.end.summary).toContain('[redacted]');
    await expectClean(s);
  });

  // Каждый случай — отдельный тест со своим чистым домом (`beforeEach`): сбойный запуск оставляет `agents/runs` пустой папкой.
  it('launchEnv бросает исключение: start, процесс не запущен, токена не было, папка запуска удалена', async () => {
    const s = setup({ deps: { launchEnv: async () => { throw new Error('keychain is locked'); } } });
    const result = await s.execute(request()).done;
    expect(stateOf(result)).toBe('failed:start');
    expect(result.end.summary).toContain('keychain is locked');
    expect(s.run).not.toHaveBeenCalled();
    // окружение строится до токена: токен на этом сбое не выдавался
    expect(s.issued).toEqual([]);
    await expectClean(s);
  });

  it('binary бросает исключение: start, процесс не запущен, токена не было, папка запуска удалена', async () => {
    const s = setup({ deps: { binary: async () => { throw new Error('claude is not installed'); } } });
    const result = await s.execute(request()).done;
    expect(stateOf(result)).toBe('failed:start');
    expect(result.end.summary).toContain('claude is not installed');
    expect(s.run).not.toHaveBeenCalled();
    expect(s.issued).toEqual([]);
    await expectClean(s);
  });

  it('папку запуска создать нельзя (на месте agents/runs лежит файл): start, токена не было, процесса нет, следов нет', async () => {
    // Бросает `mkdir(<дом>/agents/runs, { recursive: true })` в `privateDir`: путь занят обычным файлом (EEXIST).
    // Папки создаются до токена, поэтому токен на этом сбое не выдавался; рабочую папку после сбоя никто не создаёт.
    const blocker = path.join(home, 'agents', 'runs');
    await writeFile(blocker, 'not a folder');
    const s = setup();
    const result = await s.execute(request()).done;
    expect(stateOf(result)).toBe('failed:start');
    expect(s.run).not.toHaveBeenCalled();
    expect(s.started).not.toHaveBeenCalled();
    expect(s.issued).toEqual([]);
    expect(s.tokens.peek('run-1')).toEqual({ calls: 0, toolRefs: [], finish: null });
    // от запуска не осталось ничего: блокирующий файл цел, рабочую папку и папку запуска никто не создал
    expect(statSync(blocker).isFile()).toBe(true);
    expect((await readdir(path.join(home, 'agents'))).sort()).toEqual(['reviewer.md', 'runs']);
  });

  it('run бросает исключение: токен отозван, папка удалена', async () => {
    const s = setup({ deps: { run: () => { throw new Error('spawn exploded'); } } });
    const result = await s.execute(request()).done;
    expect(stateOf(result)).toBe('failed:start');
    await expectClean(s);
  });

  it('started бросает — запуск не падает, процесс жив', async () => {
    const s = setup({ deps: { started: () => { throw new Error('db is locked'); } }, during: finishWith() });
    expect((await s.execute(request()).done).end.state).toBe('done');
    expect(s.logs.join('\n')).toContain('could not record the process id');
  });

  it('отмена: токен отозван и папка удалена', async () => {
    const s = setup({ end: null });
    const handle = s.execute(request());
    await vi.waitFor(() => expect(s.run).toHaveBeenCalled());
    handle.cancel();
    await handle.done;
    await expectClean(s);
  });

  it('предел времени: токен отозван и папка удалена', async () => {
    vi.useFakeTimers();
    let clock = 0;
    const s = setup({ end: null, deps: { now: () => clock } });
    const handle = s.execute(request({ maxMinutes: 1 }));
    await vi.waitFor(() => expect(s.run).toHaveBeenCalled());
    clock += 2 * 60_000;
    await vi.advanceTimersByTimeAsync(RUN_WATCH_MS);
    expect(stateOf(await handle.done)).toBe('failed:timeout');
    await expectClean(s);
  });
});

type Hung = 'providers' | 'ready' | 'version' | 'binary' | 'launchEnv';
const HUNG: Hung[] = ['providers', 'ready', 'version', 'binary', 'launchEnv'];
/** Зависимость, которая ждёт ворота (пока их не откроют — «навсегда»); `entered` — её позвали. */
function hanging(which: Hung) {
  let release: () => void = () => {};
  const gate = new Promise<void>((resolve) => { release = resolve; });
  const entered = vi.fn();
  const deps: Record<Hung, Partial<RunExecutorDeps>> = {
    providers: { providers: async () => { entered(); await gate; return { claude: entry }; } },
    ready: { ready: async () => { entered(); await gate; return null; } },
    version: { version: async () => { entered(); await gate; return MIN_VERSION; } },
    binary: { binary: async (command) => { entered(); await gate; return `/bin/${command}`; } },
    launchEnv: { launchEnv: async () => { entered(); await gate; return { PATH: '/usr/bin' }; } },
  };
  return { deps: deps[which], entered, release };
}
/** Дать отработать всем уже готовым продолжениям (при настоящих таймерах). */
const flush = (): Promise<void> => new Promise((resolve) => setImmediate(resolve));

describe('исполнитель запуска: подготовка не висит вечно', () => {
  for (const which of HUNG) {
    it(`${which} не отвечает: отмена завершает запуск как interrupted, процесса и токена нет; поздний ответ ничего не меняет`, async () => {
      const hung = hanging(which);
      const s = setup({ deps: hung.deps });
      const handle = s.execute(request());
      await vi.waitFor(() => expect(hung.entered).toHaveBeenCalled());
      handle.cancel();
      const result = await handle.done;
      expect(result.end).toEqual({ state: 'interrupted', summary: 'The run was cancelled.' });
      expect(s.run).not.toHaveBeenCalled();
      expect(s.started).not.toHaveBeenCalled();
      expect(s.issued).toEqual([]);
      await expectClean(s);
      // зависший ответ приходит позже: процесс не стартует, токен не выдаётся, следов нет
      hung.release();
      await flush();
      expect(s.run).not.toHaveBeenCalled();
      expect(s.issued).toEqual([]);
      await expectClean(s);
    });

    it(`${which} не отвечает: часы за пределом минут — timeout, процесса и токена нет; поздний ответ ничего не меняет`, async () => {
      vi.useFakeTimers();
      let clock = 1_000_000;
      const hung = hanging(which);
      const s = setup({ deps: { ...hung.deps, now: () => clock } });
      const handle = s.execute(request({ maxMinutes: 5 }));
      await vi.waitFor(() => expect(hung.entered).toHaveBeenCalled());
      clock += 6 * 60_000;
      await vi.advanceTimersByTimeAsync(RUN_WATCH_MS);
      const result = await handle.done;
      expect(stateOf(result)).toBe('failed:timeout');
      expect(result.end.summary).toContain('5 minutes');
      expect(s.run).not.toHaveBeenCalled();
      expect(s.issued).toEqual([]);
      await expectClean(s);
      hung.release();
      await vi.advanceTimersByTimeAsync(10);
      expect(s.run).not.toHaveBeenCalled();
      expect(s.issued).toEqual([]);
      await expectClean(s);
      expect(vi.getTimerCount()).toBe(0);
    });
  }

  it('токен выдаётся после binary, launchEnv и проверки репозитория, перед записью конфига', async () => {
    const issuedAt: Record<string, number> = {};
    const s: ReturnType<typeof setup> = setup({
      deps: {
        binary: async (command) => { issuedAt.binary = s.issued.length; return `/bin/${command}`; },
        launchEnv: async () => { issuedAt.launchEnv = s.issued.length; return { PATH: '/usr/bin' }; },
      },
      during: () => { issuedAt.spawn = s.issued.length; },
    });
    await s.execute(request()).done;
    expect(issuedAt).toEqual({ binary: 0, launchEnv: 0, spawn: 1 });
  });

  it('остановка во время медленной записи конфига: запуск ждёт конец записи и только потом убирает папку, следов не остаётся', async () => {
    let open: () => void = () => {};
    slowWrite.gate = new Promise<void>((resolve) => { open = resolve; });
    const entered = vi.fn();
    slowWrite.entered = entered;
    const s = setup({ end: null });
    const handle = s.execute(request());
    let finished = false;
    void handle.done.then(() => { finished = true; });
    await vi.waitFor(() => expect(entered).toHaveBeenCalled());
    handle.cancel();
    await flush();
    // запись ещё идёт: уборка не вправе удалить папку раньше неё
    expect(finished).toBe(false);
    open();
    const result = await handle.done;
    expect(result.end).toEqual({ state: 'interrupted', summary: 'The run was cancelled.' });
    expect(s.run).not.toHaveBeenCalled();
    await expectClean(s);
    // запись закончилась до уборки, а не после: папки нет и позже
    await flush();
    await expect(stat(runDir())).rejects.toMatchObject({ code: 'ENOENT' });
    await expectClean(s);
  });

  it('отмена сразу после выдачи токена: токен отзван, конфиг не пишется, процесса нет, папка убрана', async () => {
    // Токен уже выдан, процесса ещё нет: отмена приходит синхронно из `issue`.
    let cancel: () => void = () => {};
    const real = createRunTokens(() => 7);
    const issued: string[] = [];
    const tokens: RunTokens = { ...real, issue: (...args) => { const token = real.issue(...args); issued.push(token); cancel(); return token; } };
    const s = setup({ deps: { tokens } });
    const handle = s.execute(request());
    cancel = handle.cancel;
    const result = await handle.done;
    expect(result.end.state).toBe('interrupted');
    expect(s.run).not.toHaveBeenCalled();
    expect(issued).toHaveLength(1);
    expect(real.admissionOf(issued[0]!)).toBeNull();
    expect(real.peek('run-1')).toEqual({ calls: 0, toolRefs: [], finish: null });
    expect(await readdir(path.join(home, 'agents', 'runs'))).toEqual([]);
  });
});

describe('исполнитель запуска: записанный finish не держит процесс', () => {
  it('процесс кончился сам в пределах срока — отмены нет, итог из записи, таймеров не осталось', async () => {
    vi.useFakeTimers();
    const s = setup({ end: null, during: (ctx) => { ctx.feed(INIT); finishWith('done', 'Fine.')(ctx); ctx.feed(DELTA('goodbye')); } });
    const handle = s.execute(request());
    await vi.waitFor(() => expect(s.run).toHaveBeenCalled());
    await vi.advanceTimersByTimeAsync(RUN_FINISH_GRACE_MS - 1000);
    expect(s.cancel).not.toHaveBeenCalled();
    s.resolve({ ok: true });
    expect((await handle.done).end).toEqual({ state: 'done', summary: 'Fine.' });
    await vi.advanceTimersByTimeAsync(RUN_FINISH_GRACE_MS * 2);
    expect(s.cancel).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(0);
    await expectClean(s);
  });

  it('finish записан, поток идёт дальше — после срока процесс отменяется, итог — записанный finish', async () => {
    vi.useFakeTimers();
    const s = setup({ end: null, during: (ctx) => { ctx.feed(INIT, DELTA('one')); finishWith('needs_human', 'Look at this.')(ctx); ctx.feed(DELTA('two')); } });
    const handle = s.execute(request());
    await vi.waitFor(() => expect(s.run).toHaveBeenCalled());
    await vi.advanceTimersByTimeAsync(RUN_FINISH_GRACE_MS - 1000);
    expect(s.cancel).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1000);
    const result = await handle.done;
    expect(s.cancel).toHaveBeenCalledTimes(1);
    expect(result.end).toEqual({ state: 'needs_human', summary: 'Look at this.' });
    await expectClean(s);
  });

  it('finish замечен только шагом сторожа (поток молчит) — отмена после срока, итог — записанный finish', async () => {
    vi.useFakeTimers();
    const s = setup({ end: null, during: (ctx) => ctx.feed(INIT) });
    const handle = s.execute(request());
    await vi.waitFor(() => expect(s.run).toHaveBeenCalled());
    // как маршрут: итог записан между строками потока, новых строк нет
    s.tokens.recordFinish('run-1', { outcome: 'nothing', summary: 'Nothing to do.' });
    await vi.advanceTimersByTimeAsync(RUN_WATCH_MS);
    expect(s.cancel).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(RUN_FINISH_GRACE_MS);
    const result = await handle.done;
    expect(s.cancel).toHaveBeenCalledTimes(1);
    expect(result.end).toEqual({ state: 'nothing', summary: 'Nothing to do.' });
    await expectClean(s);
  });

  it('тревога после finish внутри срока сильнее записи: tool-escape, а не done', async () => {
    vi.useFakeTimers();
    let ctx: Ctx | null = null;
    const s = setup({ end: null, during: (c) => { ctx = c; c.feed(INIT); finishWith('done', 'Fine.')(c); } });
    const handle = s.execute(request());
    await vi.waitFor(() => expect(s.run).toHaveBeenCalled());
    // первая строка после записи запускает срок; тревога приходит до его конца
    ctx!.feed(DELTA('still talking'));
    await vi.advanceTimersByTimeAsync(5000);
    ctx!.feed(FOREIGN);
    const result = await handle.done;
    expect(stateOf(result)).toBe('failed:tool-escape');
    expect(s.cancel).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(RUN_FINISH_GRACE_MS * 2);
    expect(s.cancel).toHaveBeenCalledTimes(1);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('таймер срока: unref(), снимается в finally', async () => {
    const spy = vi.spyOn(globalThis, 'setTimeout');
    const s = setup({ end: null, during: (ctx) => { ctx.feed(INIT); finishWith()(ctx); ctx.feed(DELTA('more')); } });
    const handle = s.execute(request());
    await vi.waitFor(() => expect(spy.mock.calls.some((call) => call[1] === RUN_FINISH_GRACE_MS)).toBe(true));
    const at = spy.mock.calls.findIndex((call) => call[1] === RUN_FINISH_GRACE_MS);
    const timer = spy.mock.results[at]!.value as NodeJS.Timeout;
    expect(timer.hasRef()).toBe(false);
    const clear = vi.spyOn(globalThis, 'clearTimeout');
    s.resolve({ ok: true });
    await handle.done;
    expect(clear).toHaveBeenCalledWith(timer);
  });
});
