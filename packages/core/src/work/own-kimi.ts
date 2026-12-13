/**
 * Kimi Code под общей песочницей `own` (задача 12.8 плана этапа 12): вход, который держит хост, засев дома и адаптер.
 * Проверено на Kimi Code 2.8.1 против подставного сервера (`docs/audits/2026-12-12/own-sandbox-12.8.md`).
 *
 * Запуск — `kimi -p` (один ход без окна), а не TUI: под доверенной папкой TUI поднял бы серверы MCP проекта раньше сервера
 * Parley, под недоверенной ждал бы ответа человека. В режиме `-p` настройки MCP и хуки проекта не действуют.
 */

import path from 'node:path';

import { MCP_SERVER_NAME } from '../names.js';
import { AGENT_RUN_MCP_NAME } from '../parley-agents/run-tools.js';
import type { McpStdioServer } from './mcp-config.js';
import type { OwnCliAdapter, OwnHeldToken, OwnLoginAccount, OwnReadRun } from './own-adapter.js';
import { OwnLoginError } from './own-codex.js';

/** Дом Kimi внутри `state`. */
const KIMI_DIR = 'kimi';

// ---- вход ----

/**
 * Две службы Kimi и имена их файлов входа: у `kimi.com` имя короткое, у `kimi.ai` — с меткой адресов (sha256 пары
 * `oauthHost` и `baseUrl`).
 */
const REGIONS = {
  'mainland-cn': { slot: 'kimi-code', api: 'api.kimi.com', auth: 'auth.kimi.com' },
  global: { slot: 'kimi-code-env-0e4f99c69cc27850', api: 'api.kimi.ai', auth: 'auth.kimi.ai' },
} as const;

/** Переменные, которыми человек уводит Kimi на свой адрес: под него нет ни домена прокси, ни имени файла входа. */
const OWN_ADDRESS_ENV = ['KIMI_CODE_BASE_URL', 'KIMI_CODE_OAUTH_HOST', 'KIMI_OAUTH_HOST'];

type KimiRegion = keyof typeof REGIONS;
const REGION_IDS = Object.keys(REGIONS) as KimiRegion[];
const loginFile = (region: KimiRegion): string => path.join('credentials', `${REGIONS[region].slot}.json`);

/**
 * Служба человека: решают файлы входа, файл `region` только выбирает между двумя. Метка бывает старой: Kimi 2.8.1 её не
 * обновляет, `kimi login` в другую службу оставляет её прежней.
 */
function kimiRegion(marker: string | undefined, present: ReadonlySet<string>): KimiRegion {
  const found = REGION_IDS.filter(region => present.has(loginFile(region)));
  if (found[0] === undefined) throw new OwnLoginError('missing', 'there is no Kimi sign-in');
  const region = found.length === 1 ? found[0] : found.find(item => item === marker?.trim());
  if (region === undefined) throw new OwnLoginError('ambiguous', 'there are two Kimi sign-ins and no region file to choose');
  return region;
}

/** Учётная запись по файлам дома Kimi. `device_id` уходит к службе с каждым запросом CLI. */
export function ownKimiAccount(side: Readonly<Record<string, string | undefined>>, env: Readonly<Record<string, string | undefined>>, present: ReadonlySet<string>): OwnLoginAccount {
  if (OWN_ADDRESS_ENV.some(name => (env[name] ?? '') !== '')) throw new OwnLoginError('unsupported', 'Kimi is set to its own address by an environment variable');
  const region = kimiRegion(side.region, present);
  const { api, auth } = REGIONS[region];
  const device = (side.device_id ?? '').trim();
  return {
    file: loginFile(region),
    links: ['credentials', 'oauth'],
    files: [{ to: 'region', text: `${region}\n` }, ...(device === '' ? [] : [{ to: 'device_id', text: device }])],
    secrets: device === '' ? [] : [device],
    domains: [api],
    signIn: auth,
  };
}

/** Порог, с которого Kimi Code обновляет вход сам: 300 секунд или половина срока, что больше. */
const renewThresholdSec = (expiresIn: number): number => Math.max(300, expiresIn * 0.5);

/**
 * Вход для запуска: токен доступа без refresh-токена. `expires_at: 0` — CLI не пытается обновить вход сам и просто
 * отправляет токен; свежий он прочтёт с диска при следующем запросе. Поля перечислены явно: новое поле CLI в копию не попадёт.
 */
export function ownKimiLogin(source: string): OwnHeldToken {
  let login: Record<string, unknown> | null = null;
  // Без `cause`: текст ошибки разбора цитирует начало файла.
  try { login = JSON.parse(source) as Record<string, unknown> | null; } catch { /* ниже — отказ */ }
  if (typeof login !== 'object' || login === null || Array.isArray(login)) throw new OwnLoginError('unsupported', 'the Kimi sign-in file is not readable JSON');
  const { access_token: access, refresh_token: refresh, expires_at: expiresAt, expires_in: expiresIn, scope } = login;
  // Отозванный вход Kimi не удаляет, а стирает: файл остаётся с пустыми токенами.
  if (typeof access !== 'string' || access === '' || typeof refresh !== 'string' || refresh === '') throw new OwnLoginError('missing', 'Kimi is signed out');
  if (typeof expiresAt !== 'number' || !Number.isFinite(expiresAt) || expiresAt <= 0) throw new OwnLoginError('unsupported', 'the Kimi sign-in file has no expiry');
  const lifetime = typeof expiresIn === 'number' && Number.isFinite(expiresIn) ? expiresIn : 0;
  return {
    text: `${JSON.stringify({
      access_token: access, refresh_token: '', expires_at: 0, scope: typeof scope === 'string' ? scope : '', token_type: 'Bearer', expires_in: lifetime,
    }, null, 2)}\n`,
    expiresAt: expiresAt * 1000,
    // На две секунды позже порога CLI: запуск раньше него ничего бы не обновил.
    renewAt: (expiresAt - renewThresholdSec(lifetime) + 2) * 1000,
  };
}

// ---- настройки ----

/**
 * Инструменты Kimi, которых у сессии `own` нет: вопрос человеку, подагенты и задания по расписанию, работа службы (поиск и
 * чтение страниц), фоновые задачи, навыки, план и цели. Остаются файловые, `Bash` и список дел.
 */
export const OWN_KIMI_TOOLS_OFF: readonly string[] = [
  'AskUserQuestion', 'Agent', 'AgentSwarm', 'CronCreate', 'CronDelete', 'CronList', 'FetchURL', 'WebSearch', 'WaitFor',
  'TaskList', 'TaskOutput', 'TaskStop', 'Skill', 'EnterPlanMode', 'ExitPlanMode', 'CreateGoal', 'GetGoal', 'SetGoalBudget', 'UpdateGoal',
];

/**
 * `config.toml` запуска. Список моделей сюда допишет сам CLI (`prelude`). Доверие к папке не задаётся: в недоверенной папке
 * серверы MCP проекта не поднимаются. Фоновых задач нет: `-p` ждал бы их после хода. Слежения за файлами нет: служба
 * FSEvents под профилем закрыта, и CLI падал бы на старте (`EMFILE`).
 */
const kimiConfig = (disabled?: readonly string[]): string => [
  'telemetry = false',
  'builtin_product_skills = false',
  'merge_all_available_skills = false',
  ...(disabled === undefined ? [] : ['', '[tools]', `disabled = [${disabled.map(name => JSON.stringify(name)).join(', ')}]`]),
  '', '[task]', 'keep_alive_on_exit = false', 'bash_auto_background_on_timeout = false', 'print_background_mode = "exit"',
  '', '[watch]', 'enabled = false',
  '',
].join('\n');

export const OWN_KIMI_CONFIG = kimiConfig(OWN_KIMI_TOOLS_OFF);

/** Сколько Kimi ждёт запуск сервера MCP и ответ инструмента: `wait_for` длится до получаса. */
const MCP_STARTUP_MS = 30_000;
const MCP_TOOL_MS = (30 * 60 + 60) * 1000;

/** `mcp.json` запуска: один сервер. */
export const ownKimiMcp = (server: McpStdioServer, name: string = MCP_SERVER_NAME): string => `${JSON.stringify({
  mcpServers: { [name]: { command: server.command, args: server.args, env: server.env, deferred: false, startupTimeoutMs: MCP_STARTUP_MS, toolTimeoutMs: MCP_TOOL_MS } },
}, null, 2)}\n`;

// ---- адаптер ----

export const kimiOwnAdapter: OwnCliAdapter = {
  provider: 'kimi',
  env: ({ state }) => ({ KIMI_CODE_HOME: path.join(state, KIMI_DIR), KIMI_CODE_NO_AUTO_UPDATE: '1', KIMI_DISABLE_TELEMETRY: '1', KIMI_DISABLE_CRON: '1', KIMI_CODE_WATCH: '0' }),
  // Навыки проекта и человека — мимо: папка навыков пустая.
  args: ['--skills-dir', '/var/empty'],
  // Список моделей и адреса службы CLI берёт сам: с токеном доступа `login` делает один запрос и дописывает `config.toml`.
  prelude: ['login'],
  login: {
    files: () => [],
    homeEnv: 'KIMI_CODE_HOME',
    held: {
      folder: '.kimi-code', stateFolder: KIMI_DIR, side: ['region', 'device_id'], logins: REGION_IDS.map(loginFile), account: ownKimiAccount, prepare: ownKimiLogin,
      renew: {
        args: ['login'],
        env: home => ({ HOME: home, KIMI_CODE_HOME: home, KIMI_CODE_NO_AUTO_UPDATE: '1', KIMI_DISABLE_TELEMETRY: '1' }),
        files: [{ to: 'config.toml', text: 'telemetry = false\n' }],
        // Вход отозван: обновление уже кончилось отказом, дальше CLI ждал бы человека с кодом устройства.
        stopOn: 'Opening browser',
      },
    },
  },
  seed: ({ mcp }) => ({
    folders: [path.join(KIMI_DIR, 'sessions')],
    files: [
      { to: path.join(KIMI_DIR, 'config.toml'), text: OWN_KIMI_CONFIG },
      ...(mcp === undefined ? [] : [{ to: path.join(KIMI_DIR, 'mcp.json'), text: mcp }]),
    ],
    secrets: [],
  }),
  feedRoot: ({ state }) => path.join(state, KIMI_DIR, 'sessions'),
  // Домены и домен входа — у учётной записи (`ownKimiAccount`).
  proxy: { domains: [], via: 'env' },
  caEnv: 'NODE_EXTRA_CA_CERTS',
  mcp: 'kimi-native',
  signals: 'kimi-wire',
  readAllow: home => [path.join(home, '.kimi-code', 'bin')],
  secretEnv: [],
};

// ---- запуск чтения (этап 13) ----

/**
 * Файл агента запуска чтения: белый список инструментов — только сервер запуска. Тело CLI раскрывает как шаблон
 * (`${base_prompt}`, `${cwd}`, …), поэтому оно постоянное, а текст запуска идёт сообщением `-p`, где остаётся как есть.
 */
const READ_AGENT = [
  '---', 'name: parley-reads', 'description: Parley reads run', 'tools:', `  - mcp__${AGENT_RUN_MCP_NAME}__*`, '---',
  'You are an unattended Parley agent. Your instructions and task are in the first message.', '',
].join('\n');

/** `kimi -p`: тот же вход, прелюдия и окружение, что у `own`; встроенные инструменты убирает белый список файла агента. */
export function kimiReadAdapter(run: OwnReadRun): OwnCliAdapter {
  const agentFile = path.join(KIMI_DIR, 'reads-agent.md');
  return {
    ...kimiOwnAdapter,
    args: [
      '-p', `${run.system}\n\n${run.prompt}`, '--output-format', 'stream-json', ...kimiOwnAdapter.args,
      '--agent-file', path.join(run.state, agentFile), ...(run.model === null ? [] : ['-m', run.model]),
    ],
    seed: () => ({
      folders: [path.join(KIMI_DIR, 'sessions')],
      files: [
        { to: path.join(KIMI_DIR, 'config.toml'), text: kimiConfig() },
        { to: path.join(KIMI_DIR, 'mcp.json'), text: ownKimiMcp(run.server, AGENT_RUN_MCP_NAME) },
        { to: agentFile, text: READ_AGENT },
      ],
      secrets: [run.token],
    }),
  };
}
