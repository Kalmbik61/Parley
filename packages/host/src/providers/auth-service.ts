/**
 * Служба входа в аккаунты подписки (спека подписок 5.5, К5, К14, К17): состояние входа берётся у самого CLI
 * (`claude auth status --json`), вход идёт в своём маленьком PTY (`claude auth login --claudeai` печатает ссылку и ждёт
 * на stdin код из браузера), выход — `claude auth logout`. Parley не читает ни связку ключей, ни `.credentials.json`:
 * вся работа с входом — команды CLI в окружении аккаунта (`providerLaunchEnv` без ключа, `CLAUDE_CONFIG_DIR` папки).
 *
 * Это не `PtyManager` сессий (К14): у входа нет `SessionRef`, а слушатели активности, ленты и будильника не должны
 * видеть его вывод — он идёт окну отдельным событием `providers.signInOutput`. Замок входа свой (К17), а не очередь
 * `serialized` своих провайдеров: та держит и подготовку папок при каждом запуске, десять минут входа остановили бы
 * все запуски.
 */

import { homedir, tmpdir } from 'node:os';
import { mkdtemp, rm } from 'node:fs/promises';
import path from 'node:path';
import { hostText } from '../host-text.js';
import { execFile } from 'node:child_process';
import { commandBinary, findRunnerBinary, isManagedProviderId, loadProviders, PROVIDERS, parseOpenCodeVersion } from '@parley/core';
import { grokSubscriptionEnv, probeGrokCli, probeGrokLoginHint, providerCompatibilityError } from '@parley/core';
import type { ProviderEntry } from '@parley/core';
import type { KimiLoginRegion } from '@parley/protocol';
import type { HostContext } from '../context.js';
import { HostError } from '../errors.js';
import { spawnPty } from '../pty/pty-process.js';
import type { ExitInfo, PtyLaunch, PtyProcess } from '../pty/pty-process.js';
import { kimiLoginEnv } from './kimi-env.js';
import { providerLaunchEnv } from '../sessions/provider-env.js';

/** Тот же спавн node-pty, что у сессий; подмена — в тестах. */
export type PtySpawn = (launch: PtyLaunch, size: { cols: number; rows: number }) => PtyProcess;

/** Одноразовая команда CLI (не PTY): код возврата и stdout. Не запустилась или не уложилась в срок — отказ. */
export type AuthExec = (
  command: string,
  args: string[],
  env: NodeJS.ProcessEnv,
  cwd: string,
) => Promise<{ code: number; stdout: string }>;

export interface AuthServiceOptions {
  spawn?: PtySpawn;
  /** Force the native Kimi ACP authentication probe after login exits. */
  refreshKimi?: () => Promise<boolean>;
  exec?: AuthExec;
  now?: () => number;
  /** Сколько ждать входа, мс; потом процесс убивается, как по `cancel`. По умолчанию десять минут (спека подписок 5.5). */
  timeoutMs?: number;
  /** Не чаще одной проверки состояния на аккаунт за это время, мс (К5). По умолчанию 30 секунд. */
  minGapMs?: number;
  /** Сколько ждать выхода после SIGHUP, мс, прежде чем добить процесс входа SIGKILL. По умолчанию 3 секунды, как у сессий. */
  killGraceMs?: number;
  /** Вход закончился (после `providers.signInExit`): нужно, например, каталогу моделей Qwen, который после входа спрашивают заново. */
  onSignInExit?: (provider: string, signedIn: boolean) => void;
}

export interface AuthService {
  /** Кэш последней проверки: `true` вошёл, `false` нет, `null` — ещё не проверяли. */
  status(id: string): boolean | null;
  /** An actual subscription session provided explicit evidence. Never publish an exit code or mere ACP capability here. */
  observeGrokAuth(signedIn: boolean): void;
  /** The CLI offered a local cache after login. This is never account verification. */
  grokLoginHint(): boolean;
  /** Подпись входа из ответа CLI (`e-mail · план`); `null` — нет данных или не вошёл. */
  detail(id: string): string | null;
  /** Процесс входа этого аккаунта жив. */
  signingIn(id: string): boolean;
  /**
   * Команда статуса, не чаще раза в `minGapMs` на аккаунт (К5), иначе кэш. Не отказывает; не аккаунт — `false`.
   * `force` — мимо кэша: эпизод `sign-in` у сессии говорит, что вход слетел, и 30 секунд старого `true` не нужны.
   */
  refresh(id: string, force?: boolean): Promise<boolean>;
  /** `refresh` для каждого аккаунта реестра: старт хоста и ручное обновление. Не отказывает. */
  refreshAll(): Promise<void>;
  /**
   * Поднимает PTY входа; `conflict`, если вход (любого аккаунта) уже идёт. Возвращается сразу после старта процесса.
   * `region` — только для Kimi: `kimi login --region` выбирает kimi.com или kimi.ai; без него — выбор самого CLI.
   */
  signIn(id: string, size?: { cols: number; rows: number }, region?: KimiLoginRegion): Promise<void>;
  /** Вставка кода из браузера в терминал входа; нет входа этого аккаунта — ничего. */
  input(id: string, data: string): void;
  resize(id: string, cols: number, rows: number): void;
  /** Убивает процесс входа этого аккаунта; выход идёт обычным путём. */
  cancel(id: string): void;
  /** `logout` CLI, затем свежая проверка. */
  signOut(id: string): Promise<void>;
  /**
   * `logout` CLI перед удалением аккаунта (спека подписок 10, решение 12): вход лежит в связке ключей под именем папки, и
   * новый аккаунт на том же id унаследовал бы его. Не смотрит на кэш состояния (оно могло устареть или быть `null`), идущий
   * вход этого аккаунта обрывает; не отказывает — сбой попадает в журнал по коду, удаление идёт дальше.
   */
  logout(id: string): Promise<void>;
  /** Аккаунт удалён: кэш забыт, идущая проверка его не запишет, идущий вход прерван. */
  forget(id: string): void;
  stop(): void;
}

export interface AuthCommands {
  status: string[];
  login: string[];
  logout: string[];
  /** Вошёл ли аккаунт по ответу команды `status`. */
  parse(code: number, stdout: string): boolean;
  /** Подпись для карточки: `e-mail · план`, если CLI их назвал. */
  detail(stdout: string): string | null;
}

const SIGN_IN_TIMEOUT_MS = 600_000;
const STATUS_MIN_GAP_MS = 30_000;
/** Одноразовая команда CLI не должна висеть дольше этого: сеть у `auth status` не нужна, но CLI мог зависнуть. */
const EXEC_TIMEOUT_MS = 30_000;
/** Через сколько после SIGHUP процесс входа добивается SIGKILL (как `PtyManager.stop`, спека 4.1). */
const KILL_GRACE_MS = 3000;
/** Ссылка входа длинная; окно присылает свой размер через `providers.signInResize`. */
const DEFAULT_SIZE = { cols: 100, rows: 24 };

function statusJson(stdout: string): Record<string, unknown> | null {
  try {
    const value: unknown = JSON.parse(stdout);
    return typeof value === 'object' && value !== null ? (value as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

const textOf = (value: unknown): string | null => (typeof value === 'string' && value.trim() !== '' ? value.trim() : null);

/** Команды входа и проверки самого CLI. Qwen и OpenCode не дают подтверждённого статуса аккаунта. */
export function authCommands(entry: ProviderEntry): AuthCommands {
  if (entry.family === 'codex') return {
    status: ['login', 'status'], login: ['login'], logout: ['logout'],
    parse: (code, stdout) => code === 0 && /logged in with (?:chatgpt|api key)/i.test(stdout),
    detail: () => null,
  };
  if (entry.family !== 'claude') throw new Error(`no sign-in commands for ${entry.id}`);
  return {
    status: ['auth', 'status', '--json'],
    login: ['auth', 'login', '--claudeai'],
    logout: ['auth', 'logout'],
    // Не вошедший CLI отвечает JSON с `loggedIn: false` и ненулевым кодом: решает поле, а не код.
    parse: (code, stdout) => statusJson(stdout)?.['loggedIn'] === true,
    detail: (stdout) => {
      const json = statusJson(stdout);
      const parts = [textOf(json?.['email']), textOf(json?.['subscriptionType'])].filter((part) => part !== null);
      return parts.length === 0 ? null : parts.join(' · ');
    },
  };
}

/** Аккаунт подписки из реестра или `undefined`: id чужого вида, встроенный провайдер и удалённая запись — не аккаунты. */
async function findAccount(id: string): Promise<ProviderEntry | undefined> {
  if (!isManagedProviderId(id)) return undefined;
  const registry = await loadProviders();
  const entry = Object.hasOwn(registry, id) ? registry[id] : undefined;
  return entry?.account === undefined ? undefined : entry;
}

/** То же для методов окна: не аккаунт — `bad_request`. */
export async function accountEntry(id: string): Promise<ProviderEntry> {
  const entry = await findAccount(id);
  if (entry === undefined) throw new HostError('bad_request', hostText('notAnAccount', { id }));
  return entry;
}

const nativeIds = ['claude', 'codex', 'qwen', 'opencode'] as const;
type NativeId = typeof nativeIds[number];
const isNativeId = (id: string): id is NativeId => (nativeIds as readonly string[]).includes(id);

/** Only stock built-ins can use host-owned login commands; registry launch templates are never executed. */
export function supportsNativeSignIn(entry: ProviderEntry): boolean {
  return isNativeId(entry.id)
    && entry.custom === undefined && entry.account === undefined
    && entry.family === PROVIDERS[entry.id]?.family
    && entry.runner.command === entry.id;
}

/** Native CLI sign-in and isolated subscription accounts share the login terminal. */
export async function signInEntry(id: string): Promise<ProviderEntry> {
  if (isNativeId(id)) {
    const entry = (await loadProviders())[id];
    if (entry === undefined || !supportsNativeSignIn(entry)) {
      throw new HostError('bad_request', 'The stock built-in CLI is required for sign-in.');
    }
    return PROVIDERS[id]!;
  }
  if (id === 'grok') {
    const entry = (await loadProviders()).grok;
    if (entry?.family !== 'grok' || providerCompatibilityError(entry) !== null) {
      throw new HostError('bad_request', 'The official Grok Build CLI is required for sign-in.');
    }
    return entry;
  }
  if (id !== 'kimi') return accountEntry(id);
  const entry = (await loadProviders()).kimi;
  if (entry === undefined || entry.custom !== undefined || entry.runner.mcpConfig !== 'kimi-native') {
    throw new HostError('bad_request', 'native Kimi is unavailable');
  }
  return entry;
}

/** Команда, папка и окружение аккаунта: без ключей и токена хоста, с `CLAUDE_CONFIG_DIR` его папки (спека подписок 5.3). */
function launchOf(entry: ProviderEntry): { binary: string; cwd: string; env: NodeJS.ProcessEnv } {
  const cwd = entry.runner.configDir;
  if (cwd === undefined) throw new HostError('internal', hostText('accountFolderMissing'));
  return { binary: commandBinary(entry.runner.command), cwd, env: providerLaunchEnv(entry, process.env, {}, null) };
}

/** Keep installed profile selectors, but never inherit the host's session authority or injected server config. */
function nativeLoginEnv(): NodeJS.ProcessEnv {
  const env = grokSubscriptionEnv(process.env);
  delete env.GROK_HOME;
  const profileOrNetwork = /^(?:XDG_(?:CONFIG|DATA|CACHE|STATE)_HOME|XDG_RUNTIME_DIR|CODEX_HOME|QWEN_HOME|CLAUDE_CONFIG_DIR|CLAUDE_SECURESTORAGE_CONFIG_DIR|OPENCODE_CONFIG|OPENCODE_CONFIG_DIR|HTTPS?_PROXY|ALL_PROXY|NO_PROXY|SSL_CERT_FILE|SSL_CERT_DIR|NODE_EXTRA_CA_CERTS|DISPLAY|WAYLAND_DISPLAY|XAUTHORITY|DBUS_SESSION_BUS_ADDRESS)$/i;
  for (const [name, value] of Object.entries(process.env)) {
    if (profileOrNetwork.test(name)) env[name] = value;
  }
  return env;
}

const execCli: AuthExec = (command, args, env, cwd) =>
  new Promise((resolve, reject) => {
    const child = execFile(
      command,
      args,
      { env, cwd, timeout: EXEC_TIMEOUT_MS, killSignal: 'SIGKILL', windowsHide: true, maxBuffer: 1024 * 1024 },
      (error, stdout, stderr) => {
        // Codex login status writes its non-secret verdict to stderr.
        if (args[0] === 'login' && args[1] === 'status') stdout += stderr;
        if (error === null) return resolve({ code: 0, stdout });
        // Ненулевой выход CLI (`auth status` без входа) — ответ, а не сбой запуска; не запустился или убит по таймауту — сбой.
        if (typeof error.code === 'number' && error.killed !== true) return resolve({ code: error.code, stdout });
        reject(error);
      },
    );
    child.stdin?.on('error', () => {});
    child.stdin?.end();
  });

/** Выход по сигналу (отмена, таймаут) не должен выглядеть успехом: сигнал — как в оболочке, 128 + номер. */
const exitCodeOf = ({ exitCode, signal }: ExitInfo): number => (signal !== null && signal !== 0 ? 128 + signal : exitCode);

/**
 * Для журнала хоста: код, флаги и первая строка сообщения. Ошибка `execFile` несёт ещё и stderr команды, а он в журнал
 * не идёт (в нём может оказаться что угодно, что напечатал CLI).
 */
function describeFailure(error: unknown): { code?: unknown; killed?: unknown; signal?: unknown; message: string } {
  if (typeof error !== 'object' || error === null) return { message: String(error).split('\n')[0]!.slice(0, 200) };
  const { code, killed, signal, message } = error as { code?: unknown; killed?: unknown; signal?: unknown; message?: unknown };
  return { code, killed, signal, message: String(message ?? error).split('\n')[0]!.slice(0, 200) };
}

interface SignInRun {
  id: string;
  /** `null`, пока реестр читается и процесс ещё не запущен: замок уже занят (два `signIn` подряд не пройдут оба). */
  process: PtyProcess | null;
  /** Таймаут входа. */
  timer: NodeJS.Timeout | undefined;
  /** SIGKILL после SIGHUP, если процесс не вышел. */
  killTimer: NodeJS.Timeout | undefined;
  exited: boolean;
  directory?: string;
  native?: boolean;
}

export function createAuthService(host: HostContext, options: AuthServiceOptions = {}): AuthService {
  const spawn: PtySpawn = options.spawn ?? spawnPty;
  const exec = options.exec ?? execCli;
  const now = options.now ?? Date.now;
  const timeoutMs = options.timeoutMs ?? SIGN_IN_TIMEOUT_MS;
  const minGapMs = options.minGapMs ?? STATUS_MIN_GAP_MS;
  const killGraceMs = options.killGraceMs ?? KILL_GRACE_MS;

  const states = new Map<string, { signedIn: boolean | null; detail: string | null; at: number }>();
  const inflight = new Map<string, Promise<boolean>>();
  /** Счётчик забвений: проверка, начатая до `forget`, уже ничего не запишет. */
  const generations = new Map<string, number>();
  const generation = (id: string): number => generations.get(id) ?? 0;
  /** Один вход на весь хост (К17): у `codex login` порт обратного вызова один, второй вход упал бы. */
  let lock: SignInRun | null = null;
  let stopped = false;
  let grokLoginHint: boolean | null = null;

  function setGrokStatus(signedIn: boolean | null): void {
    const before = states.get('grok')?.signedIn ?? null;
    states.set('grok', { signedIn, detail: null, at: now() });
    if (before !== signedIn) host.broadcast('providers.changed', { provider: 'grok' });
  }

  /** Одна проверка: команда статуса в окружении аккаунта; `providers.changed` только при смене состояния. */
  async function run(id: string): Promise<boolean> {
    // До чтения реестра: `forget` во время чтения тоже должен отменить запись исхода.
    const started = generation(id);
    if (id === 'kimi') {
      const signedIn = await options.refreshKimi?.() ?? false;
      if (!stopped && started === generation(id)) {
        states.set(id, { signedIn, detail: null, at: now() });
      }
      return signedIn;
    }
    if (id === 'grok') {
      let signedIn = states.get(id)?.signedIn ?? null;
      let loginHint: boolean | null = null;
      try {
        await signInEntry(id);
        const cli = await probeGrokCli();
        if (cli.status === 'supported') loginHint = await probeGrokLoginHint(cli.binary);
      } catch {
        // A probe error does not prove a change in the profile. No provider output is logged.
      }
      if (stopped || started !== generation(id)) return false;
      const hintChanged = loginHint !== null && loginHint !== grokLoginHint;
      if (hintChanged) {
        // The local cache changed outside Parley. Restore uncertainty so a real session can verify the new state.
        if (grokLoginHint !== null || (signedIn === false && loginHint === true)) signedIn = null;
        grokLoginHint = loginHint;
      }
      const before = states.get(id)?.signedIn ?? null;
      setGrokStatus(signedIn);
      if (hintChanged && before === signedIn) host.broadcast('providers.changed', { provider: id });
      return signedIn === true;
    }
    const native = isNativeId(id);
    const entry = native ? await signInEntry(id) : await findAccount(id);
    if (entry === undefined) {
      states.delete(id);
      return false;
    }
    if (stopped) return states.get(id)?.signedIn ?? false;
    // These CLIs expose local configuration hints, not a verifiable account status command.
    if (id === 'qwen' || id === 'opencode') {
      states.set(id, { signedIn: null, detail: null, at: now() });
      return false;
    }
    const commands = authCommands(entry);
    const { binary, cwd, env } = native
      ? { binary: await findRunnerBinary(id), cwd: homedir(), env: nativeLoginEnv() }
      : launchOf(entry);
    const result = await exec(binary, commands.status, env, cwd);
    if (stopped || started !== generation(id)) return false;
    const signedIn = native && (id === 'claude'
      ? typeof statusJson(result.stdout)?.['loggedIn'] !== 'boolean'
      : !/logged in with (?:chatgpt|api key)|not logged in/i.test(result.stdout))
      ? null : commands.parse(result.code, result.stdout);
    const before = states.get(id)?.signedIn ?? null;
    states.set(id, { signedIn, detail: signedIn ? commands.detail(result.stdout) : null, at: now() });
    if (before !== signedIn) host.broadcast('providers.changed', { provider: id });
    return signedIn === true;
  }

  /**
   * `force` — после входа и выхода: кэш в этот момент заведомо устарел. Идущую проверку обычный вызов делит, а
   * принудительный ждёт её конца и спрашивает заново (та началась до входа и могла увидеть старое). Не отказывает.
   */
  function check(id: string, force: boolean): Promise<boolean> {
    const running = inflight.get(id);
    if (running !== undefined && !force) return running;
    const cached = states.get(id);
    if (!force && cached !== undefined && now() - cached.at < minGapMs) return Promise.resolve(cached.signedIn === true);
    const started = generation(id);
    const next: Promise<boolean> = (running ?? Promise.resolve(false))
      .then(() => run(id))
      .catch((error: unknown) => {
        // Команда не запустилась или не уложилась в срок: состояние прежнее, окно в 30 с не занимается — повтор сразу.
        host.log.warn('вход аккаунта: проверка состояния не удалась', isNativeId(id) ? { id } : { id, ...describeFailure(error) });
        if (!stopped && started === generation(id) && isNativeId(id)) {
          const before = states.get(id)?.signedIn ?? null;
          states.set(id, { signedIn: null, detail: null, at: Number.NEGATIVE_INFINITY });
          if (before !== null) host.broadcast('providers.changed', { provider: id });
        }
        // Первая проверка не удалась: «не знаем» навсегда не оставляем — `false`, чтобы окно показало состояние и Sign in
        // (спека подписок 10); `at` в далёком прошлом, поэтому следующая проверка не ждёт 30 с.
        if (!stopped && started === generation(id) && !states.has(id) && !isNativeId(id)) {
          states.set(id, { signedIn: false, detail: null, at: Number.NEGATIVE_INFINITY });
          host.broadcast('providers.changed', { provider: id });
        }
        return states.get(id)?.signedIn ?? false;
      })
      .finally(() => {
        if (inflight.get(id) === next) inflight.delete(id);
      });
    inflight.set(id, next);
    return next;
  }

  async function finishSignIn(finished: SignInRun, exit: ExitInfo): Promise<void> {
    if (finished.exited) return;
    finished.exited = true;
    clearTimeout(finished.timer);
    clearTimeout(finished.killTimer);
    if (finished.native === true) killRun(finished, 'SIGKILL');
    if (finished.directory !== undefined) await rm(finished.directory, { recursive: true, force: true }).catch(() => {});
    if (finished.native !== true && finished.id !== 'kimi' && finished.id !== 'grok' && lock === finished) lock = null;
    if (stopped) return;
    if (finished.id === 'grok' && exitCodeOf(exit) === 0) {
      // A new CLI login attempt invalidates old evidence without establishing a new sign-in.
      generations.set('grok', generation('grok') + 1);
      setGrokStatus(null);
    }
    const signedIn = await check(finished.id, true);
    if (lock === finished) lock = null;
    if (stopped) return;
    host.broadcast('providers.signInExit', {
      provider: finished.id, exitCode: exitCodeOf(exit),
      signedIn: states.get(finished.id)?.signedIn ?? null,
    });
    try {
      options.onSignInExit?.(finished.id, signedIn);
    } catch (error) {
      host.log.warn('вход аккаунта: обработчик конца входа упал', { id: finished.id, error: String(error) });
    }
    // `signingIn` стал false, даже если состояние входа не изменилось (отмена): окно перечитывает строку провайдера.
    host.broadcast('providers.changed', { provider: finished.id });
  }

  /**
   * SIGHUP, а не вышел за `killGraceMs` — SIGKILL (как `PtyManager.stop`): замок снимается только на выходе процесса, и
   * `claude auth login`, не реагирующий на SIGHUP, держал бы его до перезапуска хоста.
   */
  function killRun(target: SignInRun, signal: NodeJS.Signals): void {
    const child = target.process;
    if (child === null) return;
    // node-pty owns a process group; reap the private OpenCode server and other login children too.
    if (target.native === true && options.spawn === undefined && process.platform !== 'win32' && child.pid > 0) {
      try { process.kill(-child.pid, signal); return; } catch { /* Already exited, or no process group. */ }
    }
    if (!target.exited) child.kill(signal);
  }

  function terminate(target: SignInRun): void {
    const child = target.process;
    if (child === null || target.exited) return;
    killRun(target, 'SIGHUP');
    if (target.killTimer !== undefined) return;
    target.killTimer = setTimeout(() => {
      if (!target.exited) killRun(target, 'SIGKILL');
    }, killGraceMs);
    target.killTimer.unref();
  }

  function cancel(id: string): void {
    const current = lock;
    if (current === null || current.id !== id) return;
    // Процесс ещё не запущен (читается реестр): замок снят, `signIn` увидит это после await и откажется.
    if (current.process === null) {
      lock = null;
      return;
    }
    terminate(current);
  }

  return {
    status: (id) => states.get(id)?.signedIn ?? null,
    grokLoginHint: () => grokLoginHint === true,
    observeGrokAuth(signedIn) {
      if (stopped) return;
      generations.set('grok', generation('grok') + 1);
      setGrokStatus(signedIn);
    },
    detail: (id) => states.get(id)?.detail ?? null,
    signingIn: (id) => lock !== null && lock.id === id && lock.process !== null,
    refresh: (id, force = false) => check(id, force),

    async refreshAll() {
      try {
        const registry = await loadProviders();
        if (stopped) return;
        await Promise.all(
          Object.values(registry)
            .filter((entry) => entry.account !== undefined || entry.family === 'grok')
            .map((entry) => check(entry.id, false)),
        );
      } catch (error) {
        host.log.warn('вход аккаунтов: реестр не прочитался', describeFailure(error));
      }
    },

    async signIn(id, size = DEFAULT_SIZE, region) {
      if (stopped) throw new HostError('conflict', hostText('hostShuttingDown'));
      // Замок занимается до первого await: два вызова подряд не пройдут оба.
      if (lock !== null) throw new HostError('conflict', hostText('anotherSignIn'));
      const started: SignInRun = { id, process: null, timer: undefined, killTimer: undefined, exited: false };
      lock = started;
      let child: PtyProcess;
      try {
        const entry = await signInEntry(id);
        const native = supportsNativeSignIn(entry);
        started.native = native;
        if (lock !== started) throw new HostError('conflict', hostText('signInCancelled'));
        const grok = id === 'grok' ? await probeGrokCli() : undefined;
        if (grok !== undefined && grok.status !== 'supported') {
          throw new HostError('bad_request', 'Install a supported official Grok Build CLI before signing in.');
        }
        if (native) started.directory = await mkdtemp(path.join(tmpdir(), 'parley-sign-in-'));
        const { binary, cwd, env } = native
          ? { binary: await findRunnerBinary(id), cwd: started.directory!, env: nativeLoginEnv() }
          : grok !== undefined
          ? { binary: grok.binary, cwd: homedir(), env: grokSubscriptionEnv(process.env) }
          : id === 'kimi'
          ? { binary: await findRunnerBinary(entry.runner.command), cwd: homedir(), env: kimiLoginEnv(process.env) }
          : launchOf(entry);
        if (lock !== started || stopped) throw new HostError('conflict', hostText('signInCancelled'));
        if (id === 'opencode') {
          const version = await exec(binary, ['--version'], env, cwd);
          const help = await exec(binary, ['auth', 'login', '--help'], env, cwd);
          if (parseOpenCodeVersion(version.stdout)?.split('.')[0] !== '2' || help.code !== 0
            || !help.stdout.includes('--standalone') || !/auth login/.test(help.stdout)) {
            throw new HostError('bad_request', 'A supported OpenCode 2.x with standalone auth login is required.');
          }
        }
        if (id === 'qwen') {
          const help = await exec(binary, ['--help'], env, cwd);
          if (help.code !== 0 || !help.stdout.includes('--safe-mode')) {
            throw new HostError('bad_request', 'This Qwen version does not support safe interactive sign-in.');
          }
        }
        if (lock !== started || stopped) throw new HostError('conflict', hostText('signInCancelled'));
        const loginArgs = id === 'qwen' ? ['--safe-mode']
          : id === 'opencode' ? ['auth', 'login', '--standalone']
          : id === 'grok'
          ? ['--no-auto-update', 'login', '--oauth']
          : id === 'kimi'
          ? ['login', ...(region === undefined ? [] : ['--region', region])]
          : authCommands(entry).login;
        child = spawn({ command: binary, args: loginArgs, cwd, env }, size);
      } catch (error) {
        if (started.directory !== undefined) await rm(started.directory, { recursive: true, force: true }).catch(() => {});
        if (lock === started) lock = null;
        if (error instanceof HostError) throw error;
        host.log.warn('вход аккаунта: процесс не запустился', id === 'grok' || isNativeId(id) ? { id } : { id, ...describeFailure(error) });
        throw new HostError('internal', hostText('signInFailed'));
      }
      started.process = child;
      started.timer = setTimeout(() => cancel(id), timeoutMs);
      started.timer.unref();
      // Вывод входа — ссылка и поле кода — в журнал не пишется.
      child.onData((data) => host.broadcast('providers.signInOutput', { provider: id, data }));
      child.onExit((exit) => void finishSignIn(started, exit));
      // `signingIn` стал true.
      host.broadcast('providers.changed', { provider: id });
    },

    input(id, data) {
      if (lock === null || lock.id !== id) return;
      try {
        lock.process?.write(data);
      } catch {
        // Гонка с выходом процесса: запись в закрытый PTY — не ошибка, выход придёт своим событием.
      }
    },

    resize(id, cols, rows) {
      if (lock === null || lock.id !== id) return;
      lock.process?.resize(cols, rows);
    },

    cancel,

    async signOut(id) {
      const entry = await accountEntry(id);
      if (lock !== null && lock.id === id) throw new HostError('conflict', hostText('accountSigningIn'));
      const commands = authCommands(entry);
      const { binary, cwd, env } = launchOf(entry);
      try {
        await exec(binary, commands.logout, env, cwd);
      } catch (error) {
        host.log.warn('вход аккаунта: logout не удался', { id, ...describeFailure(error) });
        throw new HostError('internal', hostText('signOutFailed'));
      } finally {
        // Что бы ни случилось с `logout`, правду говорит свежая проверка.
        await check(id, true);
      }
    },

    async logout(id) {
      try {
        const entry = await accountEntry(id);
        // Идущий вход дописал бы вход в связку ключей после выхода.
        cancel(id);
        const { binary, cwd, env } = launchOf(entry);
        const result = await exec(binary, authCommands(entry).logout, env, cwd);
        if (result.code !== 0) host.log.warn('вход аккаунта: logout перед удалением вернул ошибку', { id, code: result.code });
      } catch (error) {
        host.log.warn('вход аккаунта: logout перед удалением не удался', { id, ...describeFailure(error) });
      }
    },

    forget(id) {
      generations.set(id, generation(id) + 1);
      states.delete(id);
      inflight.delete(id);
      cancel(id);
    },

    stop() {
      stopped = true;
      const current = lock;
      lock = null;
      if (current === null) return;
      clearTimeout(current.timer);
      terminate(current);
    },
  };
}
