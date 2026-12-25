/**
 * Файл настроек Claude Code для сессий работы — тот, что уезжает в `--settings`
 * (дизайн TUI v2, раздел 4.2). С навигатором — отдельный файл на сессию,
 * иначе прежний файл работы. Адрес хука приходит из окружения процесса.
 *
 * Хук не содержит логики: stdin-JSON от Claude Code дописывается в журнал
 * сессии как есть, состояние выводят читатели. В `~/.claude` при этом ничего не
 * пишется — юридическая граница проекта.
 *
 * Рядом с хуками — `statusLine`: скрипт строки статуса, который забирает лимиты подписки из
 * того, что Claude Code сам присылает (спека комнат Organic, 3.5). Как и хуки, он лежит в этом
 * файле, а не в настройках человека.
 */

import { randomUUID } from 'node:crypto';
import { constants, type Stats } from 'node:fs';
import { lstat, mkdir, open, readFile, realpath, rename, unlink, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { BROWSER_TOOL_OPS } from '../mcp/browser-tools.js';
import { ENV_PREFIX, LEGACY_ENV_PREFIX, MCP_SERVER_NAME } from '../names.js';
import { OWN_CLAUDE_TOOLS } from '../providers.js';
import { ensureStateDir } from './state-dir.js';
import { statusLineCommand } from './statusline.js';
import { workPaths } from './store.js';

/** `${PARLEY_<КЛЮЧ>:-$HARNAS_<КЛЮЧ>}` — оболочка берёт новое имя, а нет его — прежнее (R3). */
const fromShellEnv = (key: string): string =>
  `\${${ENV_PREFIX}${key}:-$${LEGACY_ENV_PREFIX}${key}}`;

/**
 * Команда всех хуков. `|| true` держит код выхода нулевым: недоступный каталог
 * событий не должен ронять хук (раздел 10), а код 2 у `UserPromptSubmit` стёр
 * бы промпт пользователя. Адрес — из окружения агента: `PARLEY_WORK_DIR` и
 * `PARLEY_SESSION_ID`, а у процесса, которому положили только прежние, — `HARNAS_*`.
 */
export const HOOK_COMMAND = `cat >> "${fromShellEnv('WORK_DIR')}/events/${fromShellEnv('SESSION_ID')}.jsonl" || true`;

/** Хуки таблицы 4.2: промпты, разрешения, вопросы агента, Stop, субагенты, сессия. */
export const HOOK_EVENTS = [
  'UserPromptSubmit',
  'Notification',
  'PermissionRequest',
  'Stop',
  'SubagentStart',
  'SubagentStop',
  'SessionStart',
  'SessionEnd',
] as const;

export type HookEvent = (typeof HOOK_EVENTS)[number];

/**
 * События, которым `cat >>` в журнал ставится только вместе с HTTP-хуком ленты: при `hookUrl` и если событие есть
 * в `hookEvents`. `StopFailure` — ход, оборванный ошибкой API (лимит подписки, вход): Claude Code шлёт его вместо
 * `Stop`. Старый Claude Code может отвергнуть незнакомое событие в `--settings`, а `hookUrl` хост даёт только
 * `claude` не ниже `FEED_MIN_VERSION`, где событие заведомо есть. Ниже этой версии файл остаётся прежним, а лимит
 * находит запасной путь по журналу сессии (`SessionIndex.lastApiError`).
 */
const GATED_JOURNAL_EVENTS: readonly string[] = ['StopFailure'];

/**
 * `SessionEnd` придерживает выход процесса, поэтому у него есть предел; у
 * остальных хуков дописывание строки мгновенное, и ограничивать его незачем.
 */
const TIMEOUT_SEC: Partial<Record<HookEvent, number>> = { SessionEnd: 5 };

export interface HookCommand {
  type: 'command';
  command: string;
  timeout?: number;
}

/**
 * HTTP-обработчик ленты (вид «Chat», решение 1): тот же stdin-JSON уходит POST-запросом на приёмник
 * хоста, решение — тело ответа. Токен и id сессии Claude Code подставляет из окружения агента — только
 * переменные из `allowedEnvVars`.
 */
export interface HookHttp {
  type: 'http';
  url: string;
  headers: Record<string, string>;
  allowedEnvVars: string[];
  timeout?: number;
}

export interface HookMatcher {
  /** Только у `PreToolUse` ленты: какие инструменты ждут ответа окна. */
  matcher?: string;
  hooks: (HookCommand | HookHttp)[];
}

export interface StatusLineSetting {
  type: 'command';
  command: string;
}

export interface SettingsFile {
  autoMemoryEnabled?: false;
  /** `enabled: false` — только у запуска общей песочницы (`WorkSettingsOptions.sharedSandbox`). */
  sandbox?: { enabled: true; failIfUnavailable: true; allowUnsandboxedCommands: false; autoAllowBashIfSandboxed: true } | { enabled: false } | { autoAllowBashIfSandboxed: false };
  model?: string;
  hooks: Record<string, HookMatcher[]>;
  /** Нет только у запуска общей песочницы (`WorkSettingsOptions.sharedSandbox`): скрипт строки статуса пишет файлы вне двух папок. */
  statusLine?: StatusLineSetting;
  /** Только `false`: плагины, выключенные в этой сессии (мод jev при сокращённом списке скиллов). */
  enabledPlugins?: Record<string, false>;
  /**
   * Правила разрешений сессии: заранее разрешённые инструменты браузера (спека браузера, 5.1); у сессии `own` — ещё
   * запреты записи вне копии и общий запрет записи вне рабочего каталога (`WorkSettingsOptions.own`).
   */
  permissions?: { allow: string[]; deny?: string[]; defaultMode?: 'default' | 'dontAsk'; ask?: string[]; blockWritesOutsideWorkingDirectories?: true };
  /** Trusted guest without a read-only role: the one-time "Bypass Permissions mode" dialog would block the start of a fresh profile. */
  skipDangerousModePermissionPrompt?: true;
  /** Решения человека о серверах MCP из `.mcp.json` (`WorkSettingsOptions.projectMcp`). */
  enabledMcpjsonServers?: string[];
  disabledMcpjsonServers?: string[];
}

/**
 * Инструменты `browser_*` Parley, как их видит Claude Code: `mcp__<сервер>__<инструмент>` (спека браузера 2026-10-07, 5.1).
 * Имя сервера — тот же `MCP_SERVER_NAME`, под которым он стоит в конфиге MCP сессии.
 */
const browserRule = (op: string): string => `mcp__${MCP_SERVER_NAME}__browser_${op}`;

/** Заранее разрешены все, `browser_evaluate`, `browser_cookies` и `browser_storage` тоже (решение владельца 2026-10-21, дизайн доверия Codex 5.4; отменяет правила `ask` решений 2026-10-20, п. 2, и 2026-10-21, п. 9). */
export const BROWSER_PERMISSIONS: readonly string[] = BROWSER_TOOL_OPS.map(browserRule);

/**
 * Решение владельца 2026-11-01: `close_session` идёт без вопроса, у каждой сессии с каналом агента.
 * Право закрыть эту сессию проверяет сервер (`closeSession` в `mcp/tools.ts`), а не вопрос Claude Code.
 */
export const CLOSE_SESSION_PERMISSION = `mcp__${MCP_SERVER_NAME}__close_session`;

/** События, которые лента получает HTTP-хуками (вид «Chat», решение 1). */
export const FEED_HOOK_EVENTS = [
  'SessionStart',
  'SessionEnd',
  'UserPromptSubmit',
  'MessageDisplay',
  'PreToolUse',
  'PermissionRequest',
  'PostToolUse',
  'PostToolUseFailure',
  'PostToolBatch',
  'Stop',
  'StopFailure',
  'Notification',
  'SubagentStart',
  'SubagentStop',
  'PreCompact',
  'PostCompact',
  'PostModelSwitch',
] as const;

/**
 * Предел HTTP-хуков, которые ждут нажатия человека в окне: час. Остальные — умолчание Claude Code
 * (`MessageDisplay` держит порцию текста до ответа, и хост отвечает на него сразу). `PreToolUse`
 * идёт для всех инструментов без матчера: обычным вызовам хост отвечает сразу, вопрос и план ждут окна.
 */
const FEED_TIMEOUT_SEC: Readonly<Record<string, number>> = {
  PermissionRequest: 3600,
  PreToolUse: 3600,
};

/** Переменные окружения агента, которые Claude Code подставляет в заголовки HTTP-хука. */
export const HOOK_TOKEN_ENV = `${ENV_PREFIX}HOOK_TOKEN`;
const SESSION_ID_ENV = `${ENV_PREFIX}SESSION_ID`;

/**
 * Инструменты Parley, которые сессия `own` зовёт без вопроса: сдать итог (и ход работы — `report` со статусом `progress`), прочесть почту, ждать
 * (Р10 спеки agents v2; форма — docs/audits/2026-12-10/own-copy-confinement.md, «Конфигурация прогона»).
 */
export const OWN_PARLEY_TOOLS: readonly string[] = ['report', 'check_inbox', 'wait_for'].map(name => `mcp__${MCP_SERVER_NAME}__${name}`);

export interface WorkSettingsOptions {
  /** Guest Chat keeps native local permissions and questions, with no inherited configuration or MCP. */
  guest?: { readOnly: boolean };
  /** Session-local automatic approval for an authorized Session timer. */
  scheduled?: { readOnly: boolean; mcpServers?: readonly string[]; base?: Record<string, unknown> };
  /** Сессия флоу: `ask` — правила, о которых спрашивать, даже если настройки человека их разрешают; `auto` — без вопросов по списку. */
  flow?: { ask: readonly string[] } | { auto: true; mcpServers?: readonly string[] };
  /** A trusted guest: no permission prompts, or the planned-session limits under a read-only role. */
  trusted?: { readOnly: boolean };
  autonomous?: boolean;
  /**
   * Сессия `own` (задача 11.2 плана agents v2): песочница, как у `autonomous`, плюс `blockWritesOutsideWorkingDirectories`,
   * запреты `deny` (правила `Edit(//путь/**)` вне копии; по документации CLI они действуют и на `Write`, `NotebookEdit`) и
   * разрешённые без вопроса только `OWN_PARLEY_TOOLS`. Инструменты браузера и `.mcp.json` такой файл не получает.
   */
  own?: { deny: readonly string[] };
  /** Optional session-local file; omitted keeps the legacy work settings path. */
  sessionId?: string;
  /** GLM has its own settings file and broad-scrub-compatible HTTP capability name. */
  provider?: 'claude' | 'glm';
  /** Nonsecret launch model; provider routing belongs in process env. */
  model?: string;
  hookTokenEnv?: 'PARLEY_HOOK_TOKEN' | 'PARLEY_HOOK_CAPABILITY';
  /** Свой файл настроек работы вместо общего (спека своих провайдеров 5.2): модель и имя токена у провайдера свои. */
  fileName?: string;
  /**
   * Адрес приёмника хуков хоста (`http://127.0.0.1:<порт>/hooks`). Нет — в файле только прежние
   * хуки и строка статуса, побайтно как до ленты.
   */
  hookUrl?: string;
  /**
   * Какие события слать HTTP; по умолчанию — `FEED_HOOK_EVENTS`. От списка зависит и журнальный `cat >>` для
   * `StopFailure` (`GATED_JOURNAL_EVENTS`): он ставится, только если событие есть здесь и задан `hookUrl`.
   */
  hookEvents?: readonly string[];
  /** Точные id плагинов, которые выключаются только в этой сессии; пусто или нет — поля в файле нет. */
  disablePlugins?: readonly string[];
  /**
   * У сессии есть канал агента, значит, есть и инструменты `browser_*`: снять вопрос Claude Code перед первым вызовом
   * каждого, кроме browser_evaluate, browser_cookies и browser_storage, правилами `permissions.allow` в этом файле (спека браузера, 5.1; в `~/.claude` ничего не пишется).
   * Так же ведёт себя Codex, которому читающие инструменты разрешает `readOnlyHint`. Тем же условием разрешён и `close_session` (`CLOSE_SESSION_PERMISSION`).
   */
  allowBrowser?: boolean;
  /**
   * Решения человека о серверах MCP из `.mcp.json` (спека 2026-11-02, 7): ключи `enabledMcpjsonServers` и
   * `disabledMcpjsonServers` этого файла. Другие ключи не затрагиваются; пусто в обоих списках — ключей нет.
   * Файл с такими ключами всегда свой у сессии (`writeWorkSettings` ставит `sessionId` по вызову хоста): общий файл
   * работы мог бы отдать включённый список сессии из другого репозитория.
   */
  projectMcp?: { enabled: readonly string[]; disabled: readonly string[] };
  /**
   * Команда моста пакета состояния комнаты (`packetBridgeCommand`): второй командный хук группы `SessionStart` с пределом
   * `PACKET_BRIDGE_TIMEOUT_SEC`. Только при `hookUrl`: у запуска без регистрации хуков нет адреса приёмника, и моста нет.
   * Нет поля — файл побайтно прежний.
   */
  packetBridge?: string;
  /**
   * Запуск под общей песочницей Parley (Р8 спеки `2026-12-11-own-sandbox-design.md`, задача 12.4): ни одной команды,
   * которая пишет файлы вне копии и `state`, — нет журнального `cat >>`, моста пакета и строки статуса. События идут только
   * HTTP-хуками на приёмник хоста (`hookUrl` обязателен), а хост сам дописывает их в журнал сессии — свёртка активности
   * (вопрос, конец хода) читает тот же журнал. Родная песочница CLI выключена (`sandbox.enabled: false`): под общей она не
   * стартует (Р1). `allow` — закрытый список `OWN_CLAUDE_TOOLS` и `OWN_PARLEY_TOOLS`: запуск идёт в режиме `dontAsk`, где всё,
   * чего в `allow` нет, отклоняется без вопроса (12.5).
   */
  sharedSandbox?: boolean;
}

/** Предел командного хука моста пакета: опоздавший ответ стоит сессии весь предел (стенд: около 10 с при пределе 10). */
export const PACKET_BRIDGE_TIMEOUT_SEC = 2;

const quoteArg = (value: string): string => `"${value.replace(/(["\\$`])/g, '\\$1')}"`;

/**
 * Команда хука-моста: запускатель, адрес пути пакета и имя переменной с токеном запуска. В окружении процесса Claude Code адреса
 * приёмника нет, поэтому он едет аргументом команды в файле настроек.
 */
export function packetBridgeCommand(launcher: string, url: string, tokenEnv: string): string {
  return `${quoteArg(launcher)} ${quoteArg(url)} ${tokenEnv}`;
}

export function feedHook(url: string, event: string, tokenEnv: string): HookHttp {
  const hook: HookHttp = {
    type: 'http',
    url,
    headers: {
      Authorization: `Bearer $${tokenEnv}`,
      'X-Parley-Session': `$${SESSION_ID_ENV}`,
    },
    allowedEnvVars: [tokenEnv, SESSION_ID_ENV],
  };
  const timeout = FEED_TIMEOUT_SEC[event];
  if (timeout !== undefined) hook.timeout = timeout;
  return hook;
}

/**
 * Содержимое `settings.json` работы. Чужие хуки пользователя не трогаются:
 * `--settings` мержится с его настройками — мерж делает сам Claude Code.
 *
 * С `hookUrl` к прежним хукам добавляются HTTP-обработчики ленты: у событий из обоих списков —
 * в той же группе после `cat >>`, у новых — своей группой. Журнал `events/` остаётся как был: по
 * нему считается активность. Исключение — `GATED_JOURNAL_EVENTS`: такому событию вместе с HTTP-хуком
 * ставится и `cat >>`, первым в группе; без `hookUrl` его в файле нет.
 */
export function workSettings({
  provider,
  model,
  hookTokenEnv = provider === 'glm' ? 'PARLEY_HOOK_CAPABILITY' : HOOK_TOKEN_ENV,
  hookUrl,
  hookEvents = FEED_HOOK_EVENTS,
  disablePlugins = [],
  allowBrowser = false,
  autonomous = false,
  own,
  projectMcp,
  packetBridge,
  sharedSandbox = false,
  scheduled,
  flow,
  trusted,
  guest,
}: WorkSettingsOptions = {}): SettingsFile {
  if (guest !== undefined) {
    const settings = sharedSandboxSettings({ hookUrl, hookEvents, hookTokenEnv, model, disablePlugins: [], own: undefined });
    if (settings.hooks.SessionStart !== undefined) {
      // Claude Code 2.1.347 пропускает HTTP SessionStart: пересылаем настоящее событие, агент не пишет журнал.
      if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(hookTokenEnv)) throw new Error('invalid-guest-hook-token-env');
      const url = `'${hookUrl!.replaceAll("'", `'\\''`)}'`;
      const command = `(printf 'header = "Authorization: Bearer %s"\\nheader = "X-Parley-Session: %s"\\n' "\${${hookTokenEnv}}" "\${${SESSION_ID_ENV}}" | /usr/bin/curl --disable --silent --show-error --fail --max-time 5 --noproxy '*' --request POST --header 'Content-Type: application/json' --data-binary @/dev/fd/3 --config - --output /dev/null ${url}) 3<&0`;
      settings.hooks.SessionStart = [{ hooks: [{ type: 'command', command, timeout: 10 }] }];
    }
    return { ...settings, autoMemoryEnabled: false,
      permissions: { allow: [], deny: guest.readOnly ? ['Edit', 'Write', 'NotebookEdit'] : [], blockWritesOutsideWorkingDirectories: true } };
  }
  if (sharedSandbox) return sharedSandboxSettings({ hookUrl, hookEvents, hookTokenEnv, model, disablePlugins, own });
  const hooks: Record<string, HookMatcher[]> = {};
  for (const event of HOOK_EVENTS) {
    // Приёмник проверяет эти события до записи, чтобы запрос не попал в активность раньше отказа.
    if (scheduled !== undefined && hookUrl !== undefined && hookEvents.includes(event)
      && (event === 'PermissionRequest' || event === 'Notification')) continue;
    const timeout = TIMEOUT_SEC[event];
    const command: HookCommand = { type: 'command', command: HOOK_COMMAND };
    if (timeout !== undefined) command.timeout = timeout;
    hooks[event] = [{ hooks: [command] }];
  }
  if (hookUrl !== undefined) {
    for (const event of hookEvents) {
      const http = feedHook(hookUrl, event, hookTokenEnv);
      if (hooks[event] === undefined && GATED_JOURNAL_EVENTS.includes(event)) {
        hooks[event] = [{ hooks: [{ type: 'command', command: HOOK_COMMAND }] }];
      }
      const group = hooks[event]?.[0];
      if (group !== undefined) {
        group.hooks.push(http);
      } else {
        hooks[event] = [{ hooks: [http] }];
      }
    }
  }
  // Мост пакета — второй командный хук `SessionStart`, сразу после журнального `cat >>`; без регистрации хуков моста нет.
  if (packetBridge !== undefined && hookUrl !== undefined) {
    hooks['SessionStart']?.[0]?.hooks.splice(1, 0, { type: 'command', command: packetBridge, timeout: PACKET_BRIDGE_TIMEOUT_SEC });
  }
  const allow = own !== undefined ? [...OWN_PARLEY_TOOLS] : [
    ...(autonomous ? [`mcp__${MCP_SERVER_NAME}`] : []),
    ...(allowBrowser ? [...BROWSER_PERMISSIONS, CLOSE_SESSION_PERMISSION] : []),
  ];
  const sandboxed = autonomous || own !== undefined;
  const permissions = own !== undefined
    ? { blockWritesOutsideWorkingDirectories: true as const, allow, deny: [...own.deny] }
    : scheduled !== undefined ? scheduledPermissions(
      scheduled.readOnly,
      [...(scheduled.mcpServers ?? []), ...(projectMcp?.enabled ?? [])],
      [...(projectMcp?.disabled ?? []), ...settingsArray(scheduled.base?.disabledMcpjsonServers)],
    ) : flow !== undefined && 'auto' in flow ? scheduledPermissions(false, [...(flow.mcpServers ?? []), ...(projectMcp?.enabled ?? [])], projectMcp?.disabled ?? [])
    // Сдать результат агент должен без вопроса: иначе этап в режиме `ask` не кончился бы сам.
    : flow !== undefined ? { defaultMode: 'default' as const, allow: [`mcp__${MCP_SERVER_NAME}`, ...allow], ask: [...flow.ask] }
    : trusted?.readOnly === true ? scheduledPermissions(true, [], [])
    : allow.length > 0 ? { allow } : undefined;
  return {
    hooks,
    ...(sandboxed ? { sandbox: { enabled: true as const, failIfUnavailable: true as const, allowUnsandboxedCommands: false as const, autoAllowBashIfSandboxed: true as const } } : {}),
    ...(flow !== undefined && 'ask' in flow ? { sandbox: { autoAllowBashIfSandboxed: false as const } } : {}),
    statusLine: { type: 'command', command: statusLineCommand() },
    ...(model === undefined ? {} : { model }),
    ...(permissions === undefined ? {} : { permissions }),
    ...(trusted !== undefined && !trusted.readOnly ? { skipDangerousModePermissionPrompt: true as const } : {}),
    ...(disablePlugins.length === 0 ? {} : { enabledPlugins: Object.fromEntries(disablePlugins.map((id) => [id, false as const])) }),
    ...(own !== undefined || projectMcp === undefined || (projectMcp.enabled.length === 0 && projectMcp.disabled.length === 0)
      ? {}
      : { enabledMcpjsonServers: [...new Set(projectMcp.enabled)], disabledMcpjsonServers: [...new Set(projectMcp.disabled)] }),
  };
}

function scheduledPermissions(readOnly: boolean, servers: readonly string[], disabled: readonly unknown[]): NonNullable<SettingsFile['permissions']> {
  if (readOnly) {
    return {
      defaultMode: 'dontAsk',
      allow: ['Read', 'Glob', 'Grep', ...OWN_PARLEY_TOOLS],
      deny: ['Bash', 'PowerShell', 'Edit', 'Write', 'NotebookEdit', 'Agent', 'Task'],
    };
  }
  // Claude merges this allow list with the usual settings sources. Their deny rules still take precedence.
  const allowedServers = new Set([MCP_SERVER_NAME, ...servers.filter(name => /^[A-Za-z0-9_-]+$/.test(name) && !disabled.includes(name))]);
  return {
    defaultMode: 'dontAsk',
    allow: [
      'Bash', 'PowerShell', 'Edit', 'Write', 'NotebookEdit', 'WebFetch', 'WebSearch', 'Skill', 'Agent', 'Task',
      ...[...allowedServers].map(name => `mcp__${name}__*`),
    ],
  };
}

/** Файл настроек запуска общей песочницы: только HTTP-хуки, без строки статуса, родная песочница выключена (`sharedSandbox`). */
function sharedSandboxSettings({ hookUrl, hookEvents, hookTokenEnv, model, disablePlugins, own }: {
  hookUrl: string | undefined; hookEvents: readonly string[]; hookTokenEnv: string; model: string | undefined;
  disablePlugins: readonly string[]; own: { deny: readonly string[] } | undefined;
}): SettingsFile {
  // Без приёмника о вопросе и конце хода хост не узнал бы ничего: такой запуск не собирается.
  if (hookUrl === undefined) throw new Error('shared-sandbox-needs-hook-url');
  const hooks: Record<string, HookMatcher[]> = {};
  for (const event of hookEvents) hooks[event] = [{ hooks: [feedHook(hookUrl, event, hookTokenEnv)] }];
  return {
    hooks,
    sandbox: { enabled: false as const },
    ...(model === undefined ? {} : { model }),
    ...(own !== undefined
      ? { permissions: { blockWritesOutsideWorkingDirectories: true as const, allow: [...OWN_CLAUDE_TOOLS, ...OWN_PARLEY_TOOLS], deny: [...own.deny] } }
      : {}),
    ...(disablePlugins.length === 0 ? {} : { enabledPlugins: Object.fromEntries(disablePlugins.map((id) => [id, false as const])) }),
  };
}

/**
 * События, которые хост сам дописывает в журнал `events/<id>.jsonl` сессии общей песочницы, получив их HTTP-хуком: те, что
 * у прежнего пути пишет `cat >>` (`HOOK_EVENTS` и `StopFailure`). По ним свёртка активности находит вопрос и конец хода.
 */
export const JOURNAL_HOOK_EVENTS: readonly string[] = [...HOOK_EVENTS, ...GATED_JOURNAL_EVENTS];

function settingsObject(value: unknown): Record<string, unknown> {
  if (value === undefined) return {};
  if (value === null || typeof value !== 'object' || Array.isArray(value)) throw new Error('invalid-claude-session-settings');
  return value as Record<string, unknown>;
}

export async function readClaudeSettings(value: string, cwd: string): Promise<Record<string, unknown>> {
  try {
    return settingsObject(JSON.parse(value.trimStart().startsWith('{') ? value : await readFile(path.resolve(cwd, value), 'utf8')));
  } catch {
    throw new Error('Unable to load the saved Claude runner settings for this scheduled session.');
  }
}

function settingsArray(value: unknown): unknown[] {
  if (value === undefined) return [];
  if (!Array.isArray(value)) throw new Error('invalid-claude-session-settings');
  return value;
}

export function workSettingsJson(options: WorkSettingsOptions = {}): string {
  const generated = workSettings(options);
  const base = options.scheduled?.base;
  if (base === undefined) return `${JSON.stringify(generated, null, 2)}\n`;

  // Claude uses only the last --settings argument. Keep the runner's settings
  // and explicit rules in the single generated session file.
  const permissions = settingsObject(base.permissions);
  const hooks = settingsObject(base.hooks);
  const disabled = [...new Set([...settingsArray(base.disabledMcpjsonServers), ...(generated.disabledMcpjsonServers ?? [])])];
  const combined = {
    ...base,
    ...generated,
    ...(base.enabledPlugins === undefined && generated.enabledPlugins === undefined ? {} :
      { enabledPlugins: { ...settingsObject(base.enabledPlugins), ...generated.enabledPlugins } }),
    ...(base.disabledMcpjsonServers === undefined ? {} : {
      disabledMcpjsonServers: disabled,
      enabledMcpjsonServers: (generated.enabledMcpjsonServers ?? settingsArray(base.enabledMcpjsonServers))
        .filter(name => !disabled.includes(name)),
    }),
    hooks: { ...hooks, ...Object.fromEntries(Object.entries(generated.hooks).map(([event, groups]) => [
      event, [...groups, ...settingsArray(hooks[event])],
    ])) },
    permissions: {
      ...permissions,
      ...generated.permissions,
      allow: [...new Set([...settingsArray(permissions.allow), ...(generated.permissions?.allow ?? [])])],
      deny: [...new Set([...settingsArray(permissions.deny), ...(generated.permissions?.deny ?? [])])],
    },
  };
  return `${JSON.stringify(combined, null, 2)}\n`;
}

/**
 * Session files never follow an existing settings symlink or truncate a hard-linked
 * file. Directory handles and repeated identity checks bound path redirects; Node's
 * portable rename API still has a final parent-check/rename race (no openat/renameat).
 */
export async function writeSessionSettings(stateRoot: string, workDir: string, file: string, json: string): Promise<void> {
  const unsafe = (): Error => new Error('unsafe-session-settings-path');
  const same = (a: Stats, b: Stats): boolean => a.dev === b.dev && a.ino === b.ino;
  const rootStat = await lstat(stateRoot);
  if (!rootStat.isDirectory()) throw unsafe();
  const canonicalRoot = await realpath(stateRoot);
  const relative = path.relative(stateRoot, workDir);
  if (relative.startsWith('..') || path.isAbsolute(relative)) throw unsafe();
  const canonicalWork = path.join(canonicalRoot, relative);
  // Check every work-relative component, not only the final work directory.
  let component = canonicalRoot;
  const directories: { file: string; stat: Stats }[] = [{ file: component, stat: rootStat }];
  for (const part of relative.split(path.sep)) {
    component = path.join(component, part);
    const current = await lstat(component);
    if (!current.isDirectory()) throw unsafe();
    directories.push({ file: component, stat: current });
  }
  const parent = path.join(canonicalWork, 'settings');
  try { await mkdir(parent, { mode: 0o700 }); } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
  }
  const noFollow = constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK;
  const parentHandle = await open(parent, noFollow);
  let temporary: string | undefined;
  try {
    const parentStat = await parentHandle.stat();
    if (!parentStat.isDirectory()) throw unsafe();
    directories.push({ file: parent, stat: parentStat });
    const verifyParents = async (): Promise<void> => {
      if (await realpath(stateRoot) !== canonicalRoot || await realpath(workDir) !== canonicalWork) throw unsafe();
      for (const directory of directories) {
        const current = await lstat(directory.file);
        if (!current.isDirectory() || !same(current, directory.stat)) throw unsafe();
      }
      if (await realpath(parent) !== parent) throw unsafe();
    };
    const target = path.join(parent, path.basename(file));
    const leaf = async (): Promise<Stats | undefined> => {
      let current: Stats;
      try { current = await lstat(target); } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
        throw error;
      }
      if (!current.isFile()) throw unsafe();
      const handle = await open(target, noFollow);
      try {
        const opened = await handle.stat();
        if (!opened.isFile() || !same(current, opened)) throw unsafe();
        return opened;
      } finally { await handle.close(); }
    };
    await verifyParents();
    const before = await leaf();
    temporary = path.join(parent, `.settings-${randomUUID()}.tmp`);
    const handle = await open(temporary, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600);
    try { await handle.writeFile(json, 'utf8'); await handle.sync(); } finally { await handle.close(); }
    await verifyParents();
    const after = await leaf();
    if (before === undefined ? after !== undefined : after === undefined || !same(before, after) || before.size !== after.size || before.mtimeMs !== after.mtimeMs || before.ctimeMs !== after.ctimeMs) throw unsafe();
    await rename(temporary, target);
    temporary = undefined;
    await verifyParents();
  } finally {
    // Never remove through a redirected parent, even when cleaning up a failed write.
    try {
      if (temporary !== undefined) {
        const current = await lstat(parent).catch(() => undefined);
        const opened = await parentHandle.stat();
        if (current?.isDirectory() && same(current, opened) && await realpath(parent).catch(() => undefined) === parent) await unlink(temporary).catch(() => undefined);
      }
    } finally { await parentHandle.close(); }
  }
}

/**
 * Пишет `settings.json` работы и заводит каталог `events/`: хук умеет только
 * дописывать файл, каталог под него создаём мы.
 */
export async function writeWorkSettings(
  projectPath: string,
  workId: string,
  options: WorkSettingsOptions = {},
): Promise<string> {
  if (options.sessionId !== undefined && !/^s-\d+$/.test(options.sessionId)) throw new Error('invalid-session-id');
  const paths = workPaths(projectPath, workId);
  // Файл сессии (навигатор) важнее файла провайдера: у него свой путь и безопасная запись.
  const file =
    options.sessionId !== undefined
      ? path.join(paths.dir, 'settings', `${options.sessionId}.json`)
      : options.fileName !== undefined
        ? path.join(paths.dir, options.fileName)
        : options.provider === 'glm'
          ? path.join(paths.dir, 'settings-glm.json')
          : paths.settings;
  const root = await ensureStateDir(projectPath);
  if (options.sessionId !== undefined) await writeSessionSettings(root, paths.dir, file, workSettingsJson(options));
  await mkdir(paths.events, { recursive: true });
  if (options.sessionId === undefined) await writeFile(file, workSettingsJson(options), 'utf8');
  return file;
}
