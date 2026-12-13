/**
 * Qwen Code под общей песочницей `own` (задача 12.9 плана этапа 12): вход, который держит хост, настройки запуска и адаптер.
 * Проверено на Qwen Code 0.29.6 против подставного сервера (`docs/audits/2026-12-12/own-sandbox-12.9.md`).
 *
 * Запуск — `qwen -p` (один ход без окна): окно CLI следит за папкой бесед, а служба слежения под профилем закрыта.
 */

import path from 'node:path';

import { MCP_SERVER_NAME } from '../names.js';
import { AGENT_RUN_MCP_NAME } from '../parley-agents/run-tools.js';
import type { McpStdioServer } from './mcp-config.js';
import type { OwnCliAdapter, OwnHeldToken, OwnLoginAccount, OwnReadRun } from './own-adapter.js';
import { OwnLoginError, OwnProjectFileError } from './own-codex.js';
import { QWEN_HOOK_EVENTS, QWEN_SYSTEM_SETTINGS_ENV } from './qwen-settings-file.js';
import { feedHook, HOOK_TOKEN_ENV } from './settings-file.js';

/** Дом Qwen внутри `state`. */
const QWEN_DIR = 'qwen';
/** Системные настройки запуска в папке попытки: сильнее настроек человека и проекта, для агента только на чтение. */
const SYSTEM_FILE = 'qwen-system.json';
/** Настройки Qwen внутри проекта, относительно его корня. */
const PROJECT_SETTINGS = path.join('.qwen', 'settings.json');
const LOGIN_FILE = 'subscription_credentials.json';
/** Оба адреса записаны в самом CLI, настройки для них нет. */
const API_HOST = 'api.qwen.ai';
const AUTH_HOST = 'auth.qwen.ai';

type Json = Record<string, unknown>;
const record = (value: unknown): Json | null => (typeof value === 'object' && value !== null && !Array.isArray(value) ? value as Json : null);
const text = (value: unknown): string => (typeof value === 'string' ? value : '');

// ---- вход ----

/** Вместо refresh-токена: пустое поле CLI не принимает. Короче предела поиска секретов — слово может стоять и в самом проекте. */
export const OWN_QWEN_NO_REFRESH = 'not-in-sandbox';
/** Qwen обновляет вход сам, когда до срока остаётся 30 секунд. На две секунды позже: служебный запуск раньше ничего бы не сделал. */
const RENEW_BEFORE_MS = 28_000;
const YEAR_MS = 365 * 24 * 60 * 60 * 1000;

const account: OwnLoginAccount = { file: LOGIN_FILE, links: [], files: [], secrets: [], domains: [API_HOST], signIn: AUTH_HOST };

/**
 * Вход для запуска: токен доступа без refresh-токена. Срок отодвинут на год — CLI внутри песочницы вход не обновляет и просто
 * отправляет токен; свежий он прочтёт с диска при следующем запросе. Поля перечислены явно: новое поле CLI в копию не попадёт.
 */
export function ownQwenLogin(source: string): OwnHeldToken {
  let login: Json | null = null;
  // Без `cause`: текст ошибки разбора цитирует начало файла.
  try { login = record(JSON.parse(source)); } catch { /* ниже — отказ */ }
  if (login === null) throw new OwnLoginError('unsupported', 'the Qwen sign-in file is not readable JSON');
  const tokens = record(login.tokens);
  const access = text(tokens?.access_token);
  if (access === '' || text(tokens?.refresh_token) === '') throw new OwnLoginError('missing', 'Qwen Code is signed out');
  if (login.baseUrl !== `https://${AUTH_HOST}`) throw new OwnLoginError('unsupported', 'the Qwen sign-in belongs to another service');
  const expiresAt = tokens?.expiresAt;
  if (typeof expiresAt !== 'number' || !Number.isFinite(expiresAt) || expiresAt <= 0) throw new OwnLoginError('unsupported', 'the Qwen sign-in file has no expiry');
  const { revision, baseUrl, clientId, models, modelMetadata, scenes } = login;
  return {
    text: `${JSON.stringify({
      revision, baseUrl, clientId, models, modelMetadata, scenes,
      tokens: {
        access_token: access, refresh_token: OWN_QWEN_NO_REFRESH, token_type: 'Bearer', scope: text(tokens?.scope),
        expires_in: tokens?.expires_in, expiresAt: expiresAt + YEAR_MS,
      },
    }, null, 2)}\n`,
    expiresAt,
    renewAt: expiresAt - RENEW_BEFORE_MS,
  };
}

// ---- настройки ----

/**
 * Инструменты Qwen, которых у сессии `own` нет: вопрос человеку, подагенты и задания по расписанию, работа службы (поиск и
 * чтение страниц), навыки, план, цели, рабочие копии и отчёты. Остаются файловые и командная строка.
 */
export const OWN_QWEN_TOOLS_OFF: readonly string[] = [
  'ask_user_question', 'agent', 'list_agents', 'send_message', 'cron_create', 'cron_delete', 'cron_list', 'loop_wakeup', 'web_fetch', 'web_search',
  'skill', 'enter_plan_mode', 'exit_plan_mode', 'propose_goal', 'update_goal', 'get_goal', 'enter_worktree', 'exit_worktree',
  'artifact', 'record_artifact', 'report_findings',
];

/** Общее у запуска агента и служебного запуска: без обновления CLI, телеметрии, чужого каталога моделей, памяти и связи между сессиями. */
const QUIET = {
  general: { enableAutoUpdate: false, batchAutoCollect: false, preventSystemSleep: false, terminalBell: false },
  privacy: { usageStatisticsEnabled: false },
  telemetry: { enabled: false },
  memory: { enableManagedAutoMemory: false, enableManagedAutoDream: false, enableTeamMemory: false },
  agents: { crossSessionMessaging: false },
};

/** Сколько Qwen ждёт ответ инструмента: `wait_for` длится до получаса. */
const MCP_TOOL_MS = (30 * 60 + 60) * 1000;

/**
 * Системные настройки запуска: сервер Parley, хуки к хосту и то, что не должен менять проект (его настройки слабее этих).
 * Прокси дописывает засев: его порт известен только там. Хуки — только HTTP: журнал сессии за процесс пишет хост.
 */
export function ownQwenSettings(server: McpStdioServer, hookUrl: string): string {
  return qwenSettings({ name: MCP_SERVER_NAME, server, disabled: OWN_QWEN_TOOLS_OFF, hookUrl });
}

/** Настройки запуска с одним сервером MCP. Без `hookUrl` хуков нет вовсе (запуск чтения). */
function qwenSettings({ name, server, disabled, hookUrl }: { name: string; server: McpStdioServer; disabled: readonly string[]; hookUrl?: string }): string {
  return `${JSON.stringify({
    ...QUIET,
    model: { catalogRefresh: false },
    tools: {
      approvalMode: 'yolo', toolSearch: { enabled: false }, webSearch: { enabled: false }, disabled,
      // Свой терминал для команд под профилем не открыть.
      shell: { enableInteractiveShell: false },
      // Проект мог бы задать: свою песочницу, белый список инструментов и программу, которую CLI запускает на старте.
      sandbox: false, core: [], discoveryCommand: '', callCommand: '',
    },
    experimental: { cron: false, artifact: false, generatedUi: false, emitToolUseSummaries: false },
    ui: { enableFollowupSuggestions: false },
    security: { auth: { selectedType: 'qwen-subscription', enforcedType: 'qwen-subscription' }, ...(hookUrl === undefined ? {} : { allowedHttpHookUrls: [hookUrl] }) },
    // Одного флага `--allowed-mcp-server-names` мало: при смене настроек на ходу CLI оставляет из него то, что есть и в этом списке.
    mcp: { allowed: [name] },
    mcpServers: { [name]: { command: server.command, args: server.args, env: server.env, trust: true, timeout: MCP_TOOL_MS } },
    disableAllHooks: hookUrl === undefined,
    ...(hookUrl === undefined ? {} : { hooks: Object.fromEntries(QWEN_HOOK_EVENTS.map(event => [event, [{ hooks: [feedHook(hookUrl, event, HOOK_TOKEN_ENV)] }]])) }),
  }, null, 2)}\n`;
}

// ---- настройки проекта ----

/** Инструменты Parley, без которых агент не сдаст работу. */
const OWN_TOOLS = ['report', 'check_inbox', 'wait_for'].map(name => `mcp__${MCP_SERVER_NAME}__${name}`);

/** Задевает ли запрет инструменты Parley. Правило с аргументами (`имя(…)`) и одиночную `*` сам CLI к ним не применяет. */
function bansParley(rule: unknown): boolean {
  if (typeof rule !== 'string' || !rule.startsWith('mcp__') || rule.includes('(')) return false;
  if (rule === `mcp__${MCP_SERVER_NAME}`) return true;
  const pattern = new RegExp(`^${rule.split('*').map(part => part.replace(/[.+?^${}()|[\]\\]/g, '\\$&')).join('.*')}$`);
  return OWN_TOOLS.some(name => pattern.test(name));
}

/** Задевает ли сервер Parley образец из `mcp.excluded`: этот список складывается из всех настроек, системные его не перебьют. */
function excludesParley(pattern: unknown): boolean {
  return typeof pattern === 'string' && new RegExp(`^${pattern.replace(/[.+^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*').replace(/\?/g, '.')}$`).test(MCP_SERVER_NAME);
}

/**
 * Настройки Qwen проекта: запреты в них — воля человека и остаются, но запрет инструмента Parley сделал бы запуск пустым.
 * Битый файл CLI заменил бы своим, и замена ушла бы в ветку. Разбор — как у CLI: BOM и комментарии можно, запятую в конце — нет.
 */
export function assertQwenProject(source: string): void {
  let settings: Json | null = null;
  try {
    settings = record(JSON.parse(source.replace(/^\uFEFF/, '').replace(/"(?:\\.|[^"\\])*"|\/\/[^\n]*|\/\*[\s\S]*?\*\//g, part => (part.startsWith('"') ? part : ' '))));
  } catch { /* ниже — отказ: текст ошибки разбора цитирует файл */ }
  if (settings === null) throw new OwnProjectFileError('json', PROJECT_SETTINGS, `the project file ${PROJECT_SETTINGS} is not valid JSON; fix it or remove it`);
  const tools = record(settings.tools);
  for (const [key, value] of [
    ['permissions.deny', record(settings.permissions)?.deny], ['tools.exclude', tools?.exclude], ['excludeTools', settings.excludeTools], ['tools.disabled', tools?.disabled],
    ['mcp.excluded', record(settings.mcp)?.excluded],
  ] as const) {
    const rule = (Array.isArray(value) ? value : []).find(key === 'mcp.excluded' ? excludesParley : bansParley);
    if (rule !== undefined) throw new OwnProjectFileError('forbids', PROJECT_SETTINGS, `the project file ${PROJECT_SETTINGS} forbids the Parley tools (${key}: ${String(rule)}); the agent could not hand in the work`, `${key}: ${String(rule)}`);
  }
}

// ---- адаптер ----

/** Метод обновляет вход и список моделей; сессии и запроса к модели при этом нет. Он внутренний: в новой версии CLI может пропасть. */
const RELOAD = 'qwen/control/workspace/model-providers/reload';

export const qwenOwnAdapter: OwnCliAdapter = {
  provider: 'qwen',
  env: ({ state }) => ({
    QWEN_HOME: path.join(state, QWEN_DIR), [QWEN_SYSTEM_SETTINGS_ENV]: path.join(path.dirname(state), SYSTEM_FILE),
    // Старт ждёт сервер Parley: иначе первый запрос мог бы уйти без `report`.
    QWEN_CODE_LEGACY_MCP_BLOCKING: '1',
    QWEN_CODE_SUPPRESS_YOLO_WARNING: '1',
    // Причину сбоя хост узнаёт по тексту CLI, а тот переводит его на язык системы. Язык ответов агента от этого не зависит.
    QWEN_CODE_LANG: 'en',
  }),
  // Серверы MCP проекта складываются с нашими, настройкой их не снять.
  args: ['--allowed-mcp-server-names', MCP_SERVER_NAME],
  project: { file: PROJECT_SETTINGS, args(source) { assertQwenProject(source); return []; }, restore: true },
  login: {
    files: () => [],
    homeEnv: 'QWEN_HOME',
    held: {
      folder: '.qwen', stateFolder: QWEN_DIR, side: [], logins: [LOGIN_FILE], account: () => account, prepare: ownQwenLogin, delivery: 'writer',
      install: '/.local/lib/qwen-code/bin/qwen',
      renew: {
        // Без `--safe-mode` CLI поднял бы расширения, серверы и хуки человека и дописал бы его настройки.
        args: ['--acp', '--safe-mode'],
        env: ({ cliHome, service }) => ({
          HOME: service, TMPDIR: service, QWEN_HOME: cliHome, QWEN_RUNTIME_DIR: path.join(service, 'run'), [QWEN_SYSTEM_SETTINGS_ENV]: path.join(service, SYSTEM_FILE),
        }),
        files: [{ to: SYSTEM_FILE, text: `${JSON.stringify({
          ...QUIET, model: { catalogRefresh: false }, disableAllHooks: true, mcp: { allowed: [] }, security: { auth: { selectedType: 'qwen-subscription' } },
        }, null, 2)}\n` }],
        writes: String.raw`/subscription_credentials\.json(\.lock|\.[0-9a-f]+\.tmp)?$`,
        // Установка одной папкой: свой Node и оболочка запуска.
        programs: String.raw`/qwen-code/(bin/qwen|node/bin/node)$`,
        input: cwd => [
          { id: 1, method: 'initialize', params: { protocolVersion: 1, clientCapabilities: {} } },
          { id: 2, method: RELOAD, params: { cwd, refreshModels: true } },
        ].map(message => `${JSON.stringify({ jsonrpc: '2.0', ...message })}\n`).join(''),
        answer: '"id":2',
      },
    },
  },
  seed: ({ env, mcp }) => ({
    folders: [path.join(QWEN_DIR, 'projects')],
    files: [],
    fixed: [{ name: SYSTEM_FILE, text: `${JSON.stringify({ ...JSON.parse(mcp ?? '{}') as Json, proxy: env.HTTPS_PROXY }, null, 2)}\n` }],
    secrets: [],
  }),
  feedRoot: ({ state }) => path.join(state, QWEN_DIR, 'projects'),
  // Домены и домен входа — у учётной записи.
  proxy: { domains: [], via: 'env' },
  caEnv: 'NODE_EXTRA_CA_CERTS',
  mcp: 'qwen-system-settings',
  signals: 'qwen-hook',
  readAllow: home => [path.join(home, '.local', 'lib', 'qwen-code')],
  secretEnv: [],
};

// ---- запуск чтения (этап 13) ----

/** Запуск чтения выключает и то, что у `own` остаётся: файлы, командную строку, память и прочие встроенные инструменты 0.29.6. */
const READ_TOOLS_OFF: readonly string[] = [
  ...OWN_QWEN_TOOLS_OFF,
  'read_file', 'write_file', 'edit', 'notebook_edit', 'run_shell_command', 'glob', 'grep_search', 'list_directory', 'zoom_image',
  'read_mcp_resource', 'manage_memory', 'search_memory', 'save_memory', 'todo_write', 'monitor', 'task_stop', 'lsp', 'tool_search',
  'structured_output', 'workflow',
];

/** `qwen -p`: тот же вход и окружение, что у `own`; настройки с токеном — в папке попытки, для CLI только на чтение. */
export function qwenReadAdapter(run: OwnReadRun): OwnCliAdapter {
  const settings = qwenSettings({ name: AGENT_RUN_MCP_NAME, server: run.server, disabled: READ_TOOLS_OFF });
  const adapter: OwnCliAdapter = {
    ...qwenOwnAdapter,
    args: [
      '-p', run.prompt, '--output-format', 'stream-json', '--allowed-mcp-server-names', AGENT_RUN_MCP_NAME,
      // Предел ходов — как у Claude.
      '--system-prompt', run.system, '--max-session-turns', '100', ...(run.model === null ? [] : ['--model', run.model]),
    ],
    seed: input => ({ ...qwenOwnAdapter.seed!({ ...input, mcp: settings }), secrets: [run.token] }),
  };
  delete adapter.project;
  return adapter;
}
