import { chmod, mkdir, mkdtemp, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { AGENT_RUN_MIN_VERSIONS, PROVIDERS, addSession, agentRunBlock, clearSecret, createWork, customProviderEntry, loadProviders, providerReadinessError, selectableModels, updateMap, workPaths, writeClaudeToken } from '@parley/core';
import type { ProviderEntry } from '@parley/core';
import { connectRaw, hello, removeHome, tempHome, waitConnected } from '../../test/helpers.js';
import type { RawMessage, TestClient } from '../../test/helpers.js';
import type { RequestInfo } from '../context.js';
import { startHost } from '../host.js';
import type { HostOptions, RunningHost } from '../host.js';
import type { ProxyLookup } from '../own-sandbox/proxy.js';
import { hostPaths } from '../paths.js';
import { VERSION_NULL_TTL_MS } from '../providers/versions.js';
import type { ProviderVersions } from '../providers/versions.js';
import { agentRunBlockText } from '../parley-agents/run-ready.js';
import type { OwnSandboxProblem } from '../own-sandbox/run.js';
import { agentModesFor, assertOwnProvider } from '../parley-agents/agent-modes.js';
import { createProvidersList } from './providers.js';

let hosts: RunningHost[] = [];
let homes: string[] = [];
let clients: TestClient[] = [];
let extraEnv: string[] = [];

afterEach(async () => {
  for (const client of clients) client.close();
  clients = [];
  await Promise.all(hosts.map((h) => h.context.shutdown('test-cleanup').catch(() => {})));
  hosts = [];
  await Promise.all(homes.map((home) => removeHome(home)));
  homes = [];
  for (const key of extraEnv) delete process.env[key];
  extraEnv = [];
});

interface ProviderItem {
  id: string;
  label: string;
  available: boolean;
  models: Array<{ id: string; label: string; efforts?: Array<{ id: string; label: string; description?: string }> | null }> | null;
  effort: boolean;
  argsOverridden?: boolean;
  version: string | null;
  limits: { fiveHour: { usedPercent: number } | null; week: { usedPercent: number } | null; at: string } | null;
}

/**
 * Хост с подменённой пробой версий. Настоящие claude и codex не запускаются: `probeVersion`
 * — подмена, а `startHost` без неё ничего не пробует.
 */
async function boot(
  options: {
    probeVersion?: (command: string) => Promise<string | null>;
    /** Подмена пробы каталога Codex (`codex debug models`); без неё каталога нет. */
    probeCodexCatalog?: (command: string) => Promise<string | null>;
    providersJson?: unknown;
    /** Готовит дом до старта хоста: работы, файлы лимитов. */
    prepare?: (home: string) => Promise<void>;
    limits?: HostOptions['limits'];
  } = {},
): Promise<TestClient> {
  const home = await tempHome();
  homes.push(home);
  if (options.providersJson !== undefined) {
    await writeFile(path.join(home, 'providers.json'), JSON.stringify(options.providersJson), 'utf8');
  }
  await options.prepare?.(home);
  const running = await startHost({
    home,
    ...(options.probeVersion === undefined ? {} : { probeVersion: options.probeVersion }),
    ...(options.probeCodexCatalog === undefined ? {} : { probeCodexCatalog: options.probeCodexCatalog }),
    ...(options.limits === undefined ? {} : { limits: options.limits }),
  });
  hosts.push(running);
  const token = await readFile(hostPaths(home).token, 'utf8');
  const client = connectRaw(hostPaths(home).socket);
  clients.push(client);
  await waitConnected(client.socket);
  await hello(client, token);
  return client;
}

let nextId = 1;
async function list(client: TestClient): Promise<ProviderItem[]> {
  const id = nextId;
  nextId += 1;
  client.send({ id, method: 'providers.list', params: {} });
  for (;;) {
    const message: RawMessage = await client.next();
    if (message.id === id) return (message.result as { providers: ProviderItem[] }).providers;
  }
}

const byId = (providers: ProviderItem[], id: string): ProviderItem => {
  const found = providers.find((provider) => provider.id === id);
  if (found === undefined) throw new Error(`провайдера ${id} нет в ответе`);
  return found;
};

describe('providers.list: модели, усилие и версия CLI (дизайн комнат, 3.2)', () => {
  it('retries an unknown Codex version on list after the negative cache expires', async () => {
    // Часы кэша версий — `Date.now`, снятый при старте хоста: фальшивая `Date` ставится до `boot`.
    vi.useFakeTimers({ toFake: ['Date'] });
    try {
      let codexCalls = 0;
      const client = await boot({ probeVersion: async command => command === 'codex' ? (++codexCalls === 1 ? null : '0.162.0') : '2.1.300' });
      expect(byId(await list(client), 'codex').version).toBeNull();
      expect(codexCalls).toBe(1);
      vi.setSystemTime(Date.now() + VERSION_NULL_TTL_MS + 1);
      expect(byId(await list(client), 'codex').version).toBe('0.162.0');
      expect(codexCalls).toBe(2);
    } finally {
      vi.useRealTimers();
    }
  });

  it('claude, codex и glm принимают effort; GLM использует версию Claude Code', async () => {
    process.env['PARLEY_CLAUDE_BIN'] = process.execPath;
    extraEnv.push('PARLEY_CLAUDE_BIN');
    const client = await boot({
      probeVersion: async (command) => (command === 'claude' ? '2.1.276' : command === 'codex' ? '0.44.0' : null),
    });
    const providers = await list(client);

    expect(byId(providers, 'claude')).toMatchObject({ label: 'Claude', effort: true, version: '2.1.276' });
    expect(byId(providers, 'codex')).toMatchObject({ label: 'Codex', effort: true, version: '0.44.0' });
    expect(byId(providers, 'glm')).toMatchObject({ label: 'GLM', effort: true, version: '2.1.276', available: false });
    expect(byId(providers, 'glm').models?.length).toBeGreaterThan(0);
    expect(byId(providers, 'claude').family).toBe('claude');
    expect(byId(providers, 'codex').family).toBe('codex');
    expect(byId(providers, 'glm').family).toBe('claude');
    expect(typeof byId(providers, 'claude').available).toBe('boolean');
  });

  it('без пробы версий нет: null у всех — это окно и тесты, где команды не запускаются', async () => {
    const providers = await list(await boot());
    expect(providers.map((provider) => provider.id).sort()).toEqual(['claude', 'codex', 'glm', 'grok', 'kimi', 'opencode', 'qwen']);
    expect(providers.every((provider) => provider.version === null)).toBe(true);
  });

  it('проба падает — версия null, список отвечает', async () => {
    const providers = await list(
      await boot({
        probeVersion: async () => {
          throw new Error('нет такой команды');
        },
      }),
    );
    expect(providers.every((provider) => provider.version === null)).toBe(true);
  });

  it('версии кэшируются по отпечатку бинаря: GLM берёт версию Claude Code из кэша, пока бинарь тот же', async () => {
    process.env['PARLEY_CLAUDE_BIN'] = process.execPath;
    extraEnv.push('PARLEY_CLAUDE_BIN');
    const calls: string[] = [];
    const client = await boot({
      probeVersion: async (command) => {
        calls.push(command);
        return '1.0.0';
      },
    });

    await list(client);
    await list(client);
    await list(client);
    expect(calls.filter((command) => command === 'claude')).toHaveLength(1);
    expect([...new Set(calls)].sort()).toEqual(['claude', 'codex', 'grok', 'kimi', 'opencode', 'qwen']);
  });

  it('первый providers.list дожидается пробы, а не отвечает пустой версией', async () => {
    const client = await boot({
      probeVersion: async (command) => {
        await new Promise((resolve) => setTimeout(resolve, 300));
        return command === 'claude' ? '2.1.276' : null;
      },
    });
    expect(byId(await list(client), 'claude').version).toBe('2.1.276');
  });

  it('окну уходят списки реестра: claude — алиасы, codex — запасной список; порядок, подписи и уровни как в реестре', async () => {
    const providers = await list(await boot());
    /** Пары id и подпись; уровни сверяются ниже, отдельно. */
    const pairsOf = (id: string) => byId(providers, id).models?.map((model) => ({ id: model.id, label: model.label }));

    expect(pairsOf('claude')).toEqual([
      { id: 'best', label: 'Best' },
      { id: 'fable', label: 'Fable' },
      { id: 'sonnet', label: 'Sonnet' },
      { id: 'opus', label: 'Opus' },
      { id: 'haiku', label: 'Haiku' },
      { id: 'sonnet[1m]', label: 'Sonnet (1M context)' },
      { id: 'opus[1m]', label: 'Opus (1M context)' },
      { id: 'opusplan', label: 'Opus Plan' },
      { id: 'opusplan[1m]', label: 'Opus Plan (1M context)' },
    ]);
    expect(pairsOf('codex')).toEqual([
      { id: 'gpt-6.1-sol', label: 'GPT-6.1-Sol' },
      { id: 'gpt-6-astra', label: 'GPT-6-Astra' },
      { id: 'gpt-6-sol', label: 'GPT-6-Sol' },
      { id: 'gpt-6-luna', label: 'GPT-6-Luna' },
      { id: 'gpt-5.6-sol', label: 'GPT-5.6-Sol' },
      { id: 'gpt-5.6-terra', label: 'GPT-5.6-Terra' },
      { id: 'gpt-5.6-luna', label: 'GPT-5.6-Luna' },
    ]);
    // Уровни едут по проводу вместе с моделью: у Haiku их нет, у Luna нет Ultra.
    const levelsOf = (provider: string, model: string) =>
      byId(providers, provider).models?.find((option) => option.id === model)?.efforts;
    expect(levelsOf('claude', 'haiku')).toBeNull();
    expect(levelsOf('codex', 'gpt-6-luna')?.map((level) => level.id)).toEqual(['low', 'medium', 'high', 'xhigh', 'max']);
  });

  it('свой список моделей из providers.json заменяет встроенный, если шаблон запуска принимает модель', async () => {
    const providers = await list(
      await boot({
        providersJson: {
          codex: { models: [{ id: 'my-new-model', label: 'Моя новая' }] },
          // Свой провайдер без {model} в шаблоне: список окну не нужен — модель до команды не доедет.
          plain: {
            badge: 'Plain',
            command: 'plain',
            args: ['{prompt}'],
            models: [{ id: 'a', label: 'А' }],
          },
          // …а с {model} и {effort} в шаблоне провайдер их принимает.
          smart: {
            badge: 'Smart',
            command: 'smart',
            args: ['--m', '{model}', '--e', '{effort}'],
            models: [{ id: 'fast', label: 'Быстрая' }],
          },
          // Пустой список убирает встроенный: у claude списка больше нет.
          claude: { models: [] },
        },
      }),
    );

    expect(byId(providers, 'codex').models).toEqual([{ id: 'my-new-model', label: 'Моя новая' }]);
    expect(byId(providers, 'plain')).toMatchObject({ models: null, effort: false });
    expect(byId(providers, 'smart')).toMatchObject({ models: [{ id: 'fast', label: 'Быстрая' }], effort: true });
    expect(byId(providers, 'claude').models).toBeNull();
  });

  it('available: команда есть в PATH или подменена оверрайдом — как и прежде', async () => {
    const dir = await mkdtemp(path.join(tmpdir(), 'parley-providers-bin-'));
    const file = path.join(dir, 'claude-stub');
    await writeFile(file, '#!/bin/sh\n', 'utf8');
    await chmod(file, 0o755);
    process.env['PARLEY_CLAUDE_BIN'] = file;
    process.env['PARLEY_CODEX_BIN'] = path.join(dir, 'нет-такого');
    extraEnv.push('PARLEY_CLAUDE_BIN', 'PARLEY_CODEX_BIN');

    const providers = await list(await boot());
    expect(byId(providers, 'claude').available).toBe(true);
    expect(byId(providers, 'codex').available).toBe(false);
    await rm(dir, { recursive: true, force: true });
  });
});

describe('sessions.create по проводу: модель вне списка провайдера — bad_request (дизайн комнат, 3.2)', () => {
  /** `sessions.create` с несуществующим проектом: отказ по модели идёт раньше любой записи на диск. */
  async function create(client: TestClient, provider: string, model: string): Promise<RawMessage> {
    const id = nextId;
    nextId += 1;
    client.send({
      id,
      method: 'sessions.create',
      params: { projectPath: '/не/существует', workId: null, provider, label: '', task: '', parent: null, model },
    });
    for (;;) {
      const message: RawMessage = await client.next();
      if (message.id === id) return message;
    }
  }

  it('значение чужого списка и значение вне списка отвергаются, ответ называет провайдера и допустимое', async () => {
    const client = await boot();

    const wrongProvider = await create(client, 'claude', 'gpt-6-sol');
    expect(wrongProvider.error?.code).toBe('bad_request');
    expect(wrongProvider.error?.message).toContain('claude');
    expect(wrongProvider.error?.message).toContain('opusplan');
    expect((await create(client, 'codex', 'opus')).error?.code).toBe('bad_request');
  });

  it('вид значения проверяет схема раньше хоста: с дефисом впереди — bad_request и без списка провайдера', async () => {
    const client = await boot();

    expect((await create(client, 'glm', '--dangerously-skip-permissions')).error?.code).toBe('bad_request');
  });
});

describe('providers.list: лимиты подписок и событие providers.limitsChanged (спека комнат, 3.5)', () => {
  const inHour = (): number => Math.floor(Date.now() / 1000) + 3600;
  const inDay = (): number => Math.floor(Date.now() / 1000) + 86_400;
  let projects: string[] = [];

  afterEach(async () => {
    await Promise.all(projects.map((dir) => rm(dir, { recursive: true, force: true })));
    projects = [];
  });

  /** Работа с сессиями claude и glm в новом проекте; возвращает каталог работы. */
  async function prepareWork(home: string): Promise<{ workDir: string; claude: string; glm: string }> {
    const project = await mkdtemp(path.join(tmpdir(), 'parley-providers-limits-'));
    projects.push(project);
    process.env['PARLEY_HOME'] = home;
    try {
      const created = await createWork(project, { title: 'Лимиты' });
      const map = await updateMap(project, created.work.id, (draft) => {
        addSession(draft, { provider: 'claude', label: 'один', task: 'задача' });
        addSession(draft, { provider: 'glm', label: 'два', task: 'задача' });
      });
      const [claude, glm] = map.sessions.map((session) => session.id);
      return { workDir: workPaths(project, created.work.id).dir, claude: claude as string, glm: glm as string };
    } finally {
      delete process.env['PARLEY_HOME'];
    }
  }

  /** Файл строки статуса, как его пишет скрипт: { at, rateLimits }; `ageMs` — давность `at`. */
  async function putLimits(
    workDir: string,
    session: string,
    fiveHour: number,
    week: number,
    ageMs = 0,
  ): Promise<void> {
    await mkdir(path.join(workDir, 'limits'), { recursive: true });
    const file = path.join(workDir, 'limits', `${session}.json`);
    // Как скрипт строки статуса: во временный файл и `rename`. Хост перечитывает каталог лимитов, только когда сменился
    // его mtime, а запись на месте mtime каталога не меняет.
    await writeFile(
      `${file}.tmp`,
      JSON.stringify({
        at: new Date(Date.now() - ageMs).toISOString(),
        rateLimits: {
          five_hour: { used_percentage: fiveHour, resets_at: inHour() },
          seven_day: { used_percentage: week, resets_at: inDay() },
        },
      }),
    );
    await rename(`${file}.tmp`, file);
  }

  /** Ближайшее событие `name`; не пришло за пять секунд — ошибка. Ожидание одно, брошенных нет. */
  async function eventNamed(client: TestClient, name: string): Promise<RawMessage> {
    let timer: NodeJS.Timeout | undefined;
    const timeout = new Promise<never>((_resolve, reject) => {
      timer = setTimeout(() => reject(new Error(`событие ${name} не пришло за 5 с`)), 5000);
    });
    try {
      for (;;) {
        const message = await Promise.race([client.next(), timeout]);
        if (message.event === name) return message;
      }
    } finally {
      clearTimeout(timer);
    }
  }

  /** Всё, что пришло до ответа на запрос `id`, включая события. */
  async function untilResponse(client: TestClient, id: number): Promise<RawMessage[]> {
    const seen: RawMessage[] = [];
    for (;;) {
      const message = await client.next();
      seen.push(message);
      if (message.id === id) return seen;
    }
  }

  it('limits у каждого провайдера — из файлов его сессий; файл GLM (свежее) не становится лимитами Claude', async () => {
    const client = await boot({
      prepare: async (home) => {
        const work = await prepareWork(home);
        await putLimits(work.workDir, work.claude, 58, 41, 60_000);
        await putLimits(work.workDir, work.glm, 3, 1, 0);
      },
    });

    const providers = await list(client);

    expect(byId(providers, 'claude').limits).toMatchObject({
      fiveHour: { usedPercent: 58 },
      week: { usedPercent: 41 },
    });
    expect(byId(providers, 'glm').limits).toBeNull();
    // Логов Codex в песочнице нет: данных нет — null, а не отсутствие поля.
    expect(byId(providers, 'codex').limits).toBeNull();
  });

  it('файл изменился — клиент получает providers.limitsChanged; пока не менялся — событий нет', async () => {
    let paths: { workDir: string; claude: string; glm: string } | undefined;
    const client = await boot({
      limits: { intervalMs: 40 },
      prepare: async (home) => {
        paths = await prepareWork(home);
        await putLimits(paths.workDir, paths.claude, 58, 41);
      },
    });
    await list(client);

    // Опрос идёт каждые 40 мс, а файл прежний: между двумя ответами на запросы событий лимитов нет.
    await new Promise((resolve) => setTimeout(resolve, 250));
    const id = nextId;
    nextId += 1;
    client.send({ id, method: 'providers.list', params: {} });
    const quiet = await untilResponse(client, id);
    expect(quiet.filter((message) => message.event === 'providers.limitsChanged')).toEqual([]);

    const { workDir, claude } = paths as { workDir: string; claude: string };
    await putLimits(workDir, claude, 64, 41);
    const changed = await eventNamed(client, 'providers.limitsChanged');
    expect(changed.data).toMatchObject({ id: 'claude', limits: { fiveHour: { usedPercent: 64 } } });
  });
});

describe('providers.list: каталог Codex от CLI и argsOverridden (спека нормалайзера, 5.2, 5.6)', () => {
  /** Урезанный вывод `codex debug models`: модель, которой нет во встроенном списке, и одна из него. */
  const LIVE_CATALOG = JSON.stringify({
    models: [
      {
        slug: 'gpt-6.1-sol',
        display_name: 'GPT-6.1-Sol',
        visibility: 'list',
        priority: 1,
        supported_reasoning_levels: [
          { effort: 'low', description: 'Fast responses with lighter reasoning' },
          { effort: 'ultra', description: 'Maximum reasoning with automatic task delegation' },
        ],
      },
      {
        slug: 'gpt-7-nova',
        display_name: 'GPT-7-Nova',
        visibility: 'list',
        priority: 0,
        supported_reasoning_levels: [
          { effort: 'medium', description: 'Balances speed and reasoning depth for everyday tasks' },
        ],
      },
    ],
  });

  /** Проба каталога, которая отвечает, только когда тест разрешит: до того список — встроенный. */
  function gatedProbe(): {
    calls: string[];
    probe: (command: string) => Promise<string | null>;
    answer: (stdout: string | null) => void;
  } {
    const calls: string[] = [];
    let release: (stdout: string | null) => void = () => {};
    return {
      calls,
      probe: (command) => {
        calls.push(command);
        return new Promise((resolve) => {
          release = resolve;
        });
      },
      answer: (stdout) => release(stdout),
    };
  }

  /** Ближайшее `providers.changed`, прочие сообщения пропускаются; не пришло за 5 с — ошибка. */
  async function providersChanged(client: TestClient): Promise<RawMessage> {
    let timer: NodeJS.Timeout | undefined;
    const timeout = new Promise<never>((_resolve, reject) => {
      timer = setTimeout(() => reject(new Error('событие providers.changed не пришло за 5 с')), 5000);
    });
    try {
      for (;;) {
        const message = await Promise.race([client.next(), timeout]);
        if (message.event === 'providers.changed') return message;
      }
    } finally {
      clearTimeout(timer);
    }
  }

  it('сначала встроенный список; после пробы — providers.changed и каталог CLI в порядке Codex с уровнями', async () => {
    const gate = gatedProbe();
    const client = await boot({ probeCodexCatalog: gate.probe });
    expect(byId(await list(client), 'codex').models).toEqual(selectableModels(PROVIDERS.codex));

    await vi.waitFor(() => expect(gate.calls).toEqual(['codex']));
    gate.answer(LIVE_CATALOG);
    expect((await providersChanged(client)).data).toEqual({ provider: 'codex' });

    const providers = await list(client);
    expect(byId(providers, 'codex').models).toEqual([
      {
        id: 'gpt-7-nova',
        label: 'GPT-7-Nova',
        efforts: [{ id: 'medium', label: 'Medium', description: 'Balances speed and reasoning depth for everyday tasks' }],
      },
      {
        id: 'gpt-6.1-sol',
        label: 'GPT-6.1-Sol',
        efforts: [
          { id: 'low', label: 'Low', description: 'Fast responses with lighter reasoning' },
          { id: 'ultra', label: 'Ultra', description: 'Maximum reasoning with automatic task delegation' },
        ],
      },
    ]);
    // Каталог Codex — только у codex.
    expect(byId(providers, 'claude').models).toEqual(selectableModels(PROVIDERS.claude));
  });

  it('свой список codex из providers.json важнее каталога CLI', async () => {
    const gate = gatedProbe();
    const client = await boot({
      probeCodexCatalog: gate.probe,
      providersJson: { codex: { models: [{ id: 'my-codex', label: 'Мой' }] } },
    });
    await vi.waitFor(() => expect(gate.calls).toEqual(['codex']));
    gate.answer(LIVE_CATALOG);
    await providersChanged(client);

    expect(byId(await list(client), 'codex').models).toEqual([{ id: 'my-codex', label: 'Мой' }]);
  });

  it('argsOverridden: args провайдера из providers.json — окно объяснит пропавший выбор', async () => {
    const providers = await list(await boot({ providersJson: { codex: { args: ['{prompt}'] } } }));

    expect(byId(providers, 'codex')).toMatchObject({ argsOverridden: true, models: null, effort: false });
    expect(byId(providers, 'claude')).toMatchObject({ argsOverridden: false });
  });

  it('каждый providers.list просит каталог обновиться, если он устарел; ответ пробу не ждёт', async () => {
    const refreshIfStale = vi.fn();
    const handler = createProvidersList(undefined, undefined, undefined, { refreshIfStale });

    await handler({}, {} as RequestInfo);
    await handler({}, {} as RequestInfo);

    expect(refreshIfStale).toHaveBeenCalledTimes(2);
  });
});

describe('providers.list: agentRuns — автономный запуск разрешён (план агентов, 3.4)', () => {
  const MIN = AGENT_RUN_MIN_VERSIONS['claude'] as string;
  // Версия выше минимума CLI для окна, но ниже минимума для запуска агента: «старый CLI» не перекрывается готовностью.
  const OLD = '2.1.300';
  const cli = (version: string | null): ProviderVersions => ({ ready: Promise.resolve(), get: (command) => (command === 'claude' ? version : null), fresh: async (command) => (command === 'claude' ? version : null) });
  /** Команда claude найдена в PATH: готовность не зависит от машины, где идёт тест. */
  const withBinary = async (extra: Parameters<typeof boot>[0] = {}) => {
    process.env['PARLEY_CLAUDE_BIN'] = process.execPath;
    extraEnv.push('PARLEY_CLAUDE_BIN');
    await boot(extra);
  };
  const rows = async (versions: ProviderVersions, auth?: Parameters<typeof createProvidersList>[5]) => {
    const { providers } = await createProvidersList(versions, undefined, undefined, undefined, undefined, auth)({}, {} as RequestInfo);
    return providers;
  };
  const rowOf = (providers: Awaited<ReturnType<typeof rows>>, id: string) => providers.find((row) => row.id === id);

  it('поддерживаемый готовый провайдер с нужной версией — true и без причины; поле есть у каждой строки', async () => {
    await withBinary();
    const providers = await rows(cli(MIN));
    expect(providers.every((row) => typeof row.agentRuns === 'boolean')).toBe(true);
    expect(rowOf(providers, 'claude')).toMatchObject({ agentRuns: true });
    expect(rowOf(providers, 'claude')).not.toHaveProperty('agentRunsReason');
    // Причина есть ровно у тех строк, где флаг ложен.
    for (const row of providers) expect('agentRunsReason' in row, row.id).toBe(row.agentRuns === false);
  });

  it('unsupported и custom-command: false с их текстами, даже когда провайдер не готов', async () => {
    // Запись claude с чужой командой, которой нет в PATH: не готов, и всё же отвечает «custom-command».
    await withBinary({ providersJson: { claude: { command: 'my-claude-that-is-not-installed' } } });
    const providers = await rows(cli(MIN));
    const registry = await loadProviders();
    for (const id of ['opencode', 'grok']) {
      expect(rowOf(providers, id), id).toMatchObject({ agentRuns: false, agentRunsReason: agentRunBlockText(registry[id]!, 'unsupported') });
    }
    expect(agentRunBlock(registry['claude']!, null)).toBe('custom-command');
    expect(rowOf(providers, 'claude')).toMatchObject({ available: false, agentRuns: false, agentRunsReason: agentRunBlockText(registry['claude']!, 'custom-command') });
  });

  it('поддерживаемый, но не готовый: false и причина готовности как есть, раньше версии', async () => {
    await withBinary();
    // GLM без ключа: команда та же, что у claude, версия нужная — не готов только ключ.
    const providers = await rows(cli(MIN));
    const registry = await loadProviders();
    const glm = rowOf(providers, 'glm');
    expect(glm).toMatchObject({ available: false, needs: 'key', agentRuns: false });
    expect(glm?.agentRunsReason).toBe(providerReadinessError(registry['glm']!, { needs: 'key', error: null, version: MIN }));
    // Не готов и версия старая: называется готовность, а не версия.
    const oldAndNotReady = rowOf(await rows(cli(OLD)), 'glm');
    expect(oldAndNotReady?.agentRunsReason).toBe(glm?.agentRunsReason);
  });

  it('неизвестная и старая версия: false с их текстами, когда провайдер готов', async () => {
    await withBinary();
    const registry = await loadProviders();
    const old = rowOf(await rows(cli(OLD)), 'claude');
    expect(old).toMatchObject({ available: true, agentRuns: false, agentRunsReason: agentRunBlockText(registry['claude']!, 'version-old') });
    const unknown = rowOf(await rows(cli(null)), 'claude');
    expect(unknown?.agentRuns).toBe(false);
    expect(unknown?.agentRunsReason).toBeDefined();
    expect([agentRunBlockText(registry['claude']!, 'version-unknown'), providerReadinessError(registry['claude']!, { needs: 'cli', error: null, version: null })]).toContain(unknown?.agentRunsReason);
  });

  it('список отвечает, пока проверка входа ещё идёт: читает кэш и ничего не ждёт', async () => {
    process.env['PARLEY_CLAUDE_BIN'] = process.execPath;
    extraEnv.push('PARLEY_CLAUDE_BIN');
    const record = { kind: 'claude-account', id: 'custom-claude-2', label: 'Claude Code 2', link: false };
    await boot({ prepare: (home) => writeFile(path.join(home, 'custom-providers.json'), JSON.stringify({ version: 1, providers: [record] }), 'utf8') });
    // Служба входа без кэша: `status` — «не проверяли», а проверка, которую запустил бы `refresh`, не отвечает никогда.
    const refresh = vi.fn(() => new Promise<void>(() => {}));
    const auth = { status: () => null, signingIn: () => true, refresh };
    const providers = await rows(cli('2.1.306'), auth);
    const registry = await loadProviders();
    const row = rowOf(providers, 'custom-claude-2');
    expect(row).toMatchObject({ needs: 'sign-in', agentRuns: false });
    expect(row?.agentRunsReason).toBe(providerReadinessError(registry['custom-claude-2']!, { needs: 'sign-in', error: null, version: '2.1.306' }));
    expect(refresh).not.toHaveBeenCalled();
  });
});

describe('providers.list: agentModes — готовность режимов агента (задача 6.3)', () => {
  const MIN = AGENT_RUN_MIN_VERSIONS['claude'] as string;
  const cli = (version: string | null): ProviderVersions => ({ ready: Promise.resolve(), get: (command) => (command === 'claude' ? version : null), fresh: async (command) => (command === 'claude' ? version : null) });

  it('у каждой строки есть agentModes; reads совпадает с agentRuns', async () => {
    process.env['PARLEY_CLAUDE_BIN'] = process.execPath;
    process.env['PARLEY_CODEX_BIN'] = process.execPath;
    process.env['PARLEY_KIMI_BIN'] = process.execPath;
    extraEnv.push('PARLEY_CLAUDE_BIN', 'PARLEY_CODEX_BIN', 'PARLEY_KIMI_BIN');
    await boot();
    const { providers } = await createProvidersList(cli(MIN))({}, {} as RequestInfo);
    for (const row of providers) {
      expect(row.agentModes, row.id).toBeDefined();
      expect(row.agentModes?.reads.ok, row.id).toBe(row.agentRuns);
      if (row.agentRuns === false) {
        expect(row.agentModes?.reads, row.id).toEqual({ ok: false as const, reason: row.agentRunsReason });
      }
      // Версия MIN ниже минимальной для own: даже Claude отказывает; GLM допущен (12.5), но без ключа не готов; у Codex и Kimi (12.7, 12.8) версии здесь нет, у Qwen (12.9) её раньше требует обычная готовность; прочие не допущены.
      const reason = { claude: 'or newer to work in a separate copy', glm: 'requires a saved', codex: 'could not read the Codex CLI version', kimi: 'could not read the Kimi Code CLI version', qwen: 'or newer; install or update the CLI' }[row.id] ?? 'separate copy';
      expect(row.agentModes?.own, row.id).toEqual({ ok: false, reason: expect.stringContaining(reason) });
    }
  });

  it('own (задача 11.2): claude на 2.1.345, codex на 0.177.1, kimi на 2.8.1, qwen на 0.29.6 и новее, после обычной готовности; opencode — нет', async () => {
    const registry = await loadProviders();
    const claude = registry['claude']!;
    const modes = (version: string | null, ready: string | null = null) => agentModesFor(claude, { ready: async () => ready, version: () => version, sandbox: async () => null });
    expect((await modes('2.1.345')).own).toEqual({ ok: true });
    expect((await modes('2.2.0')).own).toEqual({ ok: true });
    expect((await modes('2.1.344')).own).toEqual({ ok: false, reason: 'Update the Claude CLI to 2.1.345 or newer to work in a separate copy.' });
    expect((await modes(null)).own).toEqual({ ok: false, reason: expect.stringContaining('could not read the Claude CLI version') });
    expect((await modes('2.1.345', 'Provider is not signed in')).own).toEqual({ ok: false, reason: 'Provider is not signed in' });
    const codex = (version: string) => agentModesFor(registry['codex']!, { ready: async () => null, version: () => version, sandbox: async () => null });
    expect((await codex('0.177.1')).own).toEqual({ ok: true });
    expect((await codex('0.177.0')).own).toEqual({ ok: false, reason: 'Update the Codex CLI to 0.177.1 or newer to work in a separate copy.' });
    const kimi = (version: string) => agentModesFor(registry['kimi']!, { ready: async () => null, version: () => version, sandbox: async () => null });
    expect((await kimi('2.8.1')).own).toEqual({ ok: true });
    expect((await kimi('2.8.0')).own).toEqual({ ok: false, reason: 'Update the Kimi Code CLI to 2.8.1 or newer to work in a separate copy.' });
    const qwen = (version: string) => agentModesFor(registry['qwen']!, { ready: async () => null, version: () => version, sandbox: async () => null });
    expect((await qwen('0.29.6')).own).toEqual({ ok: true });
    expect((await qwen('0.29.5')).own).toEqual({ ok: false, reason: expect.stringContaining('to 0.29.6 or newer to work in a separate copy.') });
    const opencode = await agentModesFor(registry['opencode']!, { ready: async () => 'not ready', version: () => '9.0.0', sandbox: async () => null });
    expect(opencode.own).toEqual({ ok: false, reason: expect.stringContaining('cannot work in a separate copy of the project yet') });
  });

  it('reads у Codex, Kimi и Qwen (13.3): запись, готовность, версия, затем песочница — одним вопросом на вызов', async () => {
    const registry = await loadProviders();
    const sandbox = vi.fn(async (): Promise<OwnSandboxProblem | null> => ({ kind: 'failed', reason: 'probe write-home failed' }));
    const modes = (id: string, version: string | null, ready: string | null = null, locale: 'en' | 'ru' = 'en') =>
      agentModesFor(registry[id]!, { ready: async () => ready, version: () => version, sandbox, locale });
    for (const id of ['codex', 'kimi', 'qwen']) {
      sandbox.mockClear();
      const result = await modes(id, '9.0.0');
      expect(result.reads, id).toEqual({ ok: false, reason: 'The Parley sandbox did not pass its check on this version of macOS.' });
      expect(result.own.ok, id).toBe(false);
      expect(sandbox, id).toHaveBeenCalledTimes(1);
      expect((await modes(id, '9.0.0', null, 'ru')).reads, id).toEqual({ ok: false, reason: 'Песочница Parley не прошла проверку на этой версии macOS.' });
      // Готовность и версию человек исправит сам — они названы раньше песочницы.
      expect((await modes(id, '9.0.0', 'Sign in first')).reads, id).toEqual({ ok: false, reason: 'Sign in first' });
      expect((await modes(id, '0.0.1')).reads, id).toEqual({ ok: false, reason: expect.stringContaining('to run agents without a person') });
      sandbox.mockResolvedValueOnce(null);
      expect((await modes(id, '9.0.0')).reads, id).toEqual({ ok: true });
    }
    // Claude читает без общей песочницы.
    expect((await modes('claude', '9.0.0')).reads).toEqual({ ok: true });
    expect((await modes('opencode', '9.0.0')).reads).toEqual({ ok: false, reason: 'OpenCode cannot run agents without a person yet. Choose another provider.' });
  });

  it('у Codex agentRuns и reads говорят одно и то же и при закрытой песочнице', async () => {
    process.env['PARLEY_CODEX_BIN'] = process.execPath;
    extraEnv.push('PARLEY_CODEX_BIN');
    const versions: ProviderVersions = { ready: Promise.resolve(), get: () => '9.0.0', fresh: async () => '9.0.0' };
    const sandbox = async (): Promise<OwnSandboxProblem> => ({ kind: 'failed', reason: 'probe write-home failed' });
    const { providers } = await createProvidersList(versions, undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined, sandbox)({}, {} as RequestInfo);
    const codex = providers.find(row => row.id === 'codex')!;
    expect(codex.agentRuns).toBe(false);
    expect(codex.agentRunsReason).toBe(codex.agentModes?.reads.ok === false ? codex.agentModes.reads.reason : undefined);
    expect(codex.agentModes?.session).toBeDefined();
    expect(codex).not.toHaveProperty('scheduledSession');
  });

  it('own у Claude с адресом (12.5): та же нижняя версия; адрес, который прокси не пропустит, — отказ раньше готовности', async () => {
    const registry = await loadProviders();
    const modes = (entry: ProviderEntry, version: string, locale?: 'ru') => agentModesFor(entry, { ready: async () => null, version: () => version, sandbox: async () => null, ...(locale === undefined ? {} : { locale }) });
    expect((await modes(registry['glm']!, '2.1.345')).own).toEqual({ ok: true });
    expect((await modes(registry['glm']!, '2.1.344')).own).toEqual({ ok: false, reason: expect.stringContaining('2.1.345 or newer') });
    const local = customProviderEntry({
      id: 'custom-local', label: 'Local', preset: null, baseUrl: 'http://127.0.0.1:9999', auth: 'bearer',
      models: { opus: 'm', sonnet: 'm', haiku: 'm', subagent: 'm' }, contextWindow: null, linkClaude: false,
    });
    expect((await modes(local, '9.0.0')).own).toEqual({ ok: false, reason: expect.stringContaining('its address must be https on port 443') });
    expect((await modes(local, '9.0.0', 'ru')).own).toEqual({ ok: false, reason: expect.stringContaining('нужен адрес https на порту 443') });
  });

  it('own под общей песочницей (12.10): отказ называет причину на языке окна; Claude по подписке спрашивает песочницу только с токеном (12.11)', async () => {
    const registry = await loadProviders();
    const sandbox = vi.fn(async (): Promise<OwnSandboxProblem | null> => null);
    const own = async (id: string, kind: OwnSandboxProblem['kind'], locale: 'en' | 'ru', version = '9.0.0') => {
      sandbox.mockResolvedValue({ kind, reason: 'probe write-home failed' });
      return (await agentModesFor(registry[id]!, { ready: async () => null, version: () => version, sandbox, locale })).own;
    };
    for (const id of ['glm', 'codex', 'kimi', 'qwen']) {
      expect(await own(id, 'failed', 'ru'), id).toEqual({ ok: false, reason: expect.stringContaining('Песочница Parley не прошла проверку на этой версии macOS') });
      expect(await own(id, 'failed', 'en'), id).toEqual({ ok: false, reason: expect.stringContaining('did not pass its check on this version of macOS') });
      expect(await own(id, 'checking', 'ru'), id).toEqual({ ok: false, reason: expect.stringContaining('Parley ещё проверяет свою песочницу') });
      expect(await own(id, 'unchecked', 'ru'), id).toEqual({ ok: false, reason: expect.stringContaining('Не удалось проверить песочницу') });
      expect(await own(id, 'reaper', 'ru'), id).toEqual({ ok: false, reason: expect.stringContaining('нет помощника, который останавливает процессы') });
      expect(await own(id, 'platform', 'ru'), id).toEqual({ ok: false, reason: expect.stringContaining('только на macOS') });
    }
    // Старую версию CLI человек исправит сам — она названа раньше песочницы.
    expect(await own('codex', 'failed', 'ru', '0.177.0')).toEqual({ ok: false, reason: expect.stringContaining('Обновите CLI Codex') });
    sandbox.mockClear();
    expect(await own('claude', 'failed', 'ru')).toEqual({ ok: true });
    expect(sandbox).not.toHaveBeenCalled();
    const home = await tempHome();
    const before = process.env['PARLEY_HOME'];
    process.env['PARLEY_HOME'] = home;
    try {
      await writeClaudeToken(`sk-ant-oat01-${'FAKEfake0123_-'.repeat(7)}`);
      expect(await own('claude', 'failed', 'ru')).toEqual({ ok: false, reason: expect.stringContaining('Песочница Parley не прошла проверку') });
      expect(await own('claude', 'failed', 'ru', '2.1.344')).toEqual({ ok: false, reason: expect.stringContaining('2.1.345') });
      sandbox.mockClear();
      await clearSecret('claude-token');
      expect(await own('claude', 'failed', 'ru')).toEqual({ ok: true });
      expect(sandbox).not.toHaveBeenCalled();
    } finally {
      if (before === undefined) delete process.env['PARLEY_HOME'];
      else process.env['PARLEY_HOME'] = before;
      await removeHome(home);
    }
  });

  it('assertOwnProvider (12.5): имя в частной сети — bad_request, сбой DNS — как есть, публичное — годится; claude DNS не спрашивает', async () => {
    const registry = await loadProviders();
    // Дом — пустая временная папка: настоящий вход человека тест не читает.
    const home = await mkdtemp(path.join(tmpdir(), 'own-login-'));
    const check = (lookup: ProxyLookup) => ({ home, env: {}, lookup });
    const to = (address: string) => async () => [{ address, family: 4 as const }];
    await expect(assertOwnProvider(registry['glm']!, check(to('10.0.0.5')))).rejects.toMatchObject({ code: 'bad_request', message: expect.stringContaining('private network') });
    await expect(assertOwnProvider(registry['glm']!, check(to('93.184.216.34')))).resolves.toBeUndefined();
    const down = Object.assign(new Error('getaddrinfo EAI_AGAIN'), { code: 'EAI_AGAIN' });
    await expect(assertOwnProvider(registry['glm']!, check(async () => { throw down; }))).rejects.toBe(down);
    const never = vi.fn(to('10.0.0.5'));
    await expect(assertOwnProvider(registry['claude']!, check(never))).resolves.toBeUndefined();
    expect(never).not.toHaveBeenCalled();
    await expect(assertOwnProvider(registry['kimi']!, check(never))).rejects.toMatchObject({ code: 'bad_request' });
    await rm(home, { recursive: true, force: true });
  });

  it('session: в списке Claude готов, Kimi получает подсказку для сессии', async () => {
    process.env['PARLEY_CLAUDE_BIN'] = process.execPath;
    process.env['PARLEY_KIMI_BIN'] = process.execPath;
    extraEnv.push('PARLEY_CLAUDE_BIN', 'PARLEY_KIMI_BIN');
    await boot();
    const { providers } = await createProvidersList(cli(MIN))({}, {} as RequestInfo);
    const rowOf = (id: string) => providers.find((p) => p.id === id);
    expect(rowOf('claude')?.agentModes?.session).toEqual({ ok: true });
    expect(rowOf('kimi')?.agentModes?.session).toEqual({ ok: true, hint: 'Instructions ride with every message' });
  });

  it('session: доставка роли разрешает Codex/Qwen/OpenCode/Grok/GLM и Kimi при готовности', async () => {
    const registry = await loadProviders();
    for (const id of ['claude', 'glm'] as const) {
      const entry = registry[id]!;
      const result = await agentModesFor(entry, { ready: async () => null, version: () => MIN, sandbox: async () => null });
      expect(result.reads, id).toEqual({ ok: true });
      expect(result.session, id).toEqual({ ok: true });
    }
    for (const id of ['codex', 'qwen', 'grok', 'opencode'] as const) {
      const entry = registry[id]!;
      const result = await agentModesFor(entry, { ready: async () => null, version: () => MIN, sandbox: async () => null });
      expect(result.session, id).toEqual({ ok: true });
      // Codex и Qwen читающих агентов запускают (этап 13), Grok и OpenCode — нет.
      expect(result.reads.ok, id).toBe(id === 'codex' || id === 'qwen');
    }
    const kimi = registry['kimi']!;
    const kimiResult = await agentModesFor(kimi, { ready: async () => null, version: () => MIN, sandbox: async () => null });
    expect(kimiResult.session).toEqual({ ok: true, hint: 'Instructions ride with every message' });
  });

  it('подсказка Kimi и отказ режима own приходят на языке клиента', async () => {
    const registry = await loadProviders();
    const result = await agentModesFor(registry['kimi']!, { ready: async () => null, version: () => MIN, sandbox: async () => null, locale: 'ru' });
    expect(result.session).toEqual({ ok: true, hint: 'Инструкции передаются с каждым сообщением' });
    expect(result.own).toMatchObject({ ok: false, reason: 'Обновите CLI Kimi Code до версии 2.8.1 или новее, чтобы работать в отдельной копии.' });
  });

  it('session отдаёт ok:false по обычной готовности, не доходя до роли', async () => {
    const registry = await loadProviders();
    const claude = registry['claude']!;
    const result = await agentModesFor(claude, {
      ready: async () => 'Provider is not signed in',
      version: () => MIN,
      sandbox: async () => null,
    });
    expect(result.session).toEqual({ ok: false, reason: 'Provider is not signed in' });
  });

  it('agentModesFor не бросает RoleChoiceError: причина возвращается текстом', async () => {
    const registry = await loadProviders();
    const entry = registry['claude']!;
    const result = await agentModesFor(entry, {
      ready: async () => null,
      version: () => MIN,
      sandbox: async () => null,
    });
    expect(result.reads).toEqual({ ok: true });
    expect(result.session).toEqual({ ok: true });
    expect(result.own.ok).toBe(false);
  });
});

describe('providers.list: аккаунт подписки и состояние входа (спека подписок 5.1, 5.5)', () => {
  const record = { kind: 'claude-account', id: 'custom-claude-2', label: 'Claude Code 2', link: false };
  // Версия выше минимума аккаунта: «старый CLI» не перекроет «нужен вход».
  const versions: ProviderVersions = { ready: Promise.resolve(), get: () => '2.1.306', fresh: async () => '2.1.306' };

  async function accountRows(status: boolean | null, signingIn = false) {
    process.env['PARLEY_CLAUDE_BIN'] = process.execPath;
    extraEnv.push('PARLEY_CLAUDE_BIN');
    await boot({
      prepare: (home) => writeFile(path.join(home, 'custom-providers.json'), JSON.stringify({ version: 1, providers: [record] }), 'utf8'),
    });
    const asked: string[] = [];
    const auth = { status: (id: string) => (asked.push(id), status), signingIn: () => signingIn };
    const { providers } = await createProvidersList(versions, undefined, undefined, undefined, undefined, auth)({}, {} as RequestInfo);
    return { row: providers.find((provider) => provider.id === 'custom-claude-2'), providers, asked };
  }

  it('вошёл: available, signedIn true; состояние спрашивается у аккаунта и нативного Grok', async () => {
    const { row, providers, asked } = await accountRows(true);
    expect(row).toMatchObject({
      label: 'Claude Code 2', available: true, needs: null, family: 'claude',
      custom: { kind: 'claude-account', link: false, signedIn: true, signingIn: false },
    });
    expect(row?.custom).toMatchObject({ folder: expect.stringContaining('custom-claude-2') });
    expect(providers.map((provider) => provider.id)).toEqual(['claude', 'codex', 'glm', 'qwen', 'opencode', 'grok', 'kimi', 'custom-claude-2']);
    expect(asked.sort()).toEqual(['custom-claude-2', 'grok']);
  });

  it('не вошёл: needs sign-in, available false, signedIn false', async () => {
    expect((await accountRows(false)).row).toMatchObject({ available: false, needs: 'sign-in', custom: { signedIn: false } });
  });

  it('не проверялось, вход идёт: signedIn null, signingIn true, всё ещё needs sign-in', async () => {
    expect((await accountRows(null, true)).row).toMatchObject({
      available: false, needs: 'sign-in', custom: { signedIn: null, signingIn: true },
    });
  });
});


describe('providers.list: Qwen Code sign-in hints (spec 2026-11-11, 3.6)', () => {
  it('qwen carries hints only (presence and two non-secret strings); no secret leaves the host; other rows have none', async () => {
    const qwenHome = await mkdtemp(path.join(tmpdir(), 'parley-qwen-home-'));
    homes.push(qwenHome);
    await writeFile(
      path.join(qwenHome, 'settings.json'),
      JSON.stringify({
        security: { auth: { selectedType: 'openai', apiKey: 'SECRET-SETTINGS-KEY' } },
        env: { OPENAI_API_KEY: 'SECRET-SETTINGS-ENV' },
        modelProviders: [{ apiKey: 'SECRET-PROVIDER-KEY' }],
        model: { name: 'qwen3-coder-plus' },
      }),
    );
    await writeFile(path.join(qwenHome, 'oauth_creds.json'), '{"access_token":"SECRET-OAUTH"}');
    process.env['QWEN_HOME'] = qwenHome;
    process.env['OPENAI_API_KEY'] = 'SECRET-ENV-KEY';
    extraEnv.push('QWEN_HOME', 'OPENAI_API_KEY');
    await boot({});
    const { providers } = await createProvidersList()({}, {} as RequestInfo);
    const qwen = providers.find((provider) => provider.id === 'qwen');
    expect(qwen?.qwenAuth).toEqual({ selectedType: 'openai', model: 'qwen3-coder-plus', oauthFilePresent: true, envKeyPresent: true, hint: 'configured' });
    expect(JSON.stringify(providers)).not.toContain('SECRET');
    expect(providers.filter((provider) => provider.id !== 'qwen').every((provider) => !('qwenAuth' in provider))).toBe(true);
  });
});
