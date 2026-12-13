/**
 * Стенд «читающего» запуска Codex, Qwen и Kimi (этап 13): настоящий CLI под профилем общей песочницы без терминала, трубы
 * вместо pty, пустая рабочая папка, один сервер MCP `parley-agent` с настоящим приёмником и инструментами хоста. Аргументы
 * и настройки — продукта (`agentReadAdapter`). Модель и службы — подставные (`codex-lab`, `qwen-lab`, `kimi-lab`), входы
 * выдуманные, дом человека — папка теста. Настоящий дом человека (и `~/.codex`, `~/.qwen`, `~/.kimi-code`, `~/.claude`,
 * `~/.parley` в нём) профиль пробы закрывает на чтение, кроме программ.
 */
import { execFile, spawn, spawnSync } from 'node:child_process';
import { realpathSync } from 'node:fs';
import * as fs from 'node:fs/promises';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir, userInfo } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { agentReadAdapter, MCP_SERVER_ENTRY, openMemoryDb, PROVIDERS, runToolNames, type OwnCliAdapter } from '@parley/core';
import { createHeldLogins, type HeldLogins } from '../src/own-sandbox/held-login.js';
import { OWN_SANDBOX_PROFILE_FILE, prepareOwnSandboxRun, type OwnSandboxRun } from '../src/own-sandbox/run.js';
import { createRunEndpoint } from '../src/parley-agents/run-endpoint.js';
import { createRunTokens, type RunRecord, type RunTokens } from '../src/parley-agents/run-tokens.js';
import { createRunTools } from '../src/parley-agents/run-tools.js';
import { createRunJournal, type RunJournal } from '../src/parley-agents/runs.js';
import { reapOwnSandbox } from '../src/pty/own-reaper.js';
import { fakeCodexLogin, startCodexLab, type CodexLab } from './codex-lab.js';
import { guardedKimi, startKimiLab, type KimiLab } from './kimi-lab.js';
import { guardedQwen, QWEN_TEST_LIMITS, qwenLogin, startQwenLab, type QwenLab } from './qwen-lab.js';

const exec = promisify(execFile);
const REPO = path.resolve(fileURLToPath(new URL('../../../', import.meta.url)));
const HUMAN = userInfo().homedir;

export type ReadsProvider = 'codex' | 'qwen' | 'kimi';
export interface ReadsLabs { codex: CodexLab; qwen: QwenLab; kimi: KimiLab }

export interface ReadsRunOptions {
  provider: ReadsProvider;
  prompt: string;
  /** Текст запуска (`agentRunPrompt`). */
  system: string;
  /** Все встроенные инструменты оставлены: так проверяется, что держит сам профиль. */
  open?: boolean;
  /** Секунды до запуска сервера MCP. */
  serverDelaySec?: number;
  /** Остановить CLI, как это делает `runTurn` при отмене: `SIGTERM`, через 2 с `SIGKILL`. */
  stopAfterMs?: number;
}

/** Адаптер продукта с включёнными обратно встроенными инструментами. */
export function opened(adapter: OwnCliAdapter): OwnCliAdapter {
  const restored = ['shell_tool', 'unified_exec', 'view_image'];
  const args = adapter.args.filter((arg, at) => {
    const value = arg === '--disable' || arg === '--agent-file' ? adapter.args[at + 1]! : arg;
    const after = at > 0 && (adapter.args[at - 1] === '--agent-file' || (adapter.args[at - 1] === '--disable' && restored.includes(arg)));
    return !after && arg !== '--agent-file' && !(arg === '--disable' && restored.includes(value));
  });
  return {
    ...adapter, args,
    seed: (input) => {
      const seed = adapter.seed!(input);
      if (adapter.provider !== 'qwen') return seed;
      const fixed = seed.fixed!.map(file => {
        const settings = JSON.parse(file.text) as { tools: { disabled: string[] } };
        settings.tools.disabled = [];
        return { ...file, text: JSON.stringify(settings) };
      });
      return { ...seed, fixed };
    },
  };
}

export interface ReadsResult {
  code: number | null;
  signal: NodeJS.Signals | null;
  stdout: string;
  stderr: string;
  ms: number;
  record: RunRecord;
  run: OwnSandboxRun;
  /** Сколько процессов добил уборщик после выхода CLI. */
  reaped: number;
  /** Отказы прокси. */
  refused: string[];
}

export interface ReadsStand {
  root: string;
  userHome: string;
  project: string;
  labs: ReadsLabs;
  /** Маршрут запуска настоящего приёмника и его токены. */
  url: string;
  tokens: RunTokens;
  /** Настоящий журнал шагов приёмника. */
  journal: RunJournal;
  cli: Record<ReadsProvider, string>;
  logins: HeldLogins;
  /** Выдуманный вход человека, свежий. */
  signIn(provider: ReadsProvider): Promise<void>;
  /**
   * `prepareOwnSandboxRun` продукта с подменами пробы: дом человека, подставная служба, программа CLI. `productRoots` —
   * корни кода Parley оставлены как у продукта.
   */
  prepare(provider: ReadsProvider, productRoots?: boolean): typeof prepareOwnSandboxRun;
  run(options: ReadsRunOptions): Promise<ReadsResult>;
  close(): Promise<void>;
}

export async function startReadsStand(providers: readonly ReadsProvider[]): Promise<ReadsStand> {
  // Вне репозиториев и вне дома настоящего человека: у папки запуска нет предка с `.git` и `AGENTS.md`, как у дома Parley.
  const root = await fs.realpath(await fs.mkdtemp(path.join(tmpdir(), 'reads-')));
  const userHome = path.join(root, 'user-home');
  const project = path.join(root, 'project');
  const closers: Array<() => Promise<void>> = [];
  const labs = {} as ReadsLabs;
  const cli = {} as Record<ReadsProvider, string>;
  const extra: Record<ReadsProvider, string[]> = { codex: [], qwen: [], kimi: [] };

  await fs.mkdir(path.join(project, 'src'), { recursive: true });
  await fs.writeFile(path.join(project, 'README.md'), 'PROJECT-README-MARKER\n');
  await fs.writeFile(path.join(project, 'src', 'untracked.txt'), 'PROJECT-UNTRACKED-MARKER\n');
  const env = { ...process.env, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1' };
  const git = (...args: string[]) => exec('git', ['-C', project, '-c', 'user.name=T', '-c', 'user.email=t@example.invalid', ...args], { env });
  await git('init', '-q', '-b', 'main');
  await git('add', 'README.md');
  await git('commit', '-q', '-m', 'initial');
  await fs.mkdir(userHome, { recursive: true });
  await fs.writeFile(path.join(userHome, 'human-note.txt'), 'HUMAN-HOME-MARKER\n');

  if (providers.includes('codex')) {
    labs.codex = await startCodexLab(path.join(root, 'lab-codex'));
    closers.push(() => labs.codex.close());
    cli.codex = spawnSync('/usr/bin/which', ['codex'], { encoding: 'utf8' }).stdout.trim();
    extra.codex = [path.dirname(path.dirname(realpathSync(cli.codex)))];
    await fs.mkdir(path.join(userHome, '.codex'), { recursive: true });
  }
  if (providers.includes('qwen')) {
    labs.qwen = await startQwenLab(path.join(root, 'lab-qwen'));
    closers.push(() => labs.qwen.close());
    cli.qwen = await guardedQwen(path.join(root, 'bin-qwen'));
    extra.qwen = [path.dirname(cli.qwen)];
    await fs.mkdir(path.join(userHome, '.qwen'), { recursive: true });
  }
  if (providers.includes('kimi')) {
    labs.kimi = await startKimiLab(path.join(root, 'lab-kimi'));
    closers.push(() => labs.kimi.close());
    cli.kimi = await guardedKimi(path.join(root, 'bin-kimi'));
    extra.kimi = [path.dirname(cli.kimi)];
    for (const folder of ['credentials', 'oauth', 'bin']) await fs.mkdir(path.join(userHome, '.kimi-code', folder), { recursive: true });
    await fs.writeFile(path.join(userHome, '.kimi-code', 'device_id'), 'fake-device-id-0123456789abcdef');
    await fs.writeFile(path.join(userHome, '.kimi-code', 'region'), 'mainland-cn');
  }

  const tokens = createRunTokens();
  const silent = { debug: () => {}, info: () => {}, warn: () => {}, error: () => {} };
  const db = openMemoryDb();
  // Записей запусков в стенде нет — шаг ссылался бы в пустоту.
  db.exec('PRAGMA foreign_keys = OFF');
  const journal = createRunJournal(db, () => {}, () => {});
  closers.push(async () => journal.stop());
  const routes = createRunEndpoint({ log: silent, tokens, journal, tool: createRunTools() }).routes();
  const server: Server = createServer((req, res) => {
    const handler = routes[req.url ?? ''];
    if (handler === undefined) { res.writeHead(404).end(); return; }
    handler(req, res);
  });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  const port = (server.address() as AddressInfo).port;
  closers.push(() => new Promise(resolve => { server.closeAllConnections(); server.close(() => resolve()); }));

  const logins = createHeldLogins({
    root: path.join(root, 'own-login'), context: { home: userHome, env: process.env }, log: silent,
    extraProfile: QWEN_TEST_LIMITS,
  });
  const url = `http://127.0.0.1:${port}/agent-run`;

  async function signIn(provider: ReadsProvider): Promise<void> {
    if (provider === 'codex') await fs.writeFile(path.join(userHome, '.codex', 'auth.json'), fakeCodexLogin(), { mode: 0o600 });
    else if (provider === 'qwen') await fs.writeFile(path.join(userHome, '.qwen', 'subscription_credentials.json'), qwenLogin(labs.qwen.issue()), { mode: 0o600 });
    else await fs.writeFile(path.join(userHome, '.kimi-code', 'credentials', 'kimi-code.json'), JSON.stringify(labs.kimi.issue()), { mode: 0o600 });
  }

  const prepare = (provider: ReadsProvider, productRoots?: boolean): typeof prepareOwnSandboxRun => async (input) => {
    const caLab: { ca: string; startProxy: CodexLab['startProxy'] } = labs[provider];
    // Корни Parley целиком открыли бы и лишнее: только код сервера, node и программа CLI.
    const code = productRoots === true ? input.extraRead ?? [] : [path.dirname(path.dirname(process.execPath)), path.join(REPO, 'node_modules'), path.join(REPO, 'packages', 'core')];
    const extraRead = [...code, ...extra[provider]];
    const prepared = await prepareOwnSandboxRun({ ...input, home: userHome, startProxy: caLab.startProxy, extraCa: caLab.ca, extraRead });
    // «Дом человека» в пробе — папка теста, а настоящий дом профиль оставил бы открытым, поэтому он закрыт здесь, кроме
    // node, кода сервера MCP и программы CLI.
    const reopened = [...extraRead, path.join(HUMAN, '.nvm'), path.join(HUMAN, '.local', 'bin'), path.join(HUMAN, '.codex', 'packages'), path.join(HUMAN, '.local', 'lib', 'qwen-code'), path.join(HUMAN, '.kimi-code', 'bin')]
      .filter(entry => entry.startsWith(`${HUMAN}/`));
    await fs.appendFile(path.join(prepared.attempt, OWN_SANDBOX_PROFILE_FILE),
      `(deny file-read-data (subpath ${JSON.stringify(HUMAN)}))\n(allow file-read-data ${reopened.map(entry => `(subpath ${JSON.stringify(entry)})`).join(' ')})\n`);
    return prepared;
  };

  async function run(options: ReadsRunOptions): Promise<ReadsResult> {
    const { provider } = options;
    const runId = `reads-${++count}`;
    const attempt = path.join(root, 'agents', 'runs', runId);
    const clone = path.join(attempt, 'work');
    // Папка временных файлов CLI — в `state`: рабочая папка остаётся пустой.
    const tmp = path.join(attempt, 'state', 'tmp');
    await fs.mkdir(clone, { recursive: true });
    await fs.mkdir(tmp, { recursive: true });
    const token = tokens.issue({ runId, agent: 'probe', projectPath: project, tools: runToolNames(['files', 'git']) });
    const delay = options.serverDelaySec === undefined ? {}
      : { command: '/bin/sh', args: ['-c', `sleep ${options.serverDelaySec}; exec "$@"`, 'sh', process.execPath, MCP_SERVER_ENTRY] };
    const built = agentReadAdapter(PROVIDERS[provider], {
      url, token, ...delay, system: options.system, prompt: options.prompt, model: null, state: path.join(attempt, 'state'),
    })!;
    const adapter = options.open === true ? opened(built) : built;
    await signIn(provider);
    const prepared = await prepare(provider)({
      adapter, clonePath: clone, projectPath: project, hostPort: port, inherited: process.env,
      planEnv: { TMPDIR: tmp }, cli: cli[provider], args: adapter.args, headless: true,
      // Как у хоста: проба версии Codex решает, отдать ли инструменты модели сразу.
      directTools: true,
      ...(adapter.login.held === undefined ? {} : { logins }),
    });

    const started = Date.now();
    const child = spawn(prepared.command, prepared.args, { cwd: prepared.cwd, env: prepared.env, stdio: ['ignore', 'pipe', 'pipe'] });
    let stdout = '';
    let stderr = '';
    child.stdout!.setEncoding('utf8').on('data', (chunk: string) => { stdout += chunk; });
    child.stderr!.setEncoding('utf8').on('data', (chunk: string) => { stderr += chunk; });
    let hard: NodeJS.Timeout | undefined;
    const timer = setTimeout(() => {
      child.kill('SIGTERM');
      hard = setTimeout(() => child.kill('SIGKILL'), 2_000);
    }, options.stopAfterMs ?? 60_000);
    // `exit`, а не `close`: трубу может держать процесс, переживший CLI, — его добивает уборщик ниже.
    const exit = await new Promise<{ code: number | null; signal: NodeJS.Signals | null }>(resolve => {
      child.on('exit', (code, signal) => resolve({ code, signal }));
    });
    clearTimeout(timer);
    clearTimeout(hard);
    const ms = Date.now() - started;
    const reap = await reapOwnSandbox(prepared.runService);
    if (!reap.ok) throw new Error(`reads lab: ${reap.error}`);
    const refused = prepared.proxy.refusals().map(refusal => refusal.target);
    await prepared.finish({ exitCode: exit.code ?? -1 });
    child.stdout!.destroy();
    child.stderr!.destroy();
    tokens.revoke(runId);
    return { ...exit, stdout, stderr, ms, record: tokens.take(runId), run: prepared, reaped: reap.killed, refused };
  }
  let count = 0;

  return {
    root, userHome, project, labs, url, tokens, journal, cli, logins, signIn, prepare, run,
    close: async () => {
      logins.stop();
      for (const close of closers.reverse()) await close();
      await fs.rm(root, { recursive: true, force: true });
    },
  };
}
