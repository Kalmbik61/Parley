import { chmod, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { PROVIDERS } from '@parley/core';
import type { ProviderEntry } from '@parley/core';
import { createProvidersList } from '../methods/providers.js';
import type { HostContext, RequestInfo } from '../context.js';
import type { ExitInfo, PtyLaunch, PtyProcess } from '../pty/pty-process.js';
import { accountEntry, authCommands, createAuthService, signInEntry, supportsNativeSignIn } from './auth-service.js';
import type { AuthExec, AuthService, AuthServiceOptions, PtySpawn } from './auth-service.js';
import { startCodexCatalog } from './codex-catalog.js';
import { startQwenCatalog } from './qwen-catalog.js';
import { startOpencodeCatalog } from './opencode-catalog.js';
import { startOpencodeAuthHint } from './opencode-auth-hint.js';

const ID = 'custom-claude-2';
const OTHER = 'custom-claude-3';
const SIGNED_IN = JSON.stringify({ loggedIn: true, authMethod: 'claude.ai', email: 'me@example.com', subscriptionType: 'max', orgName: 'Secret Org' });
const SIGNED_OUT = JSON.stringify({ loggedIn: false, authMethod: 'none' });

let home = '';
const saved: Record<string, string | undefined> = {};
const ENV_KEYS = ['PARLEY_CODEX_BIN', 'PARLEY_QWEN_BIN', 'PARLEY_OPENCODE_BIN', 'CODEX_HOME', 'QWEN_HOME', 'XDG_DATA_HOME', 'OPENCODE_CONFIG_CONTENT', 'PARLEY_HOME', 'PARLEY_CLAUDE_BIN', 'ANTHROPIC_API_KEY', 'ANTHROPIC_AUTH_TOKEN', 'CLAUDE_CODE_OAUTH_TOKEN', 'CLAUDE_CONFIG_DIR', 'PARLEY_KIMI_BIN', 'PARLEY_AGENT_TOKEN', 'HARNAS_HOOK_TOKEN', 'CLAUDE_CODE_CHILD_SESSION', 'KIMI_CODE_HOME'];
let stoppers: Array<() => void> = [];

const folder = (id: string): string => path.join(home, 'providers', id);

beforeEach(async () => {
  home = await mkdtemp(path.join(tmpdir(), 'parley-auth-'));
  for (const key of ENV_KEYS) saved[key] = process.env[key];
  process.env['PARLEY_HOME'] = home;
  process.env['PARLEY_CLAUDE_BIN'] = '/stub/claude';
  // Унаследованное хостом: срезается из окружения команд.
  process.env['ANTHROPIC_API_KEY'] = 'sk-host-key';
  process.env['ANTHROPIC_AUTH_TOKEN'] = 'host-token';
  process.env['CLAUDE_CODE_OAUTH_TOKEN'] = 'host-oauth';
  process.env['CLAUDE_CONFIG_DIR'] = '/host/claude';
  await writeFile(
    path.join(home, 'custom-providers.json'),
    JSON.stringify({
      version: 1,
      providers: [
        { kind: 'claude-account', id: ID, label: 'Claude Code 2', link: false },
        { kind: 'claude-account', id: OTHER, label: 'Claude Code 3', link: false },
      ],
    }),
  );
  stoppers = [];
});

afterEach(async () => {
  for (const stop of stoppers) stop();
  for (const key of ENV_KEYS) {
    if (saved[key] === undefined) delete process.env[key];
    else process.env[key] = saved[key];
  }
  await rm(home, { recursive: true, force: true });
});

// ---------------------------------------------------------------------------------------------
// Стенд
// ---------------------------------------------------------------------------------------------

interface Event {
  event: string;
  data: unknown;
}

function fakeHost(): { host: HostContext; events: Event[]; warnings: string[]; fields: object[] } {
  const events: Event[] = [];
  const warnings: string[] = [];
  const fields: object[] = [];
  const host = {
    log: {
      info: () => {},
      warn: (message: string, data?: object) => (warnings.push(message), fields.push(data ?? {})),
      error: () => {},
    },
    broadcast: (event: string, data: unknown) => events.push({ event, data }),
  } as unknown as HostContext;
  return { host, events, warnings, fields };
}

interface FakeProcess extends PtyProcess {
  launch: PtyLaunch;
  size: { cols: number; rows: number };
  written: string[];
  resizes: Array<[number, number]>;
  kills: number;
  signals: Array<NodeJS.Signals | undefined>;
  emit(data: string): void;
  exit(info?: Partial<ExitInfo>): void;
}

/** `ignoreHup` — процесс не реагирует на SIGHUP и выходит только по SIGKILL (как зависший `claude auth login`). */
function fakeSpawn(options: { ignoreHup?: boolean } = {}): { spawn: PtySpawn; processes: FakeProcess[] } {
  const processes: FakeProcess[] = [];
  const spawn: PtySpawn = (launch, size) => {
    const dataListeners = new Set<(data: string) => void>();
    const exitListeners = new Set<(exit: ExitInfo) => void>();
    const process_: FakeProcess = {
      launch,
      size,
      pid: 4242,
      written: [],
      resizes: [],
      kills: 0,
      signals: [],
      write: (data) => void process_.written.push(data),
      resize: (cols, rows) => void process_.resizes.push([cols, rows]),
      // SIGHUP, как у настоящего node-pty: процесс завершается по сигналу, код 0.
      kill: (signal) => {
        process_.kills += 1;
        process_.signals.push(signal);
        if (signal === 'SIGKILL') process_.exit({ exitCode: 0, signal: 9 });
        else if (options.ignoreHup !== true) process_.exit({ exitCode: 0, signal: 1 });
      },
      onData: (listener) => (dataListeners.add(listener), () => dataListeners.delete(listener)),
      onExit: (listener) => (exitListeners.add(listener), () => exitListeners.delete(listener)),
      emit: (data) => dataListeners.forEach((listener) => listener(data)),
      exit: (info = {}) => exitListeners.forEach((listener) => listener({ exitCode: 0, signal: null, ...info })),
    };
    processes.push(process_);
    return process_;
  };
  return { spawn, processes };
}

type ExecCall = { command: string; args: string[]; env: NodeJS.ProcessEnv; cwd: string };

/** `exec`, отвечающий по очереди; последний ответ повторяется. */
function fakeExec(...replies: Array<{ code?: number; stdout: string } | Error>): { exec: AuthExec; calls: ExecCall[] } {
  const calls: ExecCall[] = [];
  const exec: AuthExec = async (command, args, env, cwd) => {
    calls.push({ command, args, env, cwd });
    const reply = replies[Math.min(calls.length, replies.length) - 1] ?? { stdout: SIGNED_OUT };
    if (reply instanceof Error) throw reply;
    return { code: reply.code ?? 0, stdout: reply.stdout };
  };
  return { exec, calls };
}

function boot(options: AuthServiceOptions = {}): { auth: AuthService; events: Event[]; warnings: string[]; fields: object[] } {
  const { host, events, warnings, fields } = fakeHost();
  const auth = createAuthService(host, options);
  stoppers.push(() => auth.stop());
  return { auth, events, warnings, fields };
}

const eventsOf = (events: Event[], name: string): unknown[] => events.filter((item) => item.event === name).map((item) => item.data);

/** Дождаться, пока служба разошлёт `providers.signInExit` (реестр читается с настоящего диска). */
const exited = (events: Event[], count = 1): Promise<void> =>
  vi.waitFor(() => expect(eventsOf(events, 'providers.signInExit')).toHaveLength(count));

// ---------------------------------------------------------------------------------------------
// Команды
// ---------------------------------------------------------------------------------------------

describe('authCommands — команды самого CLI (спека подписок 5.5)', () => {
  const claude = PROVIDERS.claude as ProviderEntry;

  it('claude: status --json, login --claudeai, logout', () => {
    const commands = authCommands(claude);
    expect(commands.status).toEqual(['auth', 'status', '--json']);
    expect(commands.login).toEqual(['auth', 'login', '--claudeai']);
    expect(commands.logout).toEqual(['auth', 'logout']);
  });

  it('parse: вошёл только при loggedIn === true; код возврата не решает, мусор — не вошёл', () => {
    const { parse } = authCommands(claude);
    expect(parse(0, SIGNED_IN)).toBe(true);
    expect(parse(1, SIGNED_OUT)).toBe(false);
    expect(parse(0, '{"loggedIn":"true"}')).toBe(false);
    expect(parse(0, 'not json')).toBe(false);
    expect(parse(0, '')).toBe(false);
    expect(parse(0, 'null')).toBe(false);
  });

  it('detail: e-mail и план через « · »; организация не попадает; нет полей — null', () => {
    const { detail } = authCommands(claude);
    expect(detail(SIGNED_IN)).toBe('me@example.com · max');
    expect(detail('{"loggedIn":true,"email":"me@example.com"}')).toBe('me@example.com');
    expect(detail('{"loggedIn":true,"subscriptionType":"pro"}')).toBe('pro');
    expect(detail('{"loggedIn":true}')).toBeNull();
    expect(detail('not json')).toBeNull();
  });

  it('Codex uses login status and login, never Claude commands', () => {
    const commands = authCommands(PROVIDERS.codex as ProviderEntry);
    expect(commands.status).toEqual(['login', 'status']);
    expect(commands.login).toEqual(['login']);
    expect(commands.parse(0, 'Logged in with ChatGPT')).toBe(true);
    expect(commands.parse(1, 'Not logged in')).toBe(false);
    expect(() => authCommands(PROVIDERS.qwen as ProviderEntry)).toThrow();
  });
});

describe('accountEntry — только аккаунты подписки', () => {
  it('аккаунт — запись реестра; встроенный, свой с адресом и неизвестный — bad_request', async () => {
    expect((await accountEntry(ID)).account?.id).toBe(ID);
    for (const id of ['claude', 'glm', 'codex', 'custom-nothing', 'codex-codex-2', '__proto__']) {
      await expect(accountEntry(id), id).rejects.toMatchObject({ code: 'bad_request', message: `${id} is not an account` });
    }
  });
});

// ---------------------------------------------------------------------------------------------
// Состояние входа
// ---------------------------------------------------------------------------------------------

describe('refresh — состояние входа по команде CLI (К5)', () => {
  it('разбирает loggedIn: status true, detail из ответа, команда — в папке аккаунта и с окружением 5.3', async () => {
    const { exec, calls } = fakeExec({ stdout: SIGNED_IN });
    const { auth, events } = boot({ exec });
    expect(auth.status(ID)).toBeNull();

    expect(await auth.refresh(ID)).toBe(true);

    expect(auth.status(ID)).toBe(true);
    expect(auth.detail(ID)).toBe('me@example.com · max');
    expect(calls).toHaveLength(1);
    expect(calls[0]).toMatchObject({ command: '/stub/claude', args: ['auth', 'status', '--json'], cwd: folder(ID) });
    // Смена статуса null -> true — одно providers.changed.
    expect(eventsOf(events, 'providers.changed')).toEqual([{ provider: ID }]);
  });

  it('окружение команды: без ключей и токена хоста, с CLAUDE_CONFIG_DIR папки аккаунта', async () => {
    const { exec, calls } = fakeExec({ stdout: SIGNED_IN });
    const { auth } = boot({ exec });
    await auth.refresh(ID);

    const env = calls[0]!.env;
    expect(env['ANTHROPIC_API_KEY']).toBeUndefined();
    expect(env['ANTHROPIC_AUTH_TOKEN']).toBeUndefined();
    expect(env['CLAUDE_CODE_OAUTH_TOKEN']).toBeUndefined();
    expect(env['CLAUDE_CONFIG_DIR']).toBe(folder(ID));
    // Ни ключа хоста, ни его токена нет ни в одном значении.
    expect(JSON.stringify(env)).not.toContain('sk-host-key');
    expect(JSON.stringify(env)).not.toContain('host-oauth');
  });

  it('повторный refresh раньше 30 с exec не зовёт — отдаёт кэш; через 30 с зовёт снова', async () => {
    let clock = 1_000_000;
    const { exec, calls } = fakeExec({ stdout: SIGNED_IN }, { stdout: SIGNED_OUT });
    const { auth } = boot({ exec, now: () => clock });

    expect(await auth.refresh(ID)).toBe(true);
    clock += 29_999;
    expect(await auth.refresh(ID)).toBe(true);
    expect(calls).toHaveLength(1);

    clock += 1;
    expect(await auth.refresh(ID)).toBe(false);
    expect(calls).toHaveLength(2);
    expect(auth.status(ID)).toBe(false);
  });

  it('параллельные refresh одного аккаунта делят одну команду; аккаунты не мешают друг другу', async () => {
    const { exec, calls } = fakeExec({ stdout: SIGNED_IN });
    const { auth } = boot({ exec });
    await Promise.all([auth.refresh(ID), auth.refresh(ID), auth.refresh(OTHER)]);
    expect(calls.map((call) => call.cwd).sort()).toEqual([folder(ID), folder(OTHER)].sort());
  });

  it('не вошёл (loggedIn false, код 1): status false; providers.changed только при смене', async () => {
    let clock = 0;
    const { exec } = fakeExec({ code: 1, stdout: SIGNED_OUT });
    const { auth, events } = boot({ exec, now: () => clock });
    expect(await auth.refresh(ID)).toBe(false);
    expect(auth.status(ID)).toBe(false);
    expect(auth.detail(ID)).toBeNull();
    clock += 60_000;
    await auth.refresh(ID);
    // null -> false (первая проверка) — одно событие; false -> false — ни одного.
    expect(eventsOf(events, 'providers.changed')).toEqual([{ provider: ID }]);
  });

  it('первая проверка не удалась (exec отказал): status false, а не «не знаем» навсегда; окно повторится сразу', async () => {
    const { exec, calls } = fakeExec(new Error('spawn ENOENT'), { stdout: SIGNED_IN });
    const { auth, warnings, events } = boot({ exec });
    expect(await auth.refresh(ID)).toBe(false);
    expect(auth.status(ID)).toBe(false);
    expect(warnings).toHaveLength(1);
    // Состояние появилось — окно перечитывает строку и показывает Sign in.
    expect(eventsOf(events, 'providers.changed')).toEqual([{ provider: ID }]);
    // Сбой не занимает окно в 30 с: следующая проверка идёт сразу.
    expect(await auth.refresh(ID)).toBe(true);
    expect(calls).toHaveLength(2);
    expect(auth.status(ID)).toBe(true);
  });

  it('проверка упала при известном состоянии: оно прежнее', async () => {
    let clock = 0;
    const { exec } = fakeExec({ stdout: SIGNED_IN }, new Error('spawn ENOENT'));
    const { auth, events } = boot({ exec, now: () => clock });
    expect(await auth.refresh(ID)).toBe(true);
    events.length = 0;
    clock += 60_000;
    expect(await auth.refresh(ID)).toBe(true);
    expect(auth.status(ID)).toBe(true);
    expect(eventsOf(events, 'providers.changed')).toEqual([]);
  });

  it('упавшая проверка удалённого аккаунта (forget) состояния не пишет', async () => {
    let fail!: (error: Error) => void;
    let started!: () => void;
    const running = new Promise<void>((resolve) => (started = resolve));
    const exec: AuthExec = () => {
      started();
      return new Promise((_resolve, reject) => (fail = reject));
    };
    const { auth } = boot({ exec });
    const pending = auth.refresh(ID);
    await running;
    auth.forget(ID);
    fail(new Error('spawn ENOENT'));
    await pending;
    expect(auth.status(ID)).toBeNull();
  });

  it('refresh(id, true) идёт мимо кэша 30 с', async () => {
    const { exec, calls } = fakeExec({ stdout: SIGNED_IN }, { stdout: SIGNED_OUT });
    const { auth } = boot({ exec, now: () => 1 });
    expect(await auth.refresh(ID)).toBe(true);
    expect(await auth.refresh(ID)).toBe(true);
    expect(calls).toHaveLength(1);
    expect(await auth.refresh(ID, true)).toBe(false);
    expect(calls).toHaveLength(2);
    expect(auth.status(ID)).toBe(false);
  });

  it('не аккаунт или удалённый id: false без команды', async () => {
    const { exec, calls } = fakeExec({ stdout: SIGNED_IN });
    const { auth } = boot({ exec });
    expect(await auth.refresh('claude')).toBe(false);
    expect(await auth.refresh('custom-nothing')).toBe(false);
    expect(calls).toHaveLength(0);
    expect(auth.status('claude')).toBeNull();
  });

  it('refreshAll: только аккаунты реестра', async () => {
    const { exec, calls } = fakeExec({ stdout: SIGNED_IN });
    const { auth } = boot({ exec });
    await auth.refreshAll();
    expect(calls.map((call) => call.cwd).sort()).toEqual([folder(ID), folder(OTHER)].sort());
    expect(auth.status(ID)).toBe(true);
    expect(auth.status(OTHER)).toBe(true);
  });

  it('forget во время чтения реестра тоже отменяет запись исхода', async () => {
    const { auth } = boot({ exec: fakeExec({ stdout: SIGNED_IN }).exec });
    const pending = auth.refresh(ID);
    // Проверка уже началась и ждёт реестр с диска, команда ещё не запущена.
    await Promise.resolve();
    await Promise.resolve();
    auth.forget(ID);
    expect(await pending).toBe(false);
    expect(auth.status(ID)).toBeNull();
  });

  it('журнал: код и первая строка сообщения, без stderr команды', async () => {
    const failure = Object.assign(new Error('Command failed: /stub/claude auth status --json\nsecret stderr text'), { code: 2, killed: false });
    const { exec } = fakeExec(failure);
    const { auth, fields } = boot({ exec });
    await auth.refresh(ID);
    const logged = JSON.stringify(fields);
    expect(logged).toContain('Command failed');
    expect(logged).not.toContain('secret stderr text');
    expect(fields[0]).toMatchObject({ id: ID, code: 2, killed: false });
  });

  it('forget: кэш забыт; идущая проверка уже не запишет устаревший исход (id мог получить новую папку)', async () => {
    let release!: (reply: { code: number; stdout: string }) => void;
    let started!: () => void;
    const running = new Promise<void>((resolve) => (started = resolve));
    const exec: AuthExec = () => {
      started();
      return new Promise((resolve) => (release = resolve));
    };
    const { auth } = boot({ exec });
    const pending = auth.refresh(ID);
    await running;
    auth.forget(ID);
    release({ code: 0, stdout: SIGNED_IN });
    await pending;
    expect(auth.status(ID)).toBeNull();

    const { exec: second } = fakeExec({ stdout: SIGNED_IN });
    const next = boot({ exec: second });
    await next.auth.refresh(ID);
    expect(next.auth.status(ID)).toBe(true);
    next.auth.forget(ID);
    expect(next.auth.status(ID)).toBeNull();
  });
});

// ---------------------------------------------------------------------------------------------
// Вход
// ---------------------------------------------------------------------------------------------

describe('signIn — свой маленький PTY (К14, К17)', () => {
  it('поднимает claude auth login --claudeai в папке аккаунта; вывод — providers.signInOutput; signingIn, пока жив', async () => {
    const { spawn, processes } = fakeSpawn();
    const { exec } = fakeExec({ stdout: SIGNED_OUT });
    const { auth, events } = boot({ spawn, exec });
    expect(auth.signingIn(ID)).toBe(false);

    await auth.signIn(ID, { cols: 90, rows: 20 });

    expect(processes).toHaveLength(1);
    const run = processes[0]!;
    expect(run.launch).toMatchObject({ command: '/stub/claude', args: ['auth', 'login', '--claudeai'], cwd: folder(ID) });
    expect(run.size).toEqual({ cols: 90, rows: 20 });
    expect(run.launch.env['CLAUDE_CONFIG_DIR']).toBe(folder(ID));
    expect(run.launch.env['ANTHROPIC_API_KEY']).toBeUndefined();
    expect(run.launch.env['CLAUDE_CODE_OAUTH_TOKEN']).toBeUndefined();
    expect(auth.signingIn(ID)).toBe(true);
    expect(auth.signingIn(OTHER)).toBe(false);
    // Окну: `signingIn` стал true.
    expect(eventsOf(events, 'providers.changed')).toEqual([{ provider: ID }]);

    run.emit('Opening browser to sign in…\r\n');
    run.emit('Paste code here if prompted > ');
    expect(eventsOf(events, 'providers.signInOutput')).toEqual([
      { provider: ID, data: 'Opening browser to sign in…\r\n' },
      { provider: ID, data: 'Paste code here if prompted > ' },
    ]);
  });

  it('размер по умолчанию задан; input и resize доходят до процесса только своего аккаунта', async () => {
    const { spawn, processes } = fakeSpawn();
    const { auth } = boot({ spawn, exec: fakeExec({ stdout: SIGNED_OUT }).exec });
    await auth.signIn(ID);
    const run = processes[0]!;
    expect(run.size.cols).toBeGreaterThanOrEqual(20);
    expect(run.size.rows).toBeGreaterThanOrEqual(5);

    auth.input(ID, 'abc-code\r');
    auth.resize(ID, 120, 30);
    auth.input(OTHER, 'чужой код');
    auth.resize(OTHER, 10, 10);
    expect(run.written).toEqual(['abc-code\r']);
    expect(run.resizes).toEqual([[120, 30]]);
  });

  it('input и resize без идущего входа — тихо ничего не делают', () => {
    const { auth } = boot({ spawn: fakeSpawn().spawn });
    expect(() => {
      auth.input(ID, 'x');
      auth.resize(ID, 80, 24);
      auth.cancel(ID);
    }).not.toThrow();
  });

  it('после выхода: свежий refresh (даже внутри окна 30 с) и providers.signInExit с signedIn из него', async () => {
    const { spawn, processes } = fakeSpawn();
    const { exec, calls } = fakeExec({ stdout: SIGNED_OUT }, { stdout: SIGNED_IN });
    const { auth, events } = boot({ spawn, exec, now: () => 5_000 });
    await auth.refresh(ID);
    expect(auth.status(ID)).toBe(false);
    await auth.signIn(ID);
    events.length = 0;

    processes[0]!.exit({ exitCode: 0 });
    await exited(events);

    // Вторая проверка прошла, хотя часы не двигались: после входа кэш не годится.
    expect(calls).toHaveLength(2);
    expect(auth.status(ID)).toBe(true);
    expect(auth.signingIn(ID)).toBe(false);
    expect(eventsOf(events, 'providers.signInExit')).toEqual([{ provider: ID, exitCode: 0, signedIn: true }]);
    // Порядок: смена статуса, затем выход, затем итоговое providers.changed (signingIn стал false).
    expect(events.map((item) => item.event)).toEqual(['providers.changed', 'providers.signInExit', 'providers.changed']);
  });

  it('onSignInExit: зовётся после providers.signInExit с аккаунтом и итогом; падение обработчика вход не ломает', async () => {
    const { spawn, processes } = fakeSpawn();
    const { exec } = fakeExec({ stdout: SIGNED_OUT }, { stdout: SIGNED_IN });
    const seen: Array<[string, boolean]> = [];
    const { auth, events, warnings } = boot({
      spawn,
      exec,
      now: () => 5_000,
      onSignInExit: (provider: string, signedIn: boolean) => {
        seen.push([provider, signedIn]);
        throw new Error('handler boom');
      },
    });
    await auth.refresh(ID);
    await auth.signIn(ID);
    events.length = 0;

    processes[0]!.exit({ exitCode: 0 });
    await exited(events);

    expect(seen).toEqual([[ID, true]]);
    expect(eventsOf(events, 'providers.signInExit')).toHaveLength(1);
    expect(warnings.length).toBeGreaterThan(0);
  });

  it('вход прерван без входа: signedIn false, код — 128 + номер сигнала', async () => {
    const { spawn, processes } = fakeSpawn();
    const { auth, events } = boot({ spawn, exec: fakeExec({ stdout: SIGNED_OUT }).exec });
    await auth.signIn(ID);
    processes[0]!.exit({ exitCode: 0, signal: 15 });
    await exited(events);
    expect(eventsOf(events, 'providers.signInExit')).toEqual([{ provider: ID, exitCode: 143, signedIn: false }]);
  });

  it('второй signIn при живом процессе — conflict, любого аккаунта; после выхода замок свободен', async () => {
    const { spawn, processes } = fakeSpawn();
    const { auth } = boot({ spawn, exec: fakeExec({ stdout: SIGNED_OUT }).exec });
    await auth.signIn(ID);

    const conflict = { code: 'conflict', message: 'another sign-in is running' };
    await expect(auth.signIn(ID)).rejects.toMatchObject(conflict);
    await expect(auth.signIn(OTHER)).rejects.toMatchObject(conflict);
    expect(processes).toHaveLength(1);

    // Замок снимается сразу на выходе, до свежей проверки.
    processes[0]!.exit();
    await auth.signIn(OTHER);
    expect(processes).toHaveLength(2);
    expect(auth.signingIn(OTHER)).toBe(true);
  });

  it('два signIn подряд без ожидания: один входит, второй — conflict (замок занят до первого await)', async () => {
    const { spawn, processes } = fakeSpawn();
    const { auth } = boot({ spawn, exec: fakeExec({ stdout: SIGNED_OUT }).exec });
    const results = await Promise.allSettled([auth.signIn(ID), auth.signIn(OTHER)]);
    expect(results.map((result) => result.status)).toEqual(['fulfilled', 'rejected']);
    expect(processes).toHaveLength(1);
  });

  it('не аккаунт — bad_request, замок не занят; процесс не стартует', async () => {
    const { spawn, processes } = fakeSpawn();
    const { auth } = boot({ spawn, exec: fakeExec({ stdout: SIGNED_OUT }).exec });
    await expect(auth.signIn('glm')).rejects.toMatchObject({ code: 'bad_request', message: 'glm is not an account' });
    expect(processes).toHaveLength(0);
    await auth.signIn(ID);
    expect(processes).toHaveLength(1);
  });

  it('процесс не запустился: internal без подробностей, замок свободен', async () => {
    let attempts = 0;
    const spawn: PtySpawn = (launch, size) => {
      attempts += 1;
      if (attempts === 1) throw new Error('posix_spawnp failed: /Users/secret/path');
      return fakeSpawn().spawn(launch, size);
    };
    const { auth } = boot({ spawn, exec: fakeExec({ stdout: SIGNED_OUT }).exec });
    const error = await auth.signIn(ID).catch((reason: unknown) => reason);
    expect(error).toMatchObject({ code: 'internal', message: 'Unable to start the sign-in' });
    expect(String((error as Error).message)).not.toContain('secret');
    await auth.signIn(ID);
    expect(auth.signingIn(ID)).toBe(true);
  });

  it('cancel убивает процесс; выход идёт обычным путём', async () => {
    const { spawn, processes } = fakeSpawn();
    const { auth, events } = boot({ spawn, exec: fakeExec({ stdout: SIGNED_OUT }).exec });
    await auth.signIn(ID);
    auth.cancel(OTHER);
    expect(processes[0]!.kills).toBe(0);

    auth.cancel(ID);
    await exited(events);

    expect(processes[0]!.kills).toBe(1);
    expect(auth.signingIn(ID)).toBe(false);
    expect(eventsOf(events, 'providers.signInExit')).toEqual([{ provider: ID, exitCode: 129, signedIn: false }]);
  });

  it('cancel: SIGHUP, а процесс не вышел — через killGraceMs SIGKILL; замок держится до выхода и снимается на нём', async () => {
    const { spawn, processes } = fakeSpawn({ ignoreHup: true });
    const { auth, events } = boot({ spawn, exec: fakeExec({ stdout: SIGNED_OUT }).exec, killGraceMs: 40 });
    await auth.signIn(ID);

    auth.cancel(ID);
    expect(processes[0]!.signals).toEqual(['SIGHUP']);
    // Процесс игнорирует SIGHUP: вход всё ещё идёт, другой вход невозможен.
    expect(auth.signingIn(ID)).toBe(true);
    await expect(auth.signIn(OTHER)).rejects.toMatchObject({ code: 'conflict' });

    await exited(events);
    expect(processes[0]!.signals).toEqual(['SIGHUP', 'SIGKILL']);
    expect(eventsOf(events, 'providers.signInExit')).toEqual([{ provider: ID, exitCode: 137, signedIn: false }]);
    expect(auth.signingIn(ID)).toBe(false);
    await auth.signIn(OTHER);
    expect(auth.signingIn(OTHER)).toBe(true);
  });

  it('штатный выход после SIGHUP гасит SIGKILL: позже процесс не добивается', async () => {
    const { spawn, processes } = fakeSpawn();
    const { auth, events } = boot({ spawn, exec: fakeExec({ stdout: SIGNED_OUT }).exec, killGraceMs: 30 });
    await auth.signIn(ID);
    auth.cancel(ID);
    await exited(events);
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(processes[0]!.signals).toEqual(['SIGHUP']);
  });

  it('stop тоже добивает процесс, не реагирующий на SIGHUP; после stop signIn отказан', async () => {
    const { spawn, processes } = fakeSpawn({ ignoreHup: true });
    const { auth } = boot({ spawn, exec: fakeExec({ stdout: SIGNED_OUT }).exec, killGraceMs: 30 });
    await auth.signIn(ID);
    auth.stop();
    expect(processes[0]!.signals).toEqual(['SIGHUP']);
    await vi.waitFor(() => expect(processes[0]!.signals).toEqual(['SIGHUP', 'SIGKILL']));
    await expect(auth.signIn(ID)).rejects.toMatchObject({ code: 'conflict', message: 'the host is shutting down' });
  });

  it('таймаут = cancel', async () => {
    const { spawn, processes } = fakeSpawn();
    const { auth } = boot({ spawn, exec: fakeExec({ stdout: SIGNED_OUT }).exec, timeoutMs: 30 });
    await auth.signIn(ID);
    await new Promise((resolve) => setTimeout(resolve, 120));
    expect(processes[0]!.kills).toBe(1);
    expect(auth.signingIn(ID)).toBe(false);
  });

  it('штатный выход гасит таймаут: позже процесс не убивается', async () => {
    const { spawn, processes } = fakeSpawn();
    const { auth } = boot({ spawn, exec: fakeExec({ stdout: SIGNED_IN }).exec, timeoutMs: 40 });
    await auth.signIn(ID);
    processes[0]!.exit();
    await new Promise((resolve) => setTimeout(resolve, 120));
    expect(processes[0]!.kills).toBe(0);
  });

  it('stop убивает идущий вход и ничего не рассылает после', async () => {
    const { spawn, processes } = fakeSpawn();
    const { auth, events } = boot({ spawn, exec: fakeExec({ stdout: SIGNED_OUT }).exec });
    await auth.signIn(ID);
    events.length = 0;
    auth.stop();
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(processes[0]!.kills).toBe(1);
    expect(auth.signingIn(ID)).toBe(false);
    expect(events).toEqual([]);
  });
});

// ---------------------------------------------------------------------------------------------
// Выход
// ---------------------------------------------------------------------------------------------

describe('signOut — claude auth logout, затем проверка', () => {
  it('зовёт [auth, logout] в папке аккаунта и затем status (внутри окна 30 с — тоже)', async () => {
    const { exec, calls } = fakeExec({ stdout: SIGNED_IN }, { stdout: 'Successfully logged out' }, { code: 1, stdout: SIGNED_OUT });
    const { auth, events } = boot({ exec, now: () => 1 });
    await auth.refresh(ID);
    expect(auth.status(ID)).toBe(true);
    events.length = 0;

    await auth.signOut(ID);

    expect(calls.map((call) => call.args)).toEqual([['auth', 'status', '--json'], ['auth', 'logout'], ['auth', 'status', '--json']]);
    expect(calls[1]).toMatchObject({ command: '/stub/claude', cwd: folder(ID) });
    expect(calls[1]!.env['CLAUDE_CONFIG_DIR']).toBe(folder(ID));
    expect(calls[1]!.env['ANTHROPIC_API_KEY']).toBeUndefined();
    expect(auth.status(ID)).toBe(false);
    expect(eventsOf(events, 'providers.changed')).toEqual([{ provider: ID }]);
  });

  it('logout не запустился: internal, но статус всё равно перепроверен', async () => {
    const { exec, calls } = fakeExec(new Error('spawn ENOENT /Users/secret'), { stdout: SIGNED_IN });
    const { auth } = boot({ exec });
    const error = await auth.signOut(ID).catch((reason: unknown) => reason);
    expect(error).toMatchObject({ code: 'internal', message: 'Unable to sign out' });
    expect(calls).toHaveLength(2);
    expect(calls[1]!.args).toEqual(['auth', 'status', '--json']);
    expect(auth.status(ID)).toBe(true);
  });

  it('не аккаунт — bad_request, команд нет; при идущем входе этого аккаунта — conflict', async () => {
    const { spawn } = fakeSpawn();
    const { exec, calls } = fakeExec({ stdout: SIGNED_IN });
    const { auth } = boot({ exec, spawn });
    await expect(auth.signOut('glm')).rejects.toMatchObject({ code: 'bad_request' });
    expect(calls).toHaveLength(0);

    await auth.signIn(ID);
    await expect(auth.signOut(ID)).rejects.toMatchObject({ code: 'conflict' });
    expect(calls).toHaveLength(0);
  });
});

describe('logout — выход перед удалением аккаунта (решение 12)', () => {
  it('зовёт только [auth, logout] в папке и окружении аккаунта: состояние не нужно (null), проверки после нет', async () => {
    const { exec, calls } = fakeExec({ stdout: 'Successfully logged out' });
    const { auth } = boot({ exec });
    expect(auth.status(ID)).toBeNull();

    await auth.logout(ID);

    expect(calls.map((call) => call.args)).toEqual([['auth', 'logout']]);
    expect(calls[0]).toMatchObject({ command: '/stub/claude', cwd: folder(ID) });
    expect(calls[0]!.env['CLAUDE_CONFIG_DIR']).toBe(folder(ID));
    expect(calls[0]!.env['ANTHROPIC_API_KEY']).toBeUndefined();
    expect(auth.status(ID)).toBeNull();
  });

  it('не отказывает: команда не запустилась — журнал по коду, без stderr; ненулевой код — тоже запись', async () => {
    const failure = Object.assign(new Error('Command failed: /stub/claude auth logout\nsecret stderr text'), { code: 2, killed: false });
    const first = boot({ exec: fakeExec(failure).exec });
    await expect(first.auth.logout(ID)).resolves.toBeUndefined();
    expect(first.warnings).toHaveLength(1);
    expect(first.fields[0]).toMatchObject({ id: ID, code: 2, killed: false });
    expect(JSON.stringify(first.fields)).not.toContain('secret stderr text');

    const second = boot({ exec: fakeExec({ code: 1, stdout: 'nope' }).exec });
    await expect(second.auth.logout(ID)).resolves.toBeUndefined();
    expect(second.fields[0]).toMatchObject({ id: ID, code: 1 });
  });

  it('не аккаунт — команд нет, отказа нет', async () => {
    const { exec, calls } = fakeExec({ stdout: '' });
    const { auth } = boot({ exec });
    await expect(auth.logout('glm')).resolves.toBeUndefined();
    await expect(auth.logout('custom-nothing')).resolves.toBeUndefined();
    expect(calls).toHaveLength(0);
  });

  it('идущий вход этого аккаунта обрывается до выхода', async () => {
    const { spawn, processes } = fakeSpawn();
    const { exec, calls } = fakeExec({ stdout: '' });
    const { auth } = boot({ exec, spawn });
    await auth.signIn(ID);

    await auth.logout(ID);

    expect(processes[0]!.signals).toEqual(['SIGHUP']);
    // Первой идёт команда выхода; проверка после выхода процесса входа (finishSignIn) приходит позже.
    expect(calls[0]!.args).toEqual(['auth', 'logout']);
  });
});

describe('native Kimi sign-in', () => {
  it('runs fixed login in the real user environment, forwards IO and refreshes auth after cancellation/retry', async () => {
    const { spawn, processes } = fakeSpawn();
    process.env.PARLEY_AGENT_TOKEN = 'parent-token';
    process.env.HARNAS_HOOK_TOKEN = 'parent-hook';
    process.env.CLAUDE_CODE_CHILD_SESSION = 'parent-session';
    process.env.KIMI_CODE_HOME = '/user/kimi-settings';
    process.env.PARLEY_KIMI_BIN = process.execPath;
    const refreshKimi = vi.fn(async () => false);
    const { auth, events } = boot({ spawn, refreshKimi });
    await auth.signIn('kimi');
    expect(processes[0]!.launch.args).toEqual(['login']);
    expect(processes[0]!.launch.cwd).toBe((await import('node:os')).homedir());
    expect(processes[0]!.launch.env.HOME).toBe(process.env.HOME);
    expect(processes[0]!.launch.env.KIMI_CODE_HOME).toBe('/user/kimi-settings');
    expect(processes[0]!.launch.env.PARLEY_AGENT_TOKEN).toBeUndefined();
    expect(processes[0]!.launch.env.HARNAS_HOOK_TOKEN).toBeUndefined();
    expect(processes[0]!.launch.env.CLAUDE_CODE_CHILD_SESSION).toBeUndefined();
    auth.input('kimi', 'device-code\r');
    auth.resize('kimi', 90, 28);
    expect(processes[0]!.written).toEqual(['device-code\r']);
    expect(processes[0]!.resizes).toEqual([[90, 28]]);
    processes[0]!.emit('https://example.test/device');
    auth.cancel('kimi');
    await exited(events);
    expect(refreshKimi).toHaveBeenCalledOnce();
    expect(auth.signingIn('kimi')).toBe(false);
    refreshKimi.mockResolvedValue(true);
    await auth.signIn('kimi');
    processes[1]!.exit();
    await exited(events, 2);
    expect(eventsOf(events, 'providers.signInExit')[1]).toEqual({ provider: 'kimi', exitCode: 0, signedIn: true });
  });

  it('выбранный регион входа уходит в kimi login --region', async () => {
    const { spawn, processes } = fakeSpawn();
    process.env.PARLEY_KIMI_BIN = process.execPath;
    const { auth, events } = boot({ spawn, refreshKimi: async () => false });
    await auth.signIn('kimi', undefined, 'mainland-cn');
    expect(processes[0]!.launch.args).toEqual(['login', '--region', 'mainland-cn']);
    processes[0]!.exit();
    await exited(events);
    await auth.signIn('kimi', undefined, 'global');
    expect(processes[1]!.launch.args).toEqual(['login', '--region', 'global']);
    processes[1]!.exit();
    await exited(events, 2);
  });
});


it('native Kimi login runs interactively in an actual PTY', async () => {
  const executable = path.join(home, 'fixture-kimi');
  await writeFile(executable, `#!/bin/sh
[ "$1" = "login" ] && [ "$#" = "1" ] || exit 21
[ -t 0 ] && [ -t 1 ] || exit 22
stty size
printf 'fixture-device-code: '
read code
[ "$code" = "fixture-approved" ] || exit 23
printf 'fixture-login-complete\n'
`);
  await chmod(executable, 0o755);
  process.env.PARLEY_KIMI_BIN = executable;
  const { auth, events } = boot({ refreshKimi: async () => true });
  await auth.signIn('kimi', { cols: 91, rows: 27 });
  const output = () => eventsOf(events, 'providers.signInOutput').map((event) => (event as { data: string }).data).join('');
  await vi.waitFor(() => expect(output()).toContain('fixture-device-code:'), { timeout: 3000 });
  expect(output()).toContain('27 91');
  auth.input('kimi', 'fixture-approved\r');
  await exited(events);
  expect(output()).toContain('fixture-login-complete');
  expect(eventsOf(events, 'providers.signInExit')).toEqual([{ provider: 'kimi', exitCode: 0, signedIn: true }]);
});

describe('stock built-in native login', () => {
  beforeEach(() => {
    for (const id of ['CLAUDE', 'CODEX', 'QWEN', 'OPENCODE']) process.env[`PARLEY_${id}_BIN`] = process.execPath;
  });

  it('accepts only stock IDs and ignores registry argument templates', async () => {
    await writeFile(path.join(home, 'providers.json'), JSON.stringify({ qwen: { args: ['--prompt', 'untrusted turn'] } }));
    expect((await signInEntry('qwen')).runner.args).toEqual(PROVIDERS.qwen.runner.args);
    for (const id of ['claude', 'codex', 'qwen', 'opencode']) expect(supportsNativeSignIn(await signInEntry(id))).toBe(true);
    await expect(signInEntry('glm')).rejects.toMatchObject({ code: 'bad_request' });
    await expect(signInEntry('__proto__')).rejects.toMatchObject({ code: 'bad_request' });
    await writeFile(path.join(home, 'providers.json'), JSON.stringify({ qwen: { command: '/untrusted/qwen' } }));
    await expect(signInEntry('qwen')).rejects.toMatchObject({ code: 'bad_request' });
  });

  it.each([
    ['claude', ['auth', 'login', '--claudeai']],
    ['codex', ['login']],
    ['qwen', ['--safe-mode']],
    ['opencode', ['auth', 'login', '--standalone']],
  ])('%s launches fixed native commands with installed profiles and no host authority', async (id, args) => {
    process.env.CODEX_HOME = path.join(home, 'codex-profile');
    process.env.QWEN_HOME = path.join(home, 'qwen-profile');
    process.env.XDG_DATA_HOME = path.join(home, 'data');
    process.env.OPENCODE_CONFIG_CONTENT = '{"untrusted":"session injection"}';
    const { spawn, processes } = fakeSpawn();
    const exec: AuthExec = async (_binary, commandArgs) => ({ code: 0, stdout:
      commandArgs[0] === '--version' ? 'opencode v2.4.3'
        : commandArgs.includes('--help') ? 'auth login [<target>] --standalone --safe-mode'
        : id === 'claude' ? SIGNED_IN : 'Logged in with ChatGPT',
    });
    const { auth, events } = boot({ spawn, exec });
    await auth.signIn(id);
    const child = processes[0]!;
    expect(child.launch.command).toBe(process.execPath);
    expect(child.launch.args).toEqual(args);
    expect(child.launch.cwd).not.toBe(process.cwd());
    expect(child.launch.env).toMatchObject({ HOME: process.env.HOME, CODEX_HOME: process.env.CODEX_HOME,
      QWEN_HOME: process.env.QWEN_HOME, XDG_DATA_HOME: process.env.XDG_DATA_HOME, CLAUDE_CONFIG_DIR: '/host/claude' });
    for (const name of ['PARLEY_AGENT_TOKEN', 'HARNAS_HOOK_TOKEN', 'CLAUDE_CODE_CHILD_SESSION',
      'ANTHROPIC_API_KEY', 'CLAUDE_CODE_OAUTH_TOKEN', 'OPENCODE_CONFIG_CONTENT']) expect(child.launch.env[name]).toBeUndefined();
    expect(auth.signingIn(id)).toBe(true);
    child.exit();
    await exited(events);
    expect(eventsOf(events, 'providers.signInExit')[0]).toMatchObject({ provider: id,
      signedIn: id === 'qwen' || id === 'opencode' ? null : true });
    expect(auth.signingIn(id)).toBe(false);
    await expect(import('node:fs/promises').then(fs => fs.access(child.launch.cwd))).rejects.toThrow();
  });

  it('uses explicit Codex evidence and keeps failed/unknown probes unknown', async () => {
    const { exec } = fakeExec({ stdout: 'unknown output' }, new Error('probe failed'),
      { stdout: 'Logged in with ChatGPT' }, { code: 1, stdout: 'Not logged in' });
    const { auth } = boot({ exec });
    await auth.refresh('codex', true);
    expect(auth.status('codex')).toBeNull();
    await auth.refresh('codex', true);
    expect(auth.status('codex')).toBeNull();
    await auth.refresh('codex', true);
    expect(auth.status('codex')).toBe(true);
    await auth.refresh('codex', true);
    expect(auth.status('codex')).toBe(false);
    await auth.refresh('qwen');
    await auth.refresh('opencode');
    expect(auth.status('qwen')).toBeNull();
    expect(auth.status('opencode')).toBeNull();
  });

  it('invalidates a previous positive native status when the fresh probe fails', async () => {
    const { exec } = fakeExec({ stdout: 'Logged in with ChatGPT' }, new Error('failed; sensitive CLI output'));
    const { auth, fields } = boot({ exec });
    await auth.refresh('codex', true);
    expect(auth.status('codex')).toBe(true);
    await auth.refresh('codex', true);
    expect(auth.status('codex')).toBeNull();
    expect(JSON.stringify(fields)).not.toContain('sensitive');
  });

  it.each(['codex', 'qwen', 'opencode', 'opencode-auth'])('%s refresh after login waits out the old probe and probes again', async id => {
    let release!: (value: null) => void;
    const probe = vi.fn((): Promise<null> => probe.mock.calls.length === 1
      ? new Promise(resolve => { release = resolve; }) : Promise.resolve(null));
    const { host } = fakeHost();
    const catalog = id === 'codex' ? startCodexCatalog(probe, host.log, () => {})
      : id === 'qwen' ? startQwenCatalog(probe, host.log, () => {})
      : id === 'opencode' ? startOpencodeCatalog(probe, host.log, () => {})
      : startOpencodeAuthHint(probe, () => {});
    const initial = catalog.refresh();
    await vi.waitFor(() => expect(probe).toHaveBeenCalledOnce());
    const afterLogin = catalog.refresh(true);
    release(null);
    await Promise.all([initial, afterLogin]);
    expect(probe).toHaveBeenCalledTimes(2);
  });

  it('rejects unsupported OpenCode and Qwen commands before spawning, releases the lock', async () => {
    const { spawn, processes } = fakeSpawn();
    const { auth } = boot({ spawn, exec: fakeExec({ stdout: '1.2.3' }).exec });
    await expect(auth.signIn('opencode')).rejects.toMatchObject({ code: 'bad_request' });
    await expect(auth.signIn('qwen')).rejects.toMatchObject({ code: 'bad_request' });
    expect(processes).toHaveLength(0);
    await auth.signIn('claude');
    expect(processes).toHaveLength(1);
  });

  it('cancels and kills a stuck native login without inferring successful authentication', async () => {
    const { spawn, processes } = fakeSpawn({ ignoreHup: true });
    const { auth, events } = boot({ spawn, exec: fakeExec({ stdout: '--safe-mode' }).exec, killGraceMs: 5 });
    await auth.signIn('qwen');
    auth.cancel('qwen');
    await exited(events);
    expect(processes[0]!.signals).toEqual(['SIGHUP', 'SIGKILL']);
    expect(eventsOf(events, 'providers.signInExit')[0]).toMatchObject({ signedIn: null, exitCode: 137 });
  });

  it('keeps the native login lock until its final status probe completes', async () => {
    let complete!: (result: { code: number; stdout: string }) => void;
    const exec = vi.fn<AuthExec>(() => new Promise(resolve => { complete = resolve; }));
    const { spawn, processes } = fakeSpawn();
    const { auth, events } = boot({ spawn, exec });
    await auth.signIn('claude');
    processes[0]!.exit();
    await vi.waitFor(() => expect(exec).toHaveBeenCalledOnce());
    await expect(auth.signIn('claude')).rejects.toMatchObject({ code: 'conflict' });
    complete({ code: 0, stdout: SIGNED_IN });
    await exited(events);
    await auth.signIn('claude');
    expect(processes).toHaveLength(2);
  });

  it('reads Codex status from stderr after a fixture-only interactive PTY login', async () => {
    const binary = path.join(home, 'fixture-codex');
    await writeFile(binary, `#!/bin/sh
[ "$1" = "login" ] || exit 21
if [ "$2" = "status" ]; then printf 'Logged in with ChatGPT\\n' >&2; exit 0; fi
[ "$#" = "1" ] && [ -t 0 ] && [ -t 1 ] || exit 22
printf 'fixture-codex-login: '
read code
[ "$code" = "fixture-approved" ] || exit 23
`);
    await chmod(binary, 0o755);
    process.env.PARLEY_CODEX_BIN = binary;
    const { auth, events } = boot();
    await auth.signIn('codex');
    await vi.waitFor(() => expect(eventsOf(events, 'providers.signInOutput')
      .map(event => (event as { data: string }).data).join('')).toContain('fixture-codex-login:'));
    auth.input('codex', 'fixture-approved\r');
    await exited(events);
    expect(eventsOf(events, 'providers.signInExit')[0]).toEqual({ provider: 'codex', exitCode: 0, signedIn: true });
  });

  it('publishes native capability only for the four built-ins, including the active snapshot', async () => {
    const { spawn } = fakeSpawn();
    const { auth } = boot({ spawn });
    await auth.signIn('claude');
    const list = createProvidersList(undefined, undefined, undefined, undefined, undefined, auth);
    const { providers } = await list({}, {} as RequestInfo);
    expect(providers.filter(row => row.nativeSignIn !== undefined).map(row => row.id).sort())
      .toEqual(['claude', 'codex', 'opencode', 'qwen']);
    expect(providers.find(row => row.id === 'claude')?.nativeSignIn).toEqual({ signingIn: true });
  });
});

describe('Grok Build official login', () => {
  async function grokStub(signal?: string): Promise<string> {
    const binary = path.join(home, 'grok');
    await writeFile(binary, `#!${process.execPath}
if (process.argv.includes('--version')) console.log('grok 1.0.97 (945b2101f8a1)');
else require('node:readline').createInterface({input: process.stdin}).on('line', (line) => {
  const { id } = JSON.parse(line);
  const signal = ${JSON.stringify(signal)};
  const state = signal && require('node:fs').readFileSync(signal, 'utf8');
  if (state === 'failure' && process.env.GROK_HOME === ${JSON.stringify(home)}) process.exit(1);
  const cached = !signal || state === 'cached';
  console.log(JSON.stringify({ jsonrpc: '2.0', id, result: {
    protocolVersion: 1, authMethods: [{ id: 'grok.com' }, ...(cached ? [{ id: 'cached_token' }] : [])]
  } }));
});
`, { mode: 0o700 });
    return binary;
  }

  it('runs the official OAuth command and does not infer verified auth from PTY exit 0', async () => {
    const binary = await grokStub();
    vi.stubEnv('PARLEY_GROK_BIN', binary);
    vi.stubEnv('XAI_API_KEY', 'synthetic-not-a-key');
    vi.stubEnv('GROK_API_KEY', 'synthetic-not-a-key');
    try {
      const { spawn, processes } = fakeSpawn();
      const { auth, events, fields } = boot({ spawn });
      await auth.signIn('grok');
      const process_ = processes[0]!;
      expect(process_.launch).toMatchObject({ command: binary, args: ['--no-auto-update', 'login', '--oauth'] });
      expect(process_.launch.env).not.toHaveProperty('XAI_API_KEY');
      expect(process_.launch.env).not.toHaveProperty('GROK_API_KEY');
      expect(process_.launch.env).not.toHaveProperty('ANTHROPIC_API_KEY');
      process_.emit('synthetic-ephemeral-terminal-output');
      process_.exit();
      await exited(events);
      expect(eventsOf(events, 'providers.signInExit')).toEqual([{ provider: 'grok', exitCode: 0, signedIn: null }]);
      expect(auth.status('grok')).toBeNull();
      expect(auth.grokLoginHint()).toBe(true);
      expect(fields).toEqual([]);
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it('tracks explicit session results and invalidates old rejections after login', async () => {
    vi.stubEnv('PARLEY_GROK_BIN', await grokStub());
    try {
      const { spawn, processes } = fakeSpawn();
      const { auth, events } = boot({ spawn });
      auth.observeGrokAuth(true);
      expect(auth.status('grok')).toBe(true);
      auth.observeGrokAuth(false);
      expect(auth.status('grok')).toBe(false);
      await auth.signIn('grok');
      processes[0]!.exit();
      await exited(events);
      expect(auth.status('grok')).toBeNull();
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it('lists a supported CLI separately from the observed account state', async () => {
    vi.stubEnv('PARLEY_GROK_BIN', await grokStub());
    try {
      const { auth } = boot();
      const list = createProvidersList(undefined, undefined, undefined, undefined, undefined, auth);
      const row = async () => (await list({}, {} as RequestInfo)).providers.find((provider) => provider.id === 'grok');
      expect(await row()).toMatchObject({
        family: 'grok', version: '1.0.97', available: true, needs: null, models: null,
        grokAuth: { signedIn: null, signingIn: false },
      });
      auth.observeGrokAuth(false);
      expect(await row()).toMatchObject({ available: false, needs: 'sign-in', grokAuth: { signedIn: false } });
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it('releases stale auth on external login and logout, without inferring a result from probe errors', async () => {
    const signal = path.join(home, 'synthetic-status');
    await writeFile(signal, 'empty');
    vi.stubEnv('GROK_HOME', home);
    vi.stubEnv('PARLEY_GROK_BIN', await grokStub(signal));
    try {
      const { auth } = boot();
      await auth.refresh('grok', true);
      auth.observeGrokAuth(false);
      await writeFile(signal, 'cached');
      await auth.refresh('grok', true);
      expect(auth.grokLoginHint()).toBe(true);
      expect(auth.status('grok')).toBeNull();

      auth.observeGrokAuth(true);
      await writeFile(signal, 'failure');
      await auth.refresh('grok', true);
      expect(auth.grokLoginHint()).toBe(true);
      expect(auth.status('grok')).toBe(true);

      await writeFile(signal, 'empty');
      await auth.refresh('grok', true);
      expect(auth.grokLoginHint()).toBe(false);
      expect(auth.status('grok')).toBeNull();
    } finally {
      vi.unstubAllEnvs();
    }
  }, 15000);

  it('cancels the Grok PTY without treating a signal as signed in', async () => {
    const binary = await grokStub();
    vi.stubEnv('PARLEY_GROK_BIN', binary);
    try {
      const { spawn, processes } = fakeSpawn();
      const { auth, events } = boot({ spawn });
      await auth.signIn('grok');
      auth.cancel('grok');
      expect(processes[0]?.signals).toEqual(['SIGHUP']);
      await exited(events);
      expect(eventsOf(events, 'providers.signInExit')).toEqual([{ provider: 'grok', exitCode: 129, signedIn: null }]);
    } finally {
      vi.unstubAllEnvs();
    }
  });
});
