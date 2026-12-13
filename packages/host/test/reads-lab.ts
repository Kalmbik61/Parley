/**
 * Стенд «читающего» запуска Codex, Qwen и Kimi (задача 13.0 плана этапа 13): настоящий CLI под профилем общей песочницы
 * без терминала, трубы вместо pty, пустая рабочая папка, один сервер MCP `parley-agent` с настоящим приёмником и
 * инструментами хоста. Модель и службы — подставные (`codex-lab`, `qwen-lab`, `kimi-lab`), входы выдуманные, дом человека —
 * папка теста. Настоящий дом человека (и `~/.codex`, `~/.qwen`, `~/.kimi-code`, `~/.claude`, `~/.parley` в нём) профиль пробы закрывает
 * на чтение, кроме программ.
 *
 * Настройки запуска здесь (`readsRun`, тексты конфигураций) — предложение для 13.1: собственные адаптеры `own`, у которых
 * заменены аргументы, засев и имя сервера.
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
import {
  AGENT_RUN_MCP_NAME, codexOwnAdapter, kimiOwnAdapter, MCP_SERVER_ENTRY, ownCodexConfig, qwenOwnAdapter, runToolNames,
  type OwnCliAdapter,
} from '@parley/core';
import { createHeldLogins, type HeldLogins } from '../src/own-sandbox/held-login.js';
import { OWN_SANDBOX_PROFILE_FILE, prepareOwnSandboxRun, type OwnSandboxRun } from '../src/own-sandbox/run.js';
import { createRunEndpoint } from '../src/parley-agents/run-endpoint.js';
import { createRunTokens, type RunRecord } from '../src/parley-agents/run-tokens.js';
import { createRunTools } from '../src/parley-agents/run-tools.js';
import { reapOwnSandbox } from '../src/pty/own-reaper.js';
import { fakeCodexLogin, startCodexLab, type CodexLab } from './codex-lab.js';
import { guardedKimi, startKimiLab, type KimiLab } from './kimi-lab.js';
import { guardedQwen, QWEN_TEST_LIMITS, qwenLogin, startQwenLab, type QwenLab } from './qwen-lab.js';

const exec = promisify(execFile);
const REPO = path.resolve(fileURLToPath(new URL('../../../', import.meta.url)));
const HUMAN = userInfo().homedir;

export type ReadsProvider = 'codex' | 'qwen' | 'kimi';
export interface ReadsLabs { codex: CodexLab; qwen: QwenLab; kimi: KimiLab }

/** Имя сервера в CLI и тексты настроек запуска чтения. */
export const READS_SERVER = AGENT_RUN_MCP_NAME;

/** Функции Codex сверх списка `own`: всё, что даёт модели инструмент помимо сервера запуска. */
export const READS_CODEX_DISABLE: readonly string[] = ['shell_tool', 'unified_exec', 'view_image', 'hooks', 'apps', 'image_generation'];
/** Все встроенные инструменты Qwen 0.29.6, которые модель может получить: запуск чтения выключает каждый. */
export const READS_QWEN_OFF: readonly string[] = [
  'ask_user_question', 'agent', 'list_agents', 'send_message', 'cron_create', 'cron_delete', 'cron_list', 'loop_wakeup', 'web_fetch', 'web_search',
  'skill', 'enter_plan_mode', 'exit_plan_mode', 'propose_goal', 'update_goal', 'get_goal', 'enter_worktree', 'exit_worktree',
  'artifact', 'record_artifact', 'report_findings',
  'read_file', 'write_file', 'edit', 'notebook_edit', 'run_shell_command', 'glob', 'grep_search', 'list_directory', 'zoom_image',
  'read_mcp_resource', 'manage_memory', 'search_memory', 'save_memory', 'todo_write', 'monitor', 'task_stop', 'lsp', 'tool_search',
  'structured_output', 'workflow',
];
/** Все встроенные инструменты Kimi 2.8.1, которые может получить модель. */
export const READS_KIMI_OFF: readonly string[] = [
  'AskUserQuestion', 'Agent', 'AgentSwarm', 'CronCreate', 'CronDelete', 'CronList', 'FetchURL', 'WebSearch', 'WaitFor',
  'TaskList', 'TaskOutput', 'TaskStop', 'Skill', 'EnterPlanMode', 'ExitPlanMode', 'CreateGoal', 'GetGoal', 'SetGoalBudget', 'UpdateGoal',
  'Read', 'Write', 'Edit', 'Bash', 'Glob', 'Grep', 'ReadMediaFile', 'TodoList',
];

/**
 * Каталог моделей Codex без инструментов сверх сервера запуска: `apply_patch`, code mode (`exec`, `wait`), сообщения
 * человеку и часы задаёт не `config.toml`, а описание модели. Берётся встроенный каталог установленного CLI.
 */
async function codexCatalog(cli: string, home: string): Promise<string> {
  await fs.mkdir(path.join(home, 'codex'), { recursive: true });
  const { stdout } = await exec(cli, ['debug', 'models', '--bundled'], { env: { HOME: home, CODEX_HOME: path.join(home, 'codex'), PATH: '/usr/bin:/bin' }, maxBuffer: 16 * 1024 * 1024 });
  const bundled = JSON.parse(stdout) as { models: object[] };
  return JSON.stringify({
    ...bundled,
    models: bundled.models.map(model => ({ ...model, apply_patch_tool_type: null, experimental_supported_tools: [], tool_mode: null, multi_agent_version: null, supports_search_tool: false, input_modalities: ['text'] })),
  });
}

const CODEX_QUIET = [
  'web_search="disabled"', 'cli_auth_credentials_store="file"', 'skills.include_instructions=false', 'include_permissions_instructions=false',
  'include_apps_instructions=false', 'include_collaboration_mode_instructions=false', 'include_environment_context=false', 'project_doc_max_bytes=0',
];

/**
 * Запуск чтения: аргументы CLI, выключенные инструменты и файлы. `system` — текст запуска (`agentRunPrompt`): Codex берёт его
 * сообщением разработчика поверх своей инструкции, Qwen и Kimi заменяют им свою системную. `open` — все встроенные
 * инструменты оставлены: так проверяется, что держит сам профиль.
 */
export function readsRun(provider: ReadsProvider, input: { prompt: string; system: string; catalog: string; open?: boolean }): ReadsRunOptions {
  const open = input.open === true;
  if (provider === 'codex') {
    return {
      provider,
      args: [
        'exec', '--json', '--skip-git-repo-check', '--dangerously-bypass-approvals-and-sandbox',
        ...(open ? [] : READS_CODEX_DISABLE.flatMap(feature => ['--disable', feature])),
        ...CODEX_QUIET.flatMap(value => ['-c', value]), '-c', `developer_instructions=${JSON.stringify(input.system)}`, input.prompt,
      ],
      ...(open ? {} : { catalog: input.catalog }),
    };
  }
  if (provider === 'qwen') {
    return {
      provider, disabled: open ? [] : READS_QWEN_OFF,
      args: ['-p', input.prompt, '--output-format', 'stream-json', '--allowed-mcp-server-names', READS_SERVER, '--system-prompt', input.system],
    };
  }
  // Свой профиль агента — белый список: новый инструмент следующей версии в запуск не попадёт.
  const agent = `---\nname: parley-reads\ndescription: Parley reads run\ntools:\n  - mcp__${READS_SERVER}__*\n---\n${input.system}\n`;
  return {
    provider, disabled: open ? [] : READS_KIMI_OFF,
    args: ['-p', input.prompt, '--output-format', 'stream-json', '--skills-dir', '/var/empty', ...(open ? [] : ['--agent-file', '{state}/kimi/reads-agent.md'])],
    ...(open ? {} : { files: [{ to: 'kimi/reads-agent.md', text: agent }] }),
  };
}

/** Сервер MCP запуска: node и скрипт ядра, адрес и токен — в окружении его процесса. */
export interface ReadsServer { command: string; args: string[]; env: Record<string, string> }

/** `[mcp_servers.parley-agent]` для `config.toml` Codex: токен не попадает в argv. */
export function readsCodexConfig(copy: string, server: ReadsServer): string {
  // Codex делает из имени сервера идентификатор JavaScript: `-` становится `_`.
  const namespace = `mcp__${READS_SERVER.replaceAll('-', '_')}`;
  const base = ownCodexConfig({ copy, directTools: true }).replace('["mcp__parley"]', JSON.stringify([namespace]))
    // Устаревший ключ: CLI печатает о нём `item.completed` с типом `error` в поток.
    .replace('multi_agent = false\n', '');
  const env = Object.entries(server.env).map(([key, value]) => `${key} = ${JSON.stringify(value)}`).join(', ');
  return `${base}\n[mcp_servers.${JSON.stringify(READS_SERVER)}]\ncommand = ${JSON.stringify(server.command)}\nargs = ${JSON.stringify(server.args)}\nenv = { ${env} }\nrequired = true\nstartup_timeout_sec = 15\ntool_timeout_sec = 120\ndefault_tools_approval_mode = "approve"\n`;
}

/** Системные настройки Qwen запуска чтения (прокси дописывает засев адаптера `own`). */
export function readsQwenSettings(server: ReadsServer, disabled: readonly string[]): string {
  return JSON.stringify({
    general: { enableAutoUpdate: false, batchAutoCollect: false, preventSystemSleep: false, terminalBell: false },
    privacy: { usageStatisticsEnabled: false }, telemetry: { enabled: false },
    memory: { enableManagedAutoMemory: false, enableManagedAutoDream: false, enableTeamMemory: false },
    agents: { crossSessionMessaging: false },
    model: { catalogRefresh: false },
    tools: {
      approvalMode: 'yolo', toolSearch: { enabled: false }, webSearch: { enabled: false }, disabled,
      shell: { enableInteractiveShell: false }, sandbox: false, core: [], discoveryCommand: '', callCommand: '',
    },
    experimental: { cron: false, artifact: false, generatedUi: false, emitToolUseSummaries: false },
    ui: { enableFollowupSuggestions: false },
    security: { auth: { selectedType: 'qwen-subscription', enforcedType: 'qwen-subscription' } },
    mcp: { allowed: [READS_SERVER] },
    mcpServers: { [READS_SERVER]: { ...server, trust: true, timeout: 120_000 } },
    disableAllHooks: true,
  }, null, 2);
}

/** `mcp.json` Kimi запуска чтения. */
export const readsKimiMcp = (server: ReadsServer): string => JSON.stringify({
  mcpServers: { [READS_SERVER]: { ...server, deferred: false, startupTimeoutMs: 30_000, toolTimeoutMs: 120_000 } },
}, null, 2);

export const readsKimiConfig = (disabled: readonly string[]): string => [
  'telemetry = false', 'builtin_product_skills = false', 'merge_all_available_skills = false',
  '', '[tools]', `disabled = [${disabled.map(name => JSON.stringify(name)).join(', ')}]`,
  '', '[task]', 'keep_alive_on_exit = false', 'bash_auto_background_on_timeout = false', 'print_background_mode = "exit"',
  '', '[watch]', 'enabled = false', '',
].join('\n');

export interface ReadsRunOptions {
  provider: ReadsProvider;
  /** Аргументы CLI: всё после имени программы; `{state}` — папка `state` запуска. */
  args: string[];
  /** Выключенные инструменты настройки запуска (Qwen: `tools.disabled`, Kimi: `[tools] disabled`). */
  disabled?: readonly string[];
  /** Codex: свой каталог моделей (`model_catalog_json`). */
  catalog?: string;
  /** Ещё файлы дома CLI (путь внутри `state`). */
  files?: ReadonlyArray<{ to: string; text: string }>;
  /** Секунды до запуска сервера MCP. */
  serverDelaySec?: number;
  /** Остановить CLI, как это делает `runTurn` при отмене: `SIGTERM`, через 2 с `SIGKILL`. */
  stopAfterMs?: number;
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
  /** Каталог моделей Codex для запуска чтения; без Codex — пустая строка. */
  codexCatalog: string;
  run(options: ReadsRunOptions): Promise<ReadsResult>;
  close(): Promise<void>;
}

/** Адаптер `own` без своих аргументов и файла проекта: папка запуска чтения остаётся пустой. */
function bare(own: OwnCliAdapter): OwnCliAdapter {
  const adapter = { ...own, args: [] };
  delete adapter.project;
  return adapter;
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
  let catalog = '';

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
    catalog = await codexCatalog(cli.codex, path.join(root, 'catalog'));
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
  const routes = createRunEndpoint({ log: silent, tokens, tool: createRunTools() }).routes();
  const server: Server = createServer((req, res) => {
    const handler = routes[req.url ?? ''];
    if (handler === undefined) { res.writeHead(404).end(); return; }
    handler(req, res);
  });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  const port = (server.address() as AddressInfo).port;
  closers.push(() => new Promise(resolve => { server.closeAllConnections(); server.close(() => resolve()); }));

  let logins: HeldLogins | undefined;
  let count = 0;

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
    const plain: ReadsServer = {
      command: process.execPath, args: [MCP_SERVER_ENTRY],
      env: { PARLEY_AGENT_RUN_URL: `http://127.0.0.1:${port}/agent-run`, PARLEY_AGENT_RUN_TOKEN: token },
    };
    const mcpServer: ReadsServer = options.serverDelaySec === undefined ? plain
      : { ...plain, command: '/bin/sh', args: ['-c', `sleep ${options.serverDelaySec}; exec "$@"`, 'sh', plain.command, ...plain.args] };

    const more = options.files ?? [];
    let adapter: OwnCliAdapter;
    let mcp: string | undefined;
    let caLab: { ca: string; startProxy: CodexLab['startProxy'] };
    if (provider === 'codex') {
      await fs.writeFile(path.join(userHome, '.codex', 'auth.json'), fakeCodexLogin(), { mode: 0o600 });
      adapter = {
        ...bare(codexOwnAdapter),
        seed: ({ copy, env: runEnv }) => {
          const key = options.catalog === undefined ? '' : `model_catalog_json = ${JSON.stringify(path.join(runEnv['CODEX_HOME']!, 'models.json'))}\n`;
          return {
            folders: ['codex/sessions'],
            files: [
              { to: 'codex/config.toml', text: `${key}${readsCodexConfig(copy, mcpServer)}` },
              ...(options.catalog === undefined ? [] : [{ to: 'codex/models.json', text: options.catalog }]), ...more,
            ],
            secrets: [token],
          };
        },
      };
      caLab = labs.codex;
    } else if (provider === 'qwen') {
      await fs.writeFile(path.join(userHome, '.qwen', 'subscription_credentials.json'), qwenLogin(labs.qwen.issue()), { mode: 0o600 });
      adapter = {
        ...bare(qwenOwnAdapter),
        seed: (input) => { const seed = qwenOwnAdapter.seed!(input); return { ...seed, files: [...more], secrets: [token] }; },
      };
      mcp = readsQwenSettings(mcpServer, options.disabled ?? []);
      caLab = labs.qwen;
    } else {
      await fs.writeFile(path.join(userHome, '.kimi-code', 'credentials', 'kimi-code.json'), JSON.stringify(labs.kimi.issue()), { mode: 0o600 });
      adapter = {
        ...bare(kimiOwnAdapter),
        seed: ({ mcp: text }) => ({
          folders: ['kimi/sessions'],
          files: [{ to: 'kimi/config.toml', text: readsKimiConfig(options.disabled ?? []) }, { to: 'kimi/mcp.json', text: text! }, ...more],
          secrets: [token],
        }),
      };
      mcp = readsKimiMcp(mcpServer);
      caLab = labs.kimi;
    }
    if (adapter.login.held !== undefined) {
      logins ??= createHeldLogins({
        root: path.join(root, 'own-login'), context: { home: userHome, env: process.env }, log: silent,
        extraProfile: QWEN_TEST_LIMITS,
      });
    }

    // Корни Parley целиком открыли бы и лишнее: только код сервера, node и программа CLI.
    const extraRead = [path.dirname(path.dirname(process.execPath)), path.join(REPO, 'node_modules'), path.join(REPO, 'packages', 'core'), ...extra[provider]];
    const prepared = await prepareOwnSandboxRun({
      adapter, clonePath: clone, projectPath: project, hostPort: port, inherited: process.env,
      planEnv: { TMPDIR: tmp }, cli: cli[provider], args: options.args.map(arg => arg.replaceAll('{state}', path.join(attempt, 'state'))), home: userHome,
      ...(mcp === undefined ? {} : { mcp }),
      ...(logins === undefined || adapter.login.held === undefined ? {} : { logins }),
      startProxy: caLab.startProxy, extraCa: caLab.ca,
      extraRead,
    });

    // Без терминала: `sh -c <обёртка> sh` перед аргументами `sandbox-exec` и правило `TTY` в профиле убираются. И ещё:
    // «дом человека» в пробе — папка теста, а настоящий дом профиль оставил бы открытым, поэтому он закрыт здесь, кроме
    // node, кода сервера MCP и программы CLI.
    const profileFile = path.join(prepared.attempt, OWN_SANDBOX_PROFILE_FILE);
    const reopened = [...extraRead, path.join(HUMAN, '.nvm'), path.join(HUMAN, '.local', 'bin'), path.join(HUMAN, '.codex', 'packages'), path.join(HUMAN, '.local', 'lib', 'qwen-code'), path.join(HUMAN, '.kimi-code', 'bin')]
      .filter(entry => entry.startsWith(`${HUMAN}/`));
    const profile = (await fs.readFile(profileFile, 'utf8')).split('\n').filter(line => !line.includes('(param "TTY")')).join('\n')
      + `(deny file-read-data (subpath ${JSON.stringify(HUMAN)}))\n(allow file-read-data ${reopened.map(entry => `(subpath ${JSON.stringify(entry)})`).join(' ')})\n`;
    await fs.writeFile(profileFile, profile);

    const started = Date.now();
    const child = spawn('/usr/bin/sandbox-exec', prepared.args.slice(3), { cwd: prepared.cwd, env: prepared.env, stdio: ['ignore', 'pipe', 'pipe'] });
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

  return {
    root, userHome, project, labs, codexCatalog: catalog, run,
    close: async () => {
      logins?.stop();
      for (const close of closers.reverse()) await close();
      await fs.rm(root, { recursive: true, force: true });
    },
  };
}
