/**
 * Права агента этапа (спецификация движка 2026-12-25, §8, Р3–Р5). `ask` — с запросами, `auto` — без них. Режим задаётся
 * явно: настройки человека его не решают, а записи, про которую это нельзя доказать, `ask` не достаётся.
 */
import { readdir, readFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import path from 'node:path';
import { parse as parseToml } from 'smol-toml';
import { MCP_SERVER_NAME } from '../names.js';
import { isClaudeCode, modelIdError, PROVIDERS, type ProviderEntry } from '../providers.js';
import type { FlowPermissionMode } from './flow-store.js';
import { isOpencodeModel } from './opencode-config.js';
import { qwenSystemSettingsPath } from './qwen-settings-file.js';

/** Чего записи не хватает: доставить задание, сдать результат, передать модель, доказать режим разрешений; `model-name` — имя модели запуск не примет; `settings` — мешают настройки человека или администратора. */
export type FlowRunnerProblem = 'prompt' | 'mcp' | 'model' | 'model-name' | 'mode' | 'settings';

/** Шаблоны и команда — те, что в коде: только про них известно, что лишних флагов нет. */
function isStock(entry: ProviderEntry): boolean {
  // Запись своего адреса Parley строит сам, providers.json её не меняет.
  if (entry.custom !== undefined) return true;
  const id = entry.account === undefined ? entry.id : 'claude';
  if (!Object.hasOwn(PROVIDERS, id)) return false;
  const shape = ({ runner }: ProviderEntry): string => JSON.stringify([runner.command, runner.args, runner.resumeArgs, runner.mcpConfig]);
  return shape(entry) === shape(PROVIDERS[id as keyof typeof PROVIDERS]);
}

export function flowRunnerProblem(
  entry: ProviderEntry, launch: { permissionMode: FlowPermissionMode; model: string | null }, platform: NodeJS.Platform = process.platform,
): FlowRunnerProblem | null {
  const { args = [], resumeArgs = [], mcpConfig } = entry.runner;
  const every = (slot: string): boolean => args.includes(slot) && resumeArgs.includes(slot);
  const grok = entry.family === 'grok';
  // Этим CLI задание и продолжение печатает хост.
  const typed = grok || mcpConfig === 'qwen-system-settings' || mcpConfig === 'opencode-server' || mcpConfig === 'kimi-native';
  if (!typed && !every('{prompt}')) return 'prompt';
  if (!typed && (mcpConfig === undefined || !every('{mcpConfig}'))) return 'mcp';
  if (launch.model !== null && !grok && mcpConfig !== 'opencode-server' && mcpConfig !== 'kimi-native' && !args.some((arg) => arg.includes('{model}'))) return 'model';
  if (launch.model !== null && (modelIdError(launch.model) !== null || (mcpConfig === 'opencode-server' && !isOpencodeModel(launch.model)))) return 'model-name';
  // В Windows Grok идёт по ACP, а там режим берётся из его настроек.
  if (launch.permissionMode === 'ask' && (!isStock(entry) || (grok && platform === 'win32'))) return 'mode';
  return null;
}

/** Чего в правилах нельзя перечислить: «всё» или файл, который не прочесть. */
const ANY = ['Bash', 'Edit', 'Write', 'WebFetch'];
const FREE_ARGS = String.raw`(?:\((?:\*|:\*|(?:~|\.|/)?/?\*\*(?:/\*)?)?\))?`;
/** Правило, которое разрешает менять файлы, выполнять команды или звать чужой сервер MCP без всякого условия. */
const BLANKET = [
  new RegExp(`^(?:Bash|PowerShell|Shell|ShellTool|run_shell_command|exec|Exec|ExecTool|Edit|EditTool|EditFile|edit|Write|WriteFile|WriteFileTool|write_file|NotebookEdit|NotebookEditTool|notebook_edit|MultiEdit|WebFetch|WebFetchTool|web_fetch)${FREE_ARGS}$`),
  new RegExp(String.raw`^mcp__(?!${MCP_SERVER_NAME}(?:__|$))(?:(?!__)[^()])+(?:__\*)?${FREE_ARGS}$`),
  new RegExp(String.raw`^MCPTool(?:\((?!${MCP_SERVER_NAME}__)(?:(?!__)[^()])*?(?:__)?\*\))?$`),
];
/** Маска вместо имени инструмента: `*`, `B*`, `{Bash,Edit}`. Маска внутри одного сервера MCP сюда не входит. */
const ANY_TOOL = /^(?!mcp__[^(]*?__|MCPTool)[^(]*[*?[{!]/;
/** Имена классов инструментов в `[permission] rules` Grok. */
const GROK_TOOLS: Record<string, string> = { bash: 'Bash', edit: 'Edit', mcp: 'MCPTool', webfetch: 'WebFetch' };

const table = (value: unknown): Record<string, unknown> => (value !== null && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {});
const listOf = (value: unknown): unknown[] => (Array.isArray(value) ? value : value === undefined ? [] : [value]);

/** Файл настроек; нет его — пусто, не читается или не разбирается — `null`. */
async function readSettings(file: string): Promise<Record<string, unknown> | null> {
  try {
    const text = await readFile(file, 'utf8');
    return table(file.endsWith('.toml') ? parseToml(text) : JSON.parse(text));
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'ENOENT' ? {} : null;
  }
}

/** Правило строкой: сама строка либо таблица `{ tool, pattern }` из TOML. */
function ruleText(rule: unknown): string {
  if (typeof rule === 'string') return rule.trim();
  if (rule === null || typeof rule !== 'object') return '';
  const { tool, pattern, match = pattern } = table(rule);
  if (typeof tool !== 'string') return typeof match === 'string' ? match : '*';
  return `${GROK_TOOLS[tool] ?? tool}${typeof match === 'string' ? `(${match})` : ''}`;
}

/**
 * Безусловные разрешения из настроек человека: в режиме `ask` они повторяются правилами `ask`, а те у Claude Code, Qwen Code
 * и Grok сильнее `allow` из любого файла. Условные правила вроде `Bash(git status)` остаются как есть.
 */
export async function blanketAllows(files: readonly string[]): Promise<string[]> {
  const found = new Set<string>();
  for (const file of files) {
    const settings = await readSettings(file);
    const { allow, rules } = table(settings?.['permissions'] ?? settings?.['permission']);
    const allowed = [...listOf(allow), ...listOf(table(settings?.['tools'])['allowed']),
      ...listOf(rules).filter((rule) => [table(rule)['decision'], table(rule)['action']].includes('allow'))].map(ruleText);
    if (settings === null || allowed.some((rule) => ANY_TOOL.test(rule))) for (const rule of ANY) found.add(rule);
    for (const rule of allowed) if (BLANKET.some((blanket) => blanket.test(rule))) found.add(rule);
  }
  return [...found].sort();
}

/** То же для Grok: он читает и свои файлы, и файлы Claude проекта, а их `bypassPermissions` для него — правило «разрешить всё». */
export async function grokBlanketAllows(profile: string, cwd: string): Promise<string[]> {
  const claude = ['settings.json', 'settings.local.json'].map((name) => path.join(cwd, '.claude', name));
  const found = await blanketAllows([path.join(profile, 'config.toml'), path.join(cwd, '.grok', 'config.toml'), ...claude]);
  const modes = await Promise.all(claude.map(async (file) => {
    const settings = await readSettings(file);
    return table(settings?.['permissions'])['defaultMode'] ?? settings?.['defaultMode'];
  }));
  return modes.includes('bypassPermissions') || ANY.every((rule) => found.includes(rule)) ? [...new Set([...found, ...ANY, 'MCPTool'])].sort() : found;
}

const homeOf = (env: NodeJS.ProcessEnv, cwd: string, variable: string, name: string): string =>
  path.resolve(cwd, env[variable] || path.join(env['HOME'] || homedir(), name));

/**
 * Codex: спрашивает человек, а не авторевьюер, и о чужих серверах MCP тоже. `approvals_reviewer` называем, только если он есть
 * в настройках: старый Codex на незнакомом ключе не стартует (`CODEX_AUTO_MIN_VERSION`). `null` — разрешение перебить нечем.
 */
export async function codexAskArgs(cwd: string, env: NodeJS.ProcessEnv = process.env): Promise<string[] | null> {
  const args = ['-c', 'approval_policy="on-request"'];
  const extra = new Set<string>();
  for (const file of ['/etc/codex/config.toml', path.join(homeOf(env, cwd, 'CODEX_HOME', '.codex'), 'config.toml'), path.join(cwd, '.codex', 'config.toml')]) {
    const settings = await readSettings(file);
    if (settings === null) return null;
    if (JSON.stringify(settings).includes('"approvals_reviewer"')) extra.add('approvals_reviewer="user"');
    for (const kind of ['mcp_servers', 'apps']) {
      for (const [id, server] of Object.entries(table(settings[kind]))) {
        if (id === MCP_SERVER_NAME || table(server)['default_tools_approval_mode'] !== 'approve') continue;
        if (!/^[A-Za-z0-9_-]+$/.test(id)) return null;
        extra.add(`${kind}.${id}.default_tools_approval_mode="prompt"`);
      }
    }
  }
  return [...args, ...[...extra].flatMap((value) => ['-c', value])];
}

const CLAUDE_SYSTEM = { darwin: '/Library/Application Support/ClaudeCode', win32: 'C:\\Program Files\\ClaudeCode', linux: '/etc/claude-code' };
const KIMI_SYSTEM = { darwin: '/Library/Application Support/Kimi/Code', win32: 'C:\\Program Files\\Kimi\\Code', linux: '/etc/kimi/code' };
/** Файлы и папки администратора, которые сильнее флагов и файлов запуска. У OpenCode таких путей в программе нет. */
export function systemSettings(entry: ProviderEntry, cwd: string, env: NodeJS.ProcessEnv = process.env, platform: NodeJS.Platform = process.platform): string[] {
  const at = (paths: typeof CLAUDE_SYSTEM): string => paths[platform === 'darwin' || platform === 'win32' ? platform : 'linux'];
  const { mcpConfig } = entry.runner;
  if (entry.id === 'codex') return ['/etc/codex/managed_config.toml', '/etc/codex/requirements.toml', path.join(homeOf(env, cwd, 'CODEX_HOME', '.codex'), 'managed_config.toml')];
  if (mcpConfig === 'qwen-system-settings') return [qwenSystemSettingsPath(env, platform)];
  if (mcpConfig === 'kimi-native') return [at(KIMI_SYSTEM)];
  if (entry.family === 'grok') {
    const profile = homeOf(env, cwd, 'GROK_HOME', '.grok');
    return ['/etc/grok', path.join(profile, 'managed_config.toml'), path.join(profile, 'requirements.toml'), at(CLAUDE_SYSTEM)];
  }
  return isClaudeCode(entry) ? [at(CLAUDE_SYSTEM)] : [];
}

/** Как у вендоров называется режим разрешений и какие его значения спрашивают человека. */
const MODE_KEYS = new Set(['approvalMode', 'approval_mode', 'approval_policy', 'approvals_reviewer', 'default_tools_approval_mode', 'defaultMode', 'permissionMode', 'permission_mode', 'default_permission_mode', 'always_approve', 'yolo']);
const ASKING: unknown[] = ['default', 'plan', 'ask', 'manual', 'prompt', 'user', 'on-request', 'untrusted', false];
/** Обязательные списки Codex: без нашего значения он возьмёт другое сам. */
const REQUIRED: Record<string, string> = { allowed_approval_policies: 'on-request', allowed_approvals_reviewers: 'user' };
function loosens(value: unknown): boolean {
  if (value === null || typeof value !== 'object') return false;
  return Object.entries(value).some(([key, item]) => (MODE_KEYS.has(key) && (typeof item !== 'object' || item === null) && !ASKING.includes(item))
    || (Object.hasOwn(REQUIRED, key) && !listOf(item).includes(REQUIRED[key])) || loosens(item));
}

/** Разрешает ли системная политика работать без вопросов. Файл, который не прочесть, считаем таким же. */
export async function systemAllows(paths: readonly string[]): Promise<boolean> {
  for (const at of paths) {
    const files = await readdir(at, { recursive: true }).then((names) => names.filter((name) => /\.(?:json|toml)$/.test(name)).map((name) => path.join(at, name)),
      (error: NodeJS.ErrnoException) => (error.code === 'ENOENT' ? [] : [at]));
    if ((await blanketAllows(files)).length > 0) return true;
    for (const file of files) if (loosens(await readSettings(file))) return true;
  }
  return false;
}

/** Всё, что мешает этапу по записи, настройкам человека и системной политике. У Kimi Code его `allow` действует раньше вопроса, и запуском это не изменить. */
export async function flowLaunchProblem(
  entry: ProviderEntry, launch: { permissionMode: FlowPermissionMode; model: string | null }, folders: readonly string[], env: NodeJS.ProcessEnv = process.env,
): Promise<FlowRunnerProblem | null> {
  const problem = flowRunnerProblem(entry, launch);
  if (problem !== null || launch.permissionMode === 'auto') return problem;
  const cwd = folders[0]!;
  if (await systemAllows(systemSettings(entry, cwd, env))) return 'settings';
  if (entry.id === 'codex') return await codexAskArgs(cwd, env) === null ? 'settings' : null;
  if (entry.runner.mcpConfig !== 'kimi-native') return null;
  const files = [path.join(homeOf(env, cwd, 'KIMI_CODE_HOME', '.kimi-code'), 'config.toml'), ...folders.map((folder) => path.join(folder, '.kimi-code', 'local.toml'))];
  return (await blanketAllows(files)).length > 0 ? 'settings' : null;
}
