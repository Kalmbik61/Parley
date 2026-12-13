/**
 * Codex под общей песочницей `own` (задача 12.7 плана этапа 12): вход без refresh-токена, минимальный `config.toml` и
 * адаптер. Проверено на Codex 0.177.1 против подставного API (`docs/audits/2026-12-12/own-sandbox-12.7.md`).
 */

import path from 'node:path';
import { parse } from 'smol-toml';

import { MCP_SERVER_NAME } from '../names.js';
import { AGENT_RUN_MCP_NAME } from '../parley-agents/run-tools.js';
import { OWN_COPY_MAX_MINUTES } from './board-dispatch.js';
import { CODEX_MCP_TOOL_TIMEOUT_SEC, OWN_CODEX_MCP_STARTUP_TIMEOUT_SEC, tomlString } from './mcp-config.js';
import type { OwnCliAdapter, OwnReadRun } from './own-adapter.js';

/** Дом Codex внутри `state`. */
const CODEX_DIR = 'codex';
/** Настройки Codex внутри проекта, относительно его корня. */
const PROJECT_CONFIG = path.join('.codex', 'config.toml');

// ---- вход ----

/** Почему вход человека не годится запуску `own`: файла нет или его нельзя читать, вид входа не тот, срок не покрывает запуск, сама программа стоит не там, где её ждёт профиль. */
export type OwnLoginProblem = 'missing' | 'unsafe' | 'unsupported' | 'expired' | 'ambiguous' | 'install';

/** Отказ входа. Значений файла входа в тексте нет: ошибка уходит в журнал хоста и на карточку. */
export class OwnLoginError extends Error {
  readonly problem: OwnLoginProblem;
  constructor(problem: OwnLoginProblem, message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = 'OwnLoginError';
    this.problem = problem;
  }
}

/**
 * Файл настроек CLI в самом проекте не даёт начать запуск: повтор не поможет, пока его не исправит человек. Код и
 * значения — чтобы хост назвал причину на языке человека; содержимого файла в тексте нет.
 */
export class OwnProjectFileError extends Error {
  constructor(readonly problem: 'json' | 'toml' | 'forbids' | 'server' | 'unsafe', readonly file: string, message: string, readonly detail = '') {
    super(message);
  }
}

/**
 * Запас срока токена доступа сверх предела запуска. Codex 0.177.1 обновляет вход заранее, минут за пять до `exp`, а копия
 * обновиться не может: токен должен остаться свежим до последней минуты запуска, считая подготовку и расхождение часов.
 */
export const OWN_LOGIN_MARGIN_MINUTES = 15;

const record = (value: unknown): Record<string, unknown> | null =>
  typeof value === 'object' && value !== null && !Array.isArray(value) ? value as Record<string, unknown> : null;
const text = (value: unknown): string | null => typeof value === 'string' && value !== '' ? value : null;

/** `exp` JWT в миллисекундах; подпись не проверяется — это дело сервера. */
function jwtExpiry(token: string): number | null {
  try {
    const exp = record(JSON.parse(Buffer.from(token.split('.')[1] ?? '', 'base64url').toString('utf8')))?.exp;
    return typeof exp === 'number' && Number.isFinite(exp) ? exp * 1000 : null;
  } catch {
    return null;
  }
}

/**
 * Копия `auth.json` для запуска `own`: вход через ChatGPT без refresh-токена. Поле остаётся пустой строкой: без него Codex
 * файл не разбирает. Поля перечислены явно, поэтому новое поле CLI (в нём мог бы оказаться другой долгий секрет) и ключ API
 * в копию не попадают. Обнови Codex вход внутри песочницы — вход человека стал бы недействительным (Р4 спеки).
 */
export function ownCodexLogin(source: string, now: number): string {
  let auth: Record<string, unknown> | null;
  // Без `cause`: текст ошибки разбора цитирует начало файла.
  try { auth = record(JSON.parse(source)); } catch { auth = null; }
  if (auth === null) throw new OwnLoginError('unsupported', 'the Codex sign-in file is not readable JSON');
  const tokens = record(auth.tokens);
  const mode = auth.auth_mode;
  const access = text(tokens?.access_token);
  const id = text(tokens?.id_token);
  const account = text(tokens?.account_id);
  if ((mode !== undefined && mode !== null && mode !== 'chatgpt') || access === null || id === null || account === null) {
    throw new OwnLoginError('unsupported', 'Codex is not signed in with ChatGPT');
  }
  const expiry = jwtExpiry(access);
  if (expiry === null) throw new OwnLoginError('unsupported', 'the Codex access token has no readable expiry');
  if (expiry < now + (OWN_COPY_MAX_MINUTES + OWN_LOGIN_MARGIN_MINUTES) * 60_000) {
    throw new OwnLoginError('expired', `the Codex access token expires at ${new Date(expiry).toISOString()}, before the longest run could end`);
  }
  return `${JSON.stringify({
    auth_mode: 'chatgpt', OPENAI_API_KEY: null,
    tokens: { id_token: id, access_token: access, refresh_token: '', account_id: account },
    ...(typeof auth.last_refresh === 'string' ? { last_refresh: auth.last_refresh } : {}),
  }, null, 2)}\n`;
}

// ---- config.toml ----

/** Пространство имён инструментов сервера MCP у Codex: из имени он делает идентификатор JavaScript, `-` становится `_`. */
const toolNamespace = (server: string): string => `mcp__${server.replaceAll('-', '_')}`;

/** Пространство имён инструментов Parley у Codex. */
export const OWN_CODEX_TOOL_NAMESPACE = toolNamespace(MCP_SERVER_NAME);

/**
 * Ключ, с которым инструменты Parley приходят модели сразу, а не по поиску из `exec`. Версия CLI без него на незнакомом
 * ключе не стартует, поэтому хост спрашивает CLI до запуска (`codex features list -c …`).
 */
export const OWN_CODEX_DIRECT_TOOLS = `features.code_mode.direct_only_tool_namespaces=["${OWN_CODEX_TOOL_NAMESPACE}"]`;

/**
 * Функции Codex, выключенные в `config.toml` хоста: работа мимо процесса CLI (коннекторы ChatGPT, картинки), чужие окна и
 * приложения, подагенты, плагины, фоновые службы, псевдотерминал команд (он под профилем закрыт, Р7а) и вопросы «поставить
 * зависимость». Незнакомое имя CLI только предупреждает, поэтому смена версии запуск не роняет.
 */
const CODEX_OFF: readonly string[] = [
  'apps', 'plugins', 'remote_plugin', 'plugin_sharing', 'tool_suggest', 'hooks', 'goals', 'memories', 'image_generation',
  'browser_use', 'browser_use_external', 'browser_use_full_cdp_access', 'in_app_browser', 'in_app_local_automation', 'in_app_updates', 'computer_use',
  'multi_agent', 'multi_agent_v2', 'sleep_tool', 'tui_workspace', 'unified_exec_tty',
  'skill_mcp_dependency_install', 'workspace_dependencies', 'daemon_auto_start', 'daemon_updates',
];

/**
 * `config.toml` запуска: доверие к папке копии (без него — экран доверия), выключение лишнего и, если CLI его знает, ключ
 * прямых инструментов. Настройки человека сюда не переносятся.
 */
export function ownCodexConfig(input: { copy: string; directTools: boolean; server?: string }): string {
  return [
    'check_for_update_on_startup = false',
    'cli_auth_credentials_store = "file"',
    'web_search = "disabled"',
    '', '[analytics]', 'enabled = false',
    '', '[feedback]', 'enabled = false',
    '', '[otel]', 'exporter = "none"', 'metrics_exporter = "none"', 'trace_exporter = "none"',
    '', '[agents]', 'enabled = false',
    '', `[projects.${tomlString(input.copy)}]`, 'trust_level = "trusted"',
    '', '[features]', ...CODEX_OFF.map(name => `${name} = false`),
    ...(input.directTools ? ['', '[features.code_mode]', `direct_only_tool_namespaces = [${tomlString(toolNamespace(input.server ?? MCP_SERVER_NAME))}]`] : []),
    '',
  ].join('\n');
}

/**
 * Серверы MCP из настроек Codex в самом проекте (`PROJECT_CONFIG`): сессия `own` живёт с одним сервером Parley, а обязательный чужой держал бы
 * старт до своего срока. Каждый выключается по имени. Таблицу `parley` Codex слил бы с нашей по ключам, и проект мог бы
 * молча выключить сервер, убрать `report` или вернуть вопрос об одобрении — с такой таблицей запуск отказывает.
 */
export function ownCodexProjectArgs(source: string): string[] {
  let config: Record<string, unknown>;
  // Без цитаты файла в причине.
  try { config = parse(source) as Record<string, unknown>; } catch { throw new OwnProjectFileError('toml', PROJECT_CONFIG, `the project file ${PROJECT_CONFIG} is not valid TOML`); }
  const servers = Object.keys(record(config.mcp_servers) ?? {});
  if (servers.includes(MCP_SERVER_NAME)) {
    throw new OwnProjectFileError('server', PROJECT_CONFIG, `the project file ${PROJECT_CONFIG} sets up an MCP server named "${MCP_SERVER_NAME}"; remove or rename it`, MCP_SERVER_NAME);
  }
  // Одной таблицей и раньше `mcp_servers.parley=…`: имя с точкой в пути ключа `-c` распалось бы на части. Транспорт нужен и
  // выключенному серверу (без него Codex 0.177.1 не стартует) и обязан быть того же вида: с чужим видом файл не сольётся.
  const off = servers.map(name => {
    const remote = record(record(config.mcp_servers)![name])?.url !== undefined;
    return `${tomlString(name)}={${remote ? 'url="https://disabled.invalid"' : 'command="false"'},enabled=false}`;
  });
  return off.length === 0 ? [] : ['-c', `mcp_servers={${off.join(',')}}`];
}

/**
 * Строка слоя сессии для версии CLI без ключа прямых инструментов: там инструменты Parley зовут из `exec`. Только три
 * инструмента сессии `own`.
 */
export const OWN_CODEX_DEFERRED_TOOLS =
  `Your Parley tools are called from inside exec in this Codex version: \`const r = await tools.${OWN_CODEX_TOOL_NAMESPACE}__report({ status: "done", summary: "…" }); text(JSON.stringify(r));\`, and the same way \`tools.${OWN_CODEX_TOOL_NAMESPACE}__check_inbox({})\` and \`tools.${OWN_CODEX_TOOL_NAMESPACE}__wait_for({ … })\`.`;

// ---- адаптер ----

export const codexOwnAdapter: OwnCliAdapter = {
  provider: 'codex',
  env: ({ state }) => ({ CODEX_HOME: path.join(state, CODEX_DIR) }),
  args: [
    '--dangerously-bypass-approvals-and-sandbox',
    // Папке копии Codex обязан доверять, а настройки доверенного проекта (`PROJECT_CONFIG`) сильнее файла дома. Аргументы сильнее
    // обоих: хук проекта не поднимет экран ревью на старте, хранение входа в связке ключей — экран входа, а инструменты на
    // стороне сервиса проект не вернёт.
    '--disable', 'hooks', '--disable', 'apps', '--disable', 'image_generation', '-c', 'web_search="disabled"',
    '-c', 'cli_auth_credentials_store="file"',
  ],
  project: { file: PROJECT_CONFIG, args: ownCodexProjectArgs },
  login: {
    files: home => [{ from: path.join(home, '.codex', 'auth.json'), to: path.join(CODEX_DIR, 'auth.json'), prepare: ownCodexLogin }],
    homeEnv: 'CODEX_HOME',
  },
  seed: ({ copy, directTools }) => ({
    folders: [path.join(CODEX_DIR, 'sessions')],
    files: [{ to: path.join(CODEX_DIR, 'config.toml'), text: ownCodexConfig({ copy, directTools: directTools === true }) }],
    secrets: [],
  }),
  feedRoot: ({ state }) => path.join(state, CODEX_DIR, 'sessions'),
  // Обновление входа (`auth.openai.com`) закрыто намеренно: копия не обновляется, а попытка — признак, что вход не принят.
  proxy: { domains: ['chatgpt.com'], via: 'env', signIn: 'auth.openai.com' },
  caEnv: 'CODEX_CA_CERTIFICATE',
  mcp: 'codex-override',
  signals: 'codex-bridge',
  readAllow: home => [path.join(home, '.codex', 'packages')],
  secretEnv: [],
};

// ---- запуск чтения (этап 13) ----

/** Сверх `own`: ни командной строки, ни картинок, и CLI не добавляет в запрос навыки, права, окружение и `AGENTS.md`. */
const READ_ARGS: readonly string[] = [
  '--disable', 'shell_tool', '--disable', 'unified_exec', '--disable', 'view_image',
  ...['skills.include_instructions', 'include_permissions_instructions', 'include_apps_instructions', 'include_collaboration_mode_instructions', 'include_environment_context']
    .flatMap(key => ['-c', `${key}=false`]),
  '-c', 'project_doc_max_bytes=0',
];

/** `[mcp_servers.parley-agent]`: окружение с токеном — в файле, а не в аргументах. */
const readServer = (server: OwnReadRun['server']): string => [
  `[mcp_servers.${tomlString(AGENT_RUN_MCP_NAME)}]`,
  `command = ${tomlString(server.command)}`,
  `args = [${server.args.map(tomlString).join(', ')}]`,
  `env = { ${Object.entries(server.env).map(([name, value]) => `${name} = ${tomlString(value)}`).join(', ')} }`,
  'required = true',
  `startup_timeout_sec = ${OWN_CODEX_MCP_STARTUP_TIMEOUT_SEC}`,
  `tool_timeout_sec = ${CODEX_MCP_TOOL_TIMEOUT_SEC}`,
  'default_tools_approval_mode = "approve"',
  '',
].join('\n');

/** `codex exec`: тот же вход, прокси и окружение, что у `own`; папка запуска пуста, файла проекта нет. */
export function codexReadAdapter(run: OwnReadRun): OwnCliAdapter {
  const adapter: OwnCliAdapter = {
    ...codexOwnAdapter,
    args: [
      'exec', '--json', '--skip-git-repo-check', ...codexOwnAdapter.args, ...READ_ARGS,
      '-c', `developer_instructions=${tomlString(run.system)}`, ...(run.model === null ? [] : ['--model', run.model]), run.prompt,
    ],
    seed: ({ copy, directTools }) => ({
      folders: [path.join(CODEX_DIR, 'sessions')],
      files: [{
        to: path.join(CODEX_DIR, 'config.toml'),
        text: `${ownCodexConfig({ copy, directTools: directTools === true, server: AGENT_RUN_MCP_NAME })}\n${readServer(run.server)}`,
      }],
      secrets: [run.token],
    }),
  };
  delete adapter.project;
  return adapter;
}
