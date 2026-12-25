import { access, readFile, stat } from 'node:fs/promises';
import { constants } from 'node:fs';
import { execFile } from 'node:child_process';
import path from 'node:path';
import { CLAUDE_MODELS, CODEX_MODELS, GLM_MODELS, LEGACY_EFFORTS, effortLabel, type EffortOption, type ModelOption } from './provider-models.js';
import { accountProviderEntry, customProviderEntry, customProvidersFile, isAccountRecord, isCustomProviderId, isManagedProviderId, readCustomProviders, type CustomAccountRecord, type CustomEndpointRecord, type CustomProviderRecord } from './custom-providers.js';
import { readSecret, type SecretId } from './secrets.js';
import { GROK_MIN_VERSION, isOpenCodeLegacy, parseOpenCodeVersion } from './cli-tools.js';
import { probeGrokCli, probeGrokVersion } from './grok-cli.js';
import { parseVersion } from './work/channel.js';
import type { Provider } from './session-index.js';
import { binaryOverride, expectedRunnerBinary, overrideMessage, overrideValue, resolveRunnerBinary } from './work/find-binary.js';
import { parleyHome } from './work/store.js';
import type { WorkProvider } from './work/types.js';

/**
 * В каком виде CLI принимает конфиг MCP-сервера — то есть чем становится
 * подстановка `{mcpConfig}`. `json-file` — путь к JSON (`claude --mcp-config`),
 * `codex-override` — `-c`-переопределение инлайн-таблицей TOML (у codex флага
 * под файл конфига нет, MCP-серверы живут в `~/.codex/config.toml`).
 * `qwen-system-settings` — сервер лежит в системном файле настроек сессии (`QWEN_CODE_SYSTEM_SETTINGS_PATH`,
 * `work/qwen-settings-file.ts`): подстановки `{mcpConfig}` у Qwen Code нет, сервер доходит через окружение.
 * `opencode-server` — OpenCode 2.x: сервер `parley` лежит в `OPENCODE_CONFIG_CONTENT` процесса `opencode serve`, которым
 * владеет хост (`work/opencode-config.ts`, спека 2026-11-12, 4.2–4.3); TUI получает только адрес сервера и пароль.
 * `kimi-native` — постоянная запись stdio, полномочия выдаются только окружению конкретного запуска.
 * `undefined` — провайдер MCP не принимает, координация ему недоступна.
 */
export type McpConfigKind = 'json-file' | 'codex-override' | 'qwen-system-settings' | 'opencode-server' | 'kimi-native';

/**
 * Чем запись карты связывается с сессией в логах провайдера: id задан снаружи
 * (`claude --session-id`) или сопоставляется по cwd и времени запуска —
 * спецификация, раздел 5.
 */
export type SessionLink = 'session-id' | 'cwd+time';

export type ProviderFamily = 'claude' | 'codex' | 'qwen' | 'opencode' | 'grok';

export interface RunnerConfig {
  /** Trusted built-in nonsensitive process environment; never settings.env or a key. */
  env?: Readonly<Record<string, string>>;
  /** Initial settings model; GLM resume keeps this or the persisted WorkSession.model. */
  settingsModel?: string;
  /** Host retrieves this secret only immediately before launch. */
  secret?: SecretId;
  /** Minimum verified CLI version; host checks it before launch side effects. */
  minVersion?: string;
  /**
   * Имя бинаря в PATH. Запускается только то, что уже стоит у пользователя,
   * и только немодифицированным — юридическая граница проекта.
   */
  command: string;
  /**
   * Аргументы запуска новой сессии координации. Подстановки: `{sessionUuid}` —
   * uuid, сгенерированный харнессом, `{mcpConfig}`, `{settingsFile}` — файл
   * настроек работы с хуками, `{systemPrompt}` — системная вставка гида,
   * `{channel}` — канал звонка, `{agent}` — роль, `{model}` и `{effort}` — выбор
   * из диалога окна (по `{model}` и `{effort}` в этом шаблоне окно узнаёт, что провайдер
   * их принимает: `supportsModel`, `supportsEffort`), `{prompt}` — стартовый бриф,
   * `{skillCatalog}` — `-c skills.include_instructions=false` Codex: убирает родной
   * каталог скиллов, только при включённом навигаторе и подтверждённом пути загрузки,
   * `{leanFlags}` — флаги облегчённого запуска (`work/lean.ts`), только у lean-сессии.
   * undefined — новая сессия запускается без аргументов.
   */
  args?: string[];
  /**
   * Аргументы для возобновления конкретной сессии. Подстановки:
   * `{providerSessionId}`, `{mcpConfig}`, `{settingsFile}`, `{systemPrompt}`,
   * `{channel}`, `{agent}`, `{model}`, `{effort}`, `{skillCatalog}`, `{leanFlags}`, `{prompt}` — указатель на письма
   * при подъёме спящей сессии (спецификация окна 7.2).
   * Системный промпт в транскрипте не хранится, поэтому вставка гида идёт и
   * сюда. undefined — провайдер не умеет открывать сессию по идентификатору,
   * запускаем без аргументов.
   */
  resumeArgs?: string[];
  /**
   * Аргументы режима одного ответа (`claude -p`): CLI получает промпт,
   * печатает ответ и выходит. Подстановка: `{prompt}`. Этим считается
   * дозаказ резюме (спецификация, раздел 6); undefined — провайдер так не умеет.
   */
  printArgs?: string[];
  /**
   * Ход помощника (спека 2026-10-14, 6.3): разовый запуск без терминала, инструменты — только MCP помощника.
   * Нет поля — провайдер помощнику не годится.
   */
  assistantArgs?: string[];
  /** То же со второго хода разговора: продолжение по `{providerSessionId}`. */
  assistantResumeArgs?: string[];
  mcpConfig?: McpConfigKind;
  /** Своя `CLAUDE_CONFIG_DIR` провайдера (спека своих провайдеров, 5.1); у встроенных нет. */
  configDir?: string;
  /** Как ключ уходит в процесс: `Authorization: Bearer` или `x-api-key` (спека, К11). */
  auth?: 'bearer' | 'api-key';
  /** Ключ не обязателен — адрес loopback (спека, 5.1). */
  keyOptional?: true;
}

/** Запись реестра. Набор id открыт: `providers.json` добавляет свои CLI. */
export interface ProviderEntry {
  id: WorkProvider;
  /** Trusted built-in transcript/CLI family; providers.json cannot define it. */
  family?: ProviderFamily;
  /** Короткая подпись для бейджа провайдера в списке. */
  label: string;
  /** Двухсимвольный маркер для узкой колонки: первой буквы не хватает — Claude и Codex совпали бы. */
  mark: string;
  /** Умеем ли читать историю сессий этого провайдера. */
  hasHistory: boolean;
  linkBy: SessionLink;
  runner: RunnerConfig;
  /**
   * Модели, из которых окно предлагает выбрать (`selectableModels`): значение `--model`, подпись и уровни
   * effort модели. У встроенных — из каталога `provider-models.ts` (у `codex` — из `codexModelsFile`, если он есть), у
   * прочих — из `providers.json`. Нет списка (`null` или поля нет — одно и то же, как и на проводе) —
   * окно контрол не показывает, а хост принимает любое значение, как и прежде. «По умолчанию» в
   * списке не хранится: это отсутствие выбора, без флага.
   */
  models?: readonly ModelOption[] | null;
  /**
   * `args` пришли из `providers.json`: принимает ли провайдер модель и effort, решает уже шаблон
   * человека (`supportsModel`, `supportsEffort`), и окно говорит об этом в карточке провайдера.
   * Поля нет — шаблон встроенный.
   */
  argsOverridden?: true;
  /** Описание своего провайдера с адресом, по которому построена запись (спека своих провайдеров, 5.3). */
  custom?: CustomEndpointRecord;
  /**
   * Запись аккаунта подписки, по которой построена запись (спека подписок 5.2). Отдельное поле навсегда: у аккаунта
   * нет адреса и ключа, а читатели `custom` берут `custom.baseUrl` и другие поля адреса. Условие «свой провайдер или
   * аккаунт» проверяют через `managedRecord` и `isManagedEntry`, а не вручную по двум полям.
   */
  account?: CustomAccountRecord;
}

/** Запись окна у провайдера, которым владеет окно (свой с адресом или аккаунт подписки): `custom ?? account`. */
export function managedRecord(entry: ProviderEntry): CustomProviderRecord | undefined {
  return entry.custom ?? entry.account;
}

/** Записью реестра владеет окно (свой провайдер или аккаунт), а не встроенный реестр и не `providers.json`. */
export function isManagedEntry(entry: ProviderEntry): boolean {
  return managedRecord(entry) !== undefined;
}

/**
 * У провайдера свой токен хуков `PARLEY_HOOK_CAPABILITY` и свой файл настроек `settings-<id>.json` (спека подписок 5.3,
 * К13): GLM, свой провайдер с адресом и аккаунт подписки. Общий `PARLEY_HOOK_TOKEN` остаётся у `claude` и `codex`.
 * Единственное место признака: `launch.ts` и хост берут его здесь, а не проверяют `custom` или `secret` поодиночке.
 */
export function ownsHookToken(entry: ProviderEntry): boolean {
  return entry.id === 'glm' || isManagedEntry(entry);
}

type BuiltinProvider = Provider | 'kimi' | 'grok';

/** Запись встроенного реестра: id из закрытого списка, всё остальное как у `ProviderEntry`. */
export interface ProviderInfo<Id extends BuiltinProvider = BuiltinProvider> extends Omit<ProviderEntry, 'id'> {
  id: Id;
}

/**
 * Настройки Codex, которые харнесс задаёт флагами `-c` (спека комнат Organic, 3.6) — и при запуске, и при
 * `resume`. Только своими `-c` в своих сессиях: личный конфиг человека в домашней папке Codex не читается и
 * не пишется, его `notify` в этих сессиях не зовётся.
 * - `mcp_servers.parley` — сервер координации (`{mcpConfig}`);
 * - `tui.terminal_title` — состояние в заголовке окна (OSC 0): спиннер идёт, пока агент работает,
 *   `status` даёт `Ready` и `Working`, при вопросе человеку заголовок становится
 *   `[ ! ] Action Required`; `session-id` — id треда;
 * - `tui.notifications` (`approval-requested`, `agent-turn-complete`), способ `osc9` и условие
 *   `always` — те же события уведомлениями терминала; по умолчанию они молчат, пока терминал «в фокусе»,
 *   а для Codex в pty хоста фокус всегда «есть»;
 * - `check_for_update_on_startup=false` — Codex не показывает на старте выбор «Update available», который
 *   блокирует сессию, запущенную с телефона; личный конфиг человека не трогается;
 * - `notify` человека не подменяется: конец хода Codex — OSC 9 и журнал (`task_complete`), спека 2026-10-07, 5.5;
 * - `skills.include_instructions` — родной каталог скиллов (`{skillCatalog}`): значение есть только при включённом
 *   навигаторе и подтверждённом пути загрузки, иначе пара выпадает и каталог остаётся полным.
 * - `{sandbox}` — `sandbox_mode` роли (`workspace-write` по умолчанию, `read-only` у ролей только для чтения);
 * - `{approvals}` — политика одобрений ключами `-c approval_policy=…` и `approvals_reviewer=…` (`work/codex-policy.ts`):
 *   по роли и настройке `codexWriteApprovals`, одни и те же пары при запуске и `resume`; флага `-a` в шаблоне нет
 *   (спека 2026-10-21, решения 9–11);
 * - `{trust}` — пара `-c projects={"<папка>"={trust_level="trusted"}}` (`trustArgs`): доверие к папке по согласию
 *   человека, которое хранит сам Parley (`trust.json`) и передаёт флагом; в `~/.codex` ничего не пишется. Нет
 *   согласия — подстановка выпадает (запуск до этого не доходит, спека 2026-10-21, 4.2–4.3).
 * Хуки Codex (`{codexHooks}`, `hooks.*`) включаются только в режиме `parley` настройки `codexWriteApprovals`
 * (спека 2026-10-21, решение 19): хуки не получают доверия, их одобряет человек в `/hooks`.
 * `{leanFlags}` — пары `-c mcp_servers.<id>.enabled=false` чужих серверов; есть только у lean-сессии (`work/lean.ts`).
 */
/** Флаги OSC-заголовка и уведомлений терминала Codex: общие для обычного запуска и гостевого PTY. */
export const CODEX_TUI_FLAGS: readonly string[] = [
  '-c',
  'tui.terminal_title=["spinner","status","session-id"]',
  '-c',
  'tui.notifications=["approval-requested","agent-turn-complete"]',
  '-c',
  'tui.notification_method="osc9"',
  '-c',
  'tui.notification_condition="always"',
  '-c',
  'check_for_update_on_startup=false',
];

const CODEX_CONFIG_FLAGS: readonly string[] = [
  '-c',
  '{mcpConfig}',
  '-c',
  '{developerInstructions}',
  '-c',
  '{sandbox}',
  '{approvals}',
  '{trust}',
  '-c',
  'project_doc_fallback_filenames=["CLAUDE.md"]',
  ...CODEX_TUI_FLAGS,
  '-c',
  '{skillCatalog}',
  '{codexHooks}',
  '{leanFlags}',
];

/**
 * Флаги запуска новой сессии Codex: `-c` (`CODEX_CONFIG_FLAGS`) и один флаг сверх них.
 * - `--no-daemon` — Codex с 0.157 по умолчанию идёт через общий фоновый демон, и тогда MCP-серверы и
 *   уведомления были бы детьми демона с его окружением, без `PARLEY_*` и `HARNAS_*`. Любой `-c` и так держит
 *   запуск «встроенным», флаг делает это явным.
 * Флага `-a on-request` больше нет: политика одобрений приходит ключами `-c` через `{approvals}` и по роли
 * (у ролей только для чтения это `never`, и сервер `parley` при нём работает — его инструменты одобрены конфигом
 * сервера), а `-c` одинаково принимают и запуск, и `resume`. При `resume` `--no-daemon` по-прежнему нет: принимает ли
 * `resume` этот флаг после id, на живом Codex не проверено (отказ разбора флагов провалил бы каждый подъём
 * спящей сессии).
 */
const CODEX_PARLEY_FLAGS: readonly string[] = ['--no-daemon', ...CODEX_CONFIG_FLAGS];

/**
 * Ход помощника (спека 2026-10-14, приложение A.2): только MCP помощника, без встроенных инструментов, без
 * настроек, хуков, плагинов и автопамяти человека. Промпт — сразу за `-p`: `--allowedTools`, `--tools` и
 * `--mcp-config` вариадические и «съели» бы его в конце.
 */
const CLAUDE_ASSISTANT_ARGS = [
  '-p', '{prompt}', '--output-format', 'stream-json', '--verbose', '--include-partial-messages',
  '--model', '{model}', '--mcp-config', '{mcpConfig}', '--strict-mcp-config', '--system-prompt', '{systemPrompt}',
  '--allowedTools', 'mcp__parley-assistant__*', '--tools', '', '--setting-sources', '', '--disable-slash-commands',
  '--settings', '{"autoMemoryEnabled":false}',
];
const CLAUDE_ASSISTANT_RESUME_ARGS = [...CLAUDE_ASSISTANT_ARGS, '--resume', '{providerSessionId}'];
/** Codex 0.162.0: хуки и `notify` человека, shell и прочие встроенные возможности выключены (приложение A.2). */
const CODEX_ASSISTANT_DISABLE = [
  'hooks', 'shell_tool', 'unified_exec', 'apps', 'plugins', 'browser_use', 'browser_use_external', 'computer_use',
  'goals', 'image_generation', 'view_image', 'multi_agent', 'skill_search', 'tool_suggest', 'sleep_tool',
].flatMap((feature) => ['--disable', feature]);
const CODEX_ASSISTANT_CONFIG = [
  '-c', 'web_search="disabled"', '-c', 'skills.include_instructions=false', '-c', 'include_apps_instructions=false',
  '-c', 'include_collaboration_mode_instructions=false', '-c', 'model_reasoning_effort="low"',
  '-c', '{mcpConfig}', '-c', '{developerInstructions}',
];
const CODEX_ASSISTANT_ARGS = [
  'exec', '--json', '--skip-git-repo-check', '--sandbox', 'read-only', '--ignore-user-config', '--ignore-rules',
  ...CODEX_ASSISTANT_DISABLE, ...CODEX_ASSISTANT_CONFIG, '--model', '{model}', '{prompt}',
];
/** У `exec resume` нет `--sandbox` — песочница ключом конфига. */
const CODEX_ASSISTANT_RESUME_ARGS = [
  'exec', 'resume', '--json', '--skip-git-repo-check', '--ignore-user-config', '--ignore-rules',
  ...CODEX_ASSISTANT_DISABLE, ...CODEX_ASSISTANT_CONFIG, '-c', 'sandbox_mode="read-only"',
  '--model', '{model}', '{providerSessionId}', '{prompt}',
];

/**
 * Реестр провайдеров: где брать историю и чем запускать.
 *
 * GLM здесь runner-only: своей истории у него нет (проверено, см.
 * specs/runners.md), поэтому в списке сессий он не появляется, но запустить
 * его в правой панели можно тем же PTY-менеджером.
 */
export const PROVIDERS: Readonly<Record<BuiltinProvider, ProviderInfo>> = {
  claude: {
    id: 'claude',
    family: 'claude',
    label: 'Claude',
    mark: 'Cl',
    hasHistory: true,
    // `--session-id <uuid>` задаёт имя jsonl-файла заранее: угадывать по времени
    // создания не нужно.
    linkBy: 'session-id',
    // Алиасы `--model` из документации Claude Code (`provider-models.ts`).
    models: CLAUDE_MODELS,
    runner: {
      command: 'claude',
      // `--settings` — документированный флаг Claude Code: файл мержится с
      // настройками пользователя, ничего в `~/.claude` не пишется (TUI v2, 4.2).
      args: [
        '--session-id',
        '{sessionUuid}',
        '--mcp-config',
        '{mcpConfig}',
        '--settings',
        '{settingsFile}',
        '{leanFlags}',
        '--append-system-prompt',
        '{systemPrompt}',
        // Флаг документирован, но скрыт из `--help`: research preview канала
        // (спецификация 2026-09-08, 4.4). Пустая подстановка выбрасывает пару
        // целиком, как у `--mcp-config`, — тогда сессия живёт по pull.
        '--dangerously-load-development-channels',
        '{channel}',
        // Модель и усилие из диалога окна или из карты сессии. Оба флага документированы
        // (code.claude.com/docs/en/cli-reference: `--model`, `--effort`), а без выбора пара
        // выпадает целиком, и сессия живёт на модели и усилии по умолчанию. Те же пары стоят и в
        // `resumeArgs`: effort возобновлённой сессии Claude Code сам не восстанавливает и без флага
        // уходит на умолчание (спека нормалайзера модели и effort, раздел 3, п. 6).
        // В карте хранится только явный выбор, без вычисленных defaults роли.
        '--model',
        '{model}',
        '--effort',
        '{effort}',
        '--agent',
        '{agent}',
        '--disallowedTools',
        '{disallowedTools}',
        // `--disallowedTools` вариадический: без `--` промпт стал бы ещё одним правилом запрета.
        // `--` ставится только при непустых `{disallowedTools}` и `{prompt}`.
        '--',
        '{prompt}',
      ],
      resumeArgs: [
        '--resume',
        '{providerSessionId}',
        '--mcp-config',
        '{mcpConfig}',
        '--settings',
        '{settingsFile}',
        '{leanFlags}',
        '--append-system-prompt',
        '{systemPrompt}',
        '--dangerously-load-development-channels',
        '{channel}',
        // Выбор из карты сессии (спека нормалайзера, 5.4). Нет выбора — пары выпадают, и модель
        // Claude Code при `--resume` восстанавливает сам.
        '--model',
        '{model}',
        '--effort',
        '{effort}',
        '--agent',
        '{agent}',
        '--disallowedTools',
        '{disallowedTools}',
        // Указатель на письма, которыми хост поднимает спящую сессию (спека окна
        // 7.2): первым ходом возобновлённой сессии. Ручной подъём идёт без него —
        // пустая подстановка просто выпадает. `--` не даёт вариадическому
        // `--disallowedTools` съесть промпт и ставится только при обоих значениях.
        '--',
        '{prompt}',
      ],
      // `-p <промпт>` — один ответ без интерактива: им считается дозаказ резюме.
      printArgs: ['-p', '{prompt}'],
      mcpConfig: 'json-file',
      assistantArgs: CLAUDE_ASSISTANT_ARGS,
      assistantResumeArgs: CLAUDE_ASSISTANT_RESUME_ARGS,
    },
  },
  codex: {
    id: 'codex',
    family: 'codex',
    label: 'Codex',
    mark: 'Cx',
    hasHistory: true,
    // Сверено по исходникам codex 0.159 (`codex-research.md`, п. 11.8): `resume_session_id`
    // помечен `#[clap(skip)]` и ставится только подкомандой `codex resume <SESSION_ID>`;
    // флага задать id новой сессии снаружи нет. Значит, запись карты связывается с
    // rollout-логом по cwd и времени запуска (спецификация, раздел 5).
    linkBy: 'cwd+time',
    // Рекомендуемые модели из документации Codex (`provider-models.ts`).
    models: CODEX_MODELS,
    runner: {
      // `codex [OPTIONS] [PROMPT]`: стартовый промпт — позиционный аргумент.
      // MCP-серверы codex берёт из `~/.codex/config.toml`; свой сервер добавляем
      // глобальным `-c mcp_servers.parley=<inline table>`, не трогая файл
      // пользователя. Файла-конфига MCP, как у claude, у codex нет.
      command: 'codex',
      // Свои настройки сессии — `CODEX_PARLEY_FLAGS`. Модель — `--model` (`-m`), усилие —
      // переопределением конфига: выделенного флага у Codex нет, а ключ `model_reasoning_effort`
      // есть в справочнике конфига. `-c key=value` разбирает значение как TOML (справочник CLI
      // Codex, флаг `--config`), поэтому строка в кавычках; так же передаёт усилие SDK самого Codex
      // (openai/codex, sdk/typescript/src/exec.ts). Как и у claude, без выбора обе пары выпадают; при
      // `resume` их нет, в отличие от claude: тред Codex помнит модель и усилие сам.
      args: [
        ...CODEX_PARLEY_FLAGS,
        '--model',
        '{model}',
        '-c',
        'model_reasoning_effort="{effort}"',
        '{prompt}',
      ],
      // `codex resume <SESSION_ID> [PROMPT]` — id или имя сессии, см. CLI самого Codex. Те же `-c`, что у
      // запуска (`-c mcp_servers` в тред не сохраняется, `notify` и заголовок тоже), а `--no-daemon` и
      // `-a` — только у запуска. Модель, усилие и политику одобрений Codex восстанавливает из треда сам.
      // Указатель на письма — позиционным промптом последним: первым ходом поднятой сессии.
      resumeArgs: ['resume', '{providerSessionId}', ...CODEX_CONFIG_FLAGS, '{prompt}'],
      mcpConfig: 'codex-override',
      assistantArgs: CODEX_ASSISTANT_ARGS,
      assistantResumeArgs: CODEX_ASSISTANT_RESUME_ARGS,
    },
  },
  glm: {
    id: 'glm',
    label: 'GLM',
    mark: 'GL',
    family: 'claude',
    hasHistory: true,
    linkBy: 'session-id',
    models: GLM_MODELS,
    runner: {
      command: 'claude',
      secret: 'zai',
      minVersion: '2.1.287',
      settingsModel: 'glm-5.3[1m]',
      // These must reach the process: host-managed Claude filters provider env from settings.
      env: {
        CLAUDE_CODE_PROVIDER_MANAGED_BY_HOST: '1',
        ANTHROPIC_BASE_URL: 'https://api.z.ai/api/anthropic',
        ANTHROPIC_DEFAULT_OPUS_MODEL: 'glm-5.3[1m]',
        ANTHROPIC_DEFAULT_SONNET_MODEL: 'glm-5.3[1m]',
        ANTHROPIC_DEFAULT_HAIKU_MODEL: 'glm-5.3-flash[1m]',
        CLAUDE_CODE_AUTO_COMPACT_WINDOW: '1000000',
        CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1',
        // Z.ai не даёт серверных проверок режима auto: без флага Claude Code держит первое действие на уведомлении о шлюзе.
        CLAUDE_CODE_AUTO_MODE_SERVER: '0',
        API_TIMEOUT_MS: '3000000',
      },
      args: [
        '--session-id',
        '{sessionUuid}',
        '--mcp-config',
        '{mcpConfig}',
        '--settings',
        '{settingsFile}',
        '{leanFlags}',
        '--append-system-prompt',
        '{systemPrompt}',
        '--model',
        '{model}',
        '--effort',
        '{effort}',
        '--agent',
        '{agent}',
        // «Только чтение» роли — как у claude: GLM — тот же Claude Code, флаг ему знаком.
        '--disallowedTools',
        '{disallowedTools}',
        // `--disallowedTools` вариадический: без `--` промпт стал бы ещё одним правилом запрета.
        // `--` ставится только при непустых `{disallowedTools}` и `{prompt}`.
        '--',
        '{prompt}',
      ],
      // Tier aliases suppress native restoration. Explicitly keep the configured launch model.
      resumeArgs: [
        '--resume',
        '{providerSessionId}',
        '--mcp-config',
        '{mcpConfig}',
        '--settings',
        '{settingsFile}',
        '{leanFlags}',
        '--append-system-prompt',
        '{systemPrompt}',
        '--model',
        '{model}',
        // Effort из карты: без флага возобновлённая сессия ушла бы на умолчание Claude Code.
        '--effort',
        '{effort}',
        '--agent',
        '{agent}',
        // «Только чтение» роли — как у claude: GLM — тот же Claude Code, флаг ему знаком.
        '--disallowedTools',
        '{disallowedTools}',
        // `--disallowedTools` вариадический: без `--` промпт стал бы ещё одним правилом запрета.
        // `--` ставится только при непустых `{disallowedTools}` и `{prompt}`.
        '--',
        '{prompt}',
      ],
      mcpConfig: 'json-file',
      assistantArgs: CLAUDE_ASSISTANT_ARGS,
      assistantResumeArgs: CLAUDE_ASSISTANT_RESUME_ARGS,
    },
  },
  // Qwen Code (spec 2026-11-11, 3.3): the official CLI in a pty. The Parley MCP server and hooks come from the
  // per-session system settings file (`QWEN_CODE_SYSTEM_SETTINGS_PATH`, `work/qwen-settings-file.ts`); there is no
  // `--settings` flag. `--yolo` is never used: the approval mode is `{approvalMode}`, always the start mode `auto` (DA1, spec 2026-11-12, 9.2). No `-i {prompt}` (spec 3.4
  // amendment): Qwen sends that turn before its MCP discovery ends, so the first turn has no Parley tools; the brief
  // goes out as `LaunchPlan.deferredPrompt`, typed once the session is ready. A positional prompt would be one-shot.
  // No model catalog and no effort in v1.
  qwen: {
    id: 'qwen',
    family: 'qwen',
    label: 'Qwen Code',
    mark: 'Qw',
    hasHistory: true,
    // `--session-id <uuid>` names the transcript and is used verbatim in hooks.
    linkBy: 'session-id',
    runner: {
      command: 'qwen',
      minVersion: '0.27.2',
      args: [
        '--session-id',
        '{sessionUuid}',
        '--approval-mode',
        '{approvalMode}',
        '--append-system-prompt',
        '{systemPrompt}',
        '-m',
        '{model}',
      ],
      // `--resume` appends to the same transcript and keeps the id; the system prompt is not stored there.
      resumeArgs: [
        '--resume',
        '{providerSessionId}',
        '--approval-mode',
        '{approvalMode}',
        '--append-system-prompt',
        '{systemPrompt}',
        '-m',
        '{model}',
      ],
      mcpConfig: 'qwen-system-settings',
    },
  },
  // OpenCode 2.x (spec 2026-11-12, 4.1–4.2): the TUI attaches to a per-session `opencode serve` owned by the host
  // (`host/src/opencode/server.ts`). `{serverUrl}` is the slot the host fills once that server answers; Parley names the
  // session itself (`-s ses_<uuid>`, which creates it or continues it). No `{prompt}`: the brief goes through the server
  // API. No model flag: the model goes into the server's config document. `{autoFlag}` is `--auto` for writable roles.
  opencode: {
    id: 'opencode',
    family: 'opencode',
    label: 'OpenCode',
    mark: 'Oc',
    hasHistory: true,
    linkBy: 'session-id',
    runner: {
      command: 'opencode',
      minVersion: '2.0.0',
      args: ['--server', '{serverUrl}', '-s', '{sessionId}', '{autoFlag}'],
      resumeArgs: ['--server', '{serverUrl}', '-s', '{providerSessionId}', '{autoFlag}'],
      mcpConfig: 'opencode-server',
    },
  },
  grok: {
    id: 'grok',
    family: 'grok',
    label: 'Grok Build',
    mark: 'Gr',
    hasHistory: false,
    linkBy: 'session-id',
    runner: { command: 'grok', minVersion: GROK_MIN_VERSION },
  },
  kimi: {
    id: 'kimi',
    label: 'Kimi Code',
    mark: 'Ki',
    hasHistory: false,
    linkBy: 'cwd+time',
    runner: { command: 'kimi', args: [], resumeArgs: ['--session', '{providerSessionId}'], mcpConfig: 'kimi-native' },
  },
};

/** Built-in Claude Code family, independent of provider label, command or allowed overrides. */
export function isClaudeCode(entry: ProviderEntry | WorkProvider): boolean {
  return typeof entry === 'string'
    ? Object.values(PROVIDERS).some(
        (provider) => provider.id === entry && provider.family === 'claude',
      ) || isCustomProviderId(entry)
    : entry.family === 'claude';
}

/**
 * Trusted family of a registry entry (or of a built-in / custom id). Custom endpoints and Claude accounts are
 * 'claude'; a providers.json entry carries no `family`, so it is null.
 */
export function providerFamily(entry: ProviderEntry | WorkProvider): ProviderFamily | null {
  if (typeof entry === 'string') {
    const builtin = Object.values(PROVIDERS).find((provider) => provider.id === entry);
    if (builtin !== undefined) return builtin.family ?? null;
    return isCustomProviderId(entry) ? 'claude' : null;
  }
  return entry.family ?? null;
}

/**
 * Dispatch by trusted family. Grok has its own ACP handlers; older call sites that don't opt in
 * must stay neutral (no Claude hooks, transcript, statusline or inline mail).
 */
export function byFamily<T>(
  entry: ProviderEntry | WorkProvider,
  branches: { claude: T; codex: T; qwen: T; opencode: T; neutral: T; grok?: T },
): T {
  const family = providerFamily(entry);
  switch (family) {
    case 'claude':
      return branches.claude;
    case 'codex':
      return branches.codex;
    case 'qwen':
      return branches.qwen;
    case 'opencode':
      return branches.opencode;
    case 'grok':
      return Object.hasOwn(branches, 'grok') ? branches.grok as T : branches.neutral;
    case null:
      return branches.neutral;
    default: {
      const unreachable: never = family;
      void unreachable;
      return branches.neutral;
    }
  }
}

/**
 * `CLAUDE_CONFIG_DIR`, под которым живёт процесс провайдера семейства Claude Code. У GLM хост срезает
 * переменную (`provider-env.ts`): его конфигурация — `~/.claude`, и значение из окружения хоста или ведущего
 * агента ему не принадлежит. Одно правило для запуска, каталога ролей и поиска скиллов.
 */
export function claudeConfigDirFor(entry: ProviderEntry, env: NodeJS.ProcessEnv): string | undefined {
  return entry.runner.configDir ?? (entry.runner.secret === 'zai' ? undefined : env.CLAUDE_CONFIG_DIR);
}

/** Провайдеры, чьи сессии попадают в список. */
export function providersWithHistory(): ProviderInfo<Provider>[] {
  return Object.values(PROVIDERS).filter((provider): provider is ProviderInfo<Provider> => provider.id !== 'kimi' && provider.id !== 'grok' && provider.hasHistory);
}

/**
 * Токен уровня effort: безопасен и в argv, и в кавычках TOML (`-c model_reasoning_effort="…"`) — ни
 * пробела, ни кавычки, ни обратной косой черты. Тем же правилом проверяют `substituteArgs` (до любой
 * подстановки), `resolveModelEffort`, уровни из `providers.json` и `parseMap`.
 */
export const EFFORT_TOKEN = /^[a-z][a-z0-9_-]{0,31}$/;

/**
 * Уровень effort — id из каталога модели (`ModelOption.efforts`): у Claude Code `low…max`, у моделей
 * Codex свои наборы, вплоть до `ultra`. Набор открыт, поэтому тип — строка; годится только значение,
 * проходящее `EFFORT_TOKEN`.
 */
export type EffortLevel = string;

/** Значения подстановок в шаблоны аргументов реестра. */
export interface RunnerSubstitutions {
  sessionUuid?: string;
  mcpConfig?: string;
  /** Путь к `settings.json` работы с хуками (дизайн TUI v2, раздел 4.2). */
  settingsFile?: string;
  /** Системная вставка гида (`work/guidance.ts`): кто ты и чем пользоваться. */
  systemPrompt?: string;
  /** Whole TOML assignment: developer_instructions=<JSON serialized layer>. */
  developerInstructions?: string;
  prompt?: string;
  providerSessionId?: string;
  /** Канал звонка: `server:parley` при включённом push, иначе подстановки нет. */
  channel?: string;
  /** Имя роли для `claude --agent` (спецификация 2026-09-08, 4.4). */
  agent?: string;
  /** Целое присваивание TOML `skills.include_instructions=false`: Codex без родного каталога скиллов. */
  skillCatalog?: string;
  /** Готовые пары `-c hooks.<Event>=…` (`work/codex-hooks.ts`): подставляются на место элемента, без значения — выпадают. */
  codexHooks?: readonly string[];
  /** Готовые пары `-c approval_policy=…`, `approvals_reviewer=…` (`work/codex-policy.ts`): разворачиваются на месте элемента, без значения — выпадают. */
  approvals?: readonly string[];
  /** Готовая пара `-c projects={…}` с доверием к папке (`trustArgs`): разворачивается на месте элемента, без значения — выпадает. */
  trust?: readonly string[];
  /** Готовые флаги облегчённого запуска (`work/lean.ts`): `--strict-mcp-config` у Claude, пары `-c …enabled=false` у Codex; без значения — выпадают. */
  leanFlags?: readonly string[];
  /** Модель новой сессии из диалога окна: `--model` у claude и codex. */
  model?: string;
  /**
   * Усилие: `--effort` у claude, `-c model_reasoning_effort` у codex. У codex значение встаёт в
   * кавычки строки шаблона без экранирования, поэтому `substituteArgs` пускает только `EFFORT_TOKEN`.
   */
  effort?: EffortLevel;
  disallowedTools?: string;
  sandbox?: string;
  /** `--approval-mode` Qwen Code: стартовый `auto` у каждой сессии (решение DA1); `yolo` — никогда. */
  approvalMode?: string;
  /** OpenCode: адрес сервера сессии — слот `OPENCODE_SERVER_URL_SLOT`, его заполняет хост, подняв сервер. */
  serverUrl?: string;
  /** OpenCode: `ses_<uuid>`, выданный Parley (`-s`). */
  sessionId?: string;
  /** OpenCode: `--auto` у пишущих ролей (спека 2026-11-12, 4.10); без значения — выпадает, своего флага перед ним нет. */
  autoFlag?: string;
}

// `notify` остался в списке ради старых записей providers.json: значения нет, и пара `-c {notify}` выпадает.
const PLACEHOLDER =
  /^\{(sessionUuid|mcpConfig|settingsFile|systemPrompt|developerInstructions|prompt|providerSessionId|channel|agent|notify|skillCatalog|codexHooks|approvals|trust|model|effort|disallowedTools|sandbox|leanFlags|approvalMode|serverUrl|sessionId|autoFlag)\}$/;

/**
 * Усилие можно подставить и внутрь строки шаблона (`model_reasoning_effort="{effort}"`):
 * Codex принимает его только значением TOML в `-c`. Остальным подстановкам это не нужно —
 * и не позволено: усилие проходит `EFFORT_TOKEN`, и его можно вставить в кавычки без
 * экранирования, а модель — произвольная строка.
 */
const INLINE_EFFORT = /\{effort\}/g;

/**
 * Подставляет значения в шаблон аргументов. Подстановка — целым элементом массива; внутри строки
 * шаблона умеет встать только `{effort}` (`model_reasoning_effort="{effort}"`), так что
 * `--model={model}` остаётся буквальной строкой (`supportsModel` такой шаблон не считает).
 *
 * Подстановка без значения выпадает вместе с флагом, который её вводит, —
 * предыдущим аргументом, если он пришёл из шаблона литералом и начинается с
 * `-`. Иначе от `--mcp-config {mcpConfig}` остался бы висячий флаг. Значение,
 * само похожее на флаг, соседа не уносит: оно литералом шаблона не было.
 *
 * Усилие, не прошедшее `EFFORT_TOKEN`, — исключение до любой подстановки: кавычка или пробел
 * разорвали бы TOML строки `model_reasoning_effort="{effort}"` или ушли бы в CLI лишним словом.
 */
export function substituteArgs(template: readonly string[], subs: RunnerSubstitutions): string[] {
  if (subs.effort !== undefined && !EFFORT_TOKEN.test(subs.effort)) {
    throw new Error(`effort ${JSON.stringify(subs.effort)} is not an effort level`);
  }
  const args: string[] = [];
  const fromTemplate: boolean[] = [];

  /** Пропавшая подстановка уносит флаг, который стоял перед ней литералом шаблона. */
  const dropWithFlag = (): void => {
    const last = args.length - 1;
    if (last >= 0 && fromTemplate[last] === true && args[last]?.startsWith('-') === true) {
      args.pop();
      fromTemplate.pop();
    }
  };

  for (const item of template) {
    // `--` перед `{prompt}` нужен, только если ему есть что закрывать (вариадический `--disallowedTools`)
    // и промпт задан; иначе он выпал бы в голый хвост запуска.
    if (item === '--') {
      if (subs.disallowedTools !== undefined && subs.prompt !== undefined) {
        args.push(item);
        fromTemplate.push(true);
      }
      continue;
    }
    const match = PLACEHOLDER.exec(item);
    if (match === null) {
      if (!item.includes('{effort}')) {
        args.push(item);
        fromTemplate.push(true);
        continue;
      }
      // Значения нет — выпадает вся строка вместе с её `-c`; есть — оно встаёт на место.
      if (subs.effort === undefined) {
        dropWithFlag();
        continue;
      }
      const effort = subs.effort;
      args.push(item.replace(INLINE_EFFORT, () => effort));
      fromTemplate.push(false);
      continue;
    }

    const value = subs[match[1] as keyof RunnerSubstitutions];
    if (Array.isArray(value)) {
      // Элемент-массив разворачивается на месте; флага-предшественника у него нет — пары `-c` в нём уже готовы.
      for (const part of value as readonly string[]) {
        args.push(part);
        fromTemplate.push(false);
      }
      continue;
    }
    if (value === undefined) {
      // У `{codexHooks}`, `{approvals}`, `{trust}`, `{leanFlags}` и `{autoFlag}` своего флага перед элементом нет — соседний флаг чужой.
      if (!['codexHooks', 'approvals', 'trust', 'leanFlags', 'autoFlag'].includes(match[1]!)) dropWithFlag();
      continue;
    }
    args.push(value as string);
    fromTemplate.push(false);
  }
  return args;
}

/** Команда и аргументы запуска новой сессии провайдера. */
export function startCommand(
  entry: ProviderEntry,
  subs: RunnerSubstitutions = {},
): { command: string; args: string[] } {
  return { command: entry.runner.command, args: substituteArgs(entry.runner.args ?? [], subs) };
}

/** Команда и аргументы возобновления сессии провайдера. */
export function resumeCommand(
  entry: ProviderEntry,
  subs: RunnerSubstitutions = {},
): { command: string; args: string[] } {
  return {
    command: entry.runner.command,
    args: substituteArgs(entry.runner.resumeArgs ?? [], subs),
  };
}

/** Команда и аргументы режима одного ответа: промпт на вход, ответ в stdout. */
export function printCommand(
  entry: ProviderEntry,
  subs: RunnerSubstitutions = {},
): { command: string; args: string[] } {
  return {
    command: entry.runner.command,
    args: substituteArgs(entry.runner.printArgs ?? [], subs),
  };
}

/** Команда хода помощника (спека 2026-10-14, 6.3); `null` — у провайдера нет шаблона, помощнику он не годится. */
export function assistantCommand(
  entry: ProviderEntry,
  subs: RunnerSubstitutions,
  resume: boolean,
): { command: string; args: string[] } | null {
  const template = resume ? entry.runner.assistantResumeArgs : entry.runner.assistantArgs;
  return template === undefined ? null : { command: entry.runner.command, args: substituteArgs(template, subs) };
}

/**
 * Семейства, которым аудит этапа 0 разрешил работать без человека (docs/audits/2026-12-07/agent-run-confinement.md).
 * Codex, Kimi и Qwen идут другим путём — под общей песочницей (этап 13, `agentReadAdapter`).
 */
export const AGENT_RUN_FAMILIES = ['claude'] as const;
export type AgentRunFamily = (typeof AGENT_RUN_FAMILIES)[number];

/** Проверенная версия CLI семейств `AGENT_RUN_FAMILIES` по имени команды: ниже — запуск не допускается. Взято из аудита этапа 0. */
export const AGENT_RUN_MIN_VERSIONS: Readonly<Record<string, string>> = { claude: '2.1.337' };

/**
 * Список аргументов запуска агента для Claude, записанный целиком: его доказала проба этапа 0 (ключ `claude` файла
 * `test/fixtures/agent-run/argv.json`, аудит docs/audits/2026-12-07/agent-run-confinement.md). Он не зависит от
 * шаблона помощника. Любая правка требует нового прогона пробы и новой фикстуры, а не правки фикстуры под код.
 */
const CLAUDE_AGENT_RUN_ARGS: readonly string[] = [
  '-p', '{prompt}', '--output-format', 'stream-json', '--verbose', '--include-partial-messages',
  '--model', '{model}', '--mcp-config', '{mcpConfig}', '--strict-mcp-config', '--system-prompt', '{systemPrompt}',
  '--allowedTools', 'mcp__parley-agent__*', '--tools', '', '--setting-sources', '', '--disable-slash-commands',
  '--settings', '{"autoMemoryEnabled":false}',
  '--no-session-persistence', '--max-turns', '100',
];

/** Шаблоны запуска по семейству. Запись провайдера шаблон не задаёт и не меняет (решение П11). */
const AGENT_RUN_TEMPLATES: Readonly<Record<AgentRunFamily, readonly string[]>> = { claude: CLAUDE_AGENT_RUN_ARGS };

export type AgentRunBlock = 'unsupported' | 'custom-command' | 'version-unknown' | 'version-old';

/**
 * Почему запись нельзя запускать без человека; `null` — можно. Эталонная команда семейства берётся из `PROVIDERS`
 * в коде, а не из реестра после `providers.json`: иначе подменённая команда стала бы эталоном сама для себя.
 */
export function agentRunBlock(entry: ProviderEntry, version: string | null): AgentRunBlock | null {
  // Codex, Kimi и Qwen: запись, команда и версия — те же, что у режима `own` (отказа `address` у них не бывает).
  if (ownCopyKind(entry) === 'shared') return ownCopyBlock(entry, version) as AgentRunBlock | null;
  const family = providerFamily(entry);
  if (family === null || !(AGENT_RUN_FAMILIES as readonly string[]).includes(family)) return 'unsupported';
  if (entry.runner.command !== PROVIDERS[family as AgentRunFamily].runner.command) return 'custom-command';
  const have = version === null ? null : parseVersion(version);
  if (have === null) return 'version-unknown';
  const need = parseVersion(AGENT_RUN_MIN_VERSIONS[entry.runner.command] ?? '');
  if (need === null) return 'version-unknown';
  for (let i = 0; i < 3; i += 1) {
    if (have[i] !== need[i]) return (have[i] as number) > (need[i] as number) ? null : 'version-old';
  }
  return null;
}

/** Нижняя версия CLI для запуска без человека; `null` — её нет. */
export const agentRunMinVersion = (entry: ProviderEntry): string | null =>
  ownCopyKind(entry) === 'shared' ? ownCopyMinVersion(entry) : AGENT_RUN_MIN_VERSIONS[entry.runner.command] ?? null;

/**
 * Значения запуска без человека: названные в `required` обязательны, и ни одно из `names` не начинается с `-` — иначе CLI
 * прочёл бы его как флаг. Это ошибка вызывающего, а не состояние провайдера, поэтому исключение; в тексте только имя поля.
 */
export function assertAgentRunValues(values: Readonly<Record<string, string | null | undefined>>, names: readonly string[], required: readonly string[]): void {
  for (const name of required) {
    if (values[name] === undefined || values[name] === null || values[name] === '') throw new Error(`agent run argument "${name}" is required`);
  }
  for (const name of names) {
    if (values[name]?.startsWith('-') === true) throw new Error(`agent run argument "${name}" starts with a dash`);
  }
}

/**
 * Команда запуска агента; `null` — семейство не допущено или команда подменена. Версию проверяет вызывающий через
 * `agentRunBlock`. Для допущенной записи `prompt`, `mcpConfig` и `systemPrompt` обязательны, а они и `model` не
 * начинаются с `-`: иначе CLI прочёл бы значение как флаг, а `substituteArgs` молча убрал бы флаг без значения.
 * Это ошибка вызывающего, а не состояние провайдера, поэтому бросаем исключение; в тексте только имя поля, не значение.
 */
export function agentRunCommand(
  entry: ProviderEntry,
  subs: RunnerSubstitutions,
): { command: string; args: string[] } | null {
  const block = agentRunBlock(entry, null);
  if (block === 'unsupported' || block === 'custom-command' || ownCopyKind(entry) === 'shared') return null;
  assertAgentRunValues(subs as Record<string, string | undefined>, ['prompt', 'model', 'mcpConfig', 'systemPrompt'], ['prompt', 'mcpConfig', 'systemPrompt']);
  const family = providerFamily(entry) as AgentRunFamily;
  return { command: entry.runner.command, args: substituteArgs(AGENT_RUN_TEMPLATES[family], subs) };
}

/** Переменные сессии, которые не должны попасть в CLI агента; то же правило, что `SESSION_ENV` пробы этапа 0. */
export const AGENT_RUN_ENV_DROP: RegExp = /^(CLAUDECODE$|CLAUDE_CODE_|CLAUDE_EFFORT$|CLAUDE_PID$|PARLEY_|HARNAS_)/;

/** Копия окружения без переменных сессии; вход не меняется. */
export function agentRunEnv(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  return Object.fromEntries(Object.entries(env).filter(([name]) => !AGENT_RUN_ENV_DROP.test(name)));
}

/**
 * Провайдеры режима `own` на границе этапа 11 (Р10 спеки agents v2, задача 11.2) — по id записи, а не по семейству:
 * аккаунты подписки и чужие записи на CLI Claude не допускаются. Claude с адресом (GLM, свой провайдер) — другой путь,
 * общая песочница Parley (`ownCopyKind`, задача 12.5); Codex, Kimi и Qwen — тоже (`OWN_SHARED_PROVIDERS`, задачи 12.7–12.9).
 */
export const OWN_COPY_PROVIDERS = ['claude'] as const;

/** Встроенные записи, у которых режим `own` идёт только под общей песочницей Parley (адаптер — `work/own-adapter.ts`). */
export const OWN_SHARED_PROVIDERS = ['codex', 'kimi', 'qwen'] as const;

/**
 * Путь режима `own` у записи (Р5 и Р11 спеки общей песочницы, задача 12.5): `subscription` — Claude по подписке на границе
 * этапа 11, `address` — CLI Claude со своим адресом и ключом (GLM и свой провайдер с адресом) под общей песочницей,
 * `shared` — другой встроенный CLI под общей песочницей (Codex, 12.7; Kimi, 12.8; Qwen, 12.9), `null` — режима нет (аккаунт подписки и прочие).
 * Решает запись, а не id: id своего провайдера произвольный.
 */
export function ownCopyKind(entry: ProviderEntry): 'subscription' | 'address' | 'shared' | null {
  if ((OWN_COPY_PROVIDERS as readonly string[]).includes(entry.id)) return 'subscription';
  if (entry.account !== undefined) return null;
  if ((OWN_SHARED_PROVIDERS as readonly string[]).includes(entry.id)) return 'shared';
  return entry.id === 'glm' || entry.custom !== undefined ? 'address' : null;
}

/** Запись, с которой сверяется провайдер `own`: встроенная из кода или построенная заново по записи своего провайдера. */
function ownCopyBuiltin(entry: ProviderEntry): ProviderEntry | null {
  const kind = ownCopyKind(entry);
  if (kind === null) return null;
  if (kind === 'subscription') return PROVIDERS.claude;
  if (kind === 'shared') return PROVIDERS[entry.id as (typeof OWN_SHARED_PROVIDERS)[number]];
  return entry.custom === undefined ? PROVIDERS.glm : customProviderEntry(entry.custom);
}

const OWN_HOST_LABEL = /^[a-z0-9_](?:[a-z0-9_-]{0,61}[a-z0-9_])?$/;

/**
 * Хост адреса провайдера для прокси общей песочницы (Р6, задача 12.5) или `null` — прокси такой адрес не пропустит: нужен
 * `https` на порту 443 и полное доменное имя. IP в любой записи (парсер URL приводит её к обычной), `localhost`, имя без
 * точки (местная сеть) — нет. Имя, которое ведёт в частную сеть, видно только после DNS: его проверяет хост.
 */
export function ownProviderHost(entry: ProviderEntry): string | null {
  let url: URL;
  try { url = new URL(entry.runner.env?.ANTHROPIC_BASE_URL ?? ''); } catch { return null; }
  if (url.protocol !== 'https:' || url.port !== '') return null;
  const host = url.hostname.toLowerCase().replace(/\.$/, '');
  const labels = host.split('.');
  // Последняя метка из цифр — запись IPv4; скобки IPv6 не проходят по знакам меток.
  if (host.length > 253 || labels.length < 2 || !labels.every(label => OWN_HOST_LABEL.test(label))) return null;
  return /^\d+$/.test(labels.at(-1)!) || labels.at(-1) === 'localhost' ? null : host;
}

/**
 * Версия CLI, на которой записана проверка; ниже — отказ. Claude — граница записи (docs/audits/2026-12-11/own-copy-hardlink.md),
 * Codex, Kimi и Qwen — адаптеры общей песочницы (docs/audits/2026-12-12/own-sandbox-12.7.md, own-sandbox-12.8.md, own-sandbox-12.9.md).
 */
export const OWN_COPY_MIN_VERSIONS: Readonly<Record<string, string>> = { claude: '2.1.345', codex: '0.177.1', kimi: '2.8.1', qwen: '0.29.6' };

/**
 * Встроенные инструменты Claude у сессии `own` — список `--tools` целиком: файловые, `Bash` и `ToolSearch`. Остальные
 * (`Task`, `Workflow`, `RemoteTrigger`, `CronCreate`, `SendMessage`, `WebSearch`, `Monitor`, `PushNotification`, …)
 * действуют мимо песочницы Bash. Имена — из `system/init.tools` версии 2.1.345.
 */
export const OWN_CLAUDE_TOOLS: readonly string[] = ['Read', 'Write', 'Edit', 'NotebookEdit', 'Bash', 'ToolSearch'];

/**
 * Переменные окружения хоста, которые получает процесс сессии `own`: путь, язык, терминал. Список разрешённых, а не
 * вычитание: `SSH_AUTH_SOCK`, `GIT_ASKPASS`, токены и ключи (в том числе ключи API самого CLI) и `CLAUDE_CONFIG_DIR` сюда
 * не входят. Вход CLI `claude` — его собственное хранилище под `HOME`, как в проверке 11.0 (с явным `CLAUDE_CONFIG_DIR`
 * CLI 2.1.341 не нашёл вход, docs/audits/2026-12-10/own-copy-confinement.md).
 */
export const OWN_ENV_ALLOW: readonly string[] = [
  'PATH', 'HOME', 'USER', 'LOGNAME', 'SHELL', 'TZ', '__CF_USER_TEXT_ENCODING',
  'LANG', 'LANGUAGE', 'LC_ALL', 'LC_CTYPE', 'LC_COLLATE', 'LC_MESSAGES', 'LC_MONETARY', 'LC_NUMERIC', 'LC_TIME',
  'TERM', 'COLORTERM', 'TERM_PROGRAM', 'TERM_PROGRAM_VERSION',
];

/** Git внутри копии — без глобальной и системной настройки (там бывает `credential.helper`) и без запроса пароля. */
export const OWN_GIT_ENV: Readonly<Record<string, string>> = {
  GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1', GIT_TERMINAL_PROMPT: '0',
};

/**
 * Окружение процесса сессии `own`: разрешённые переменные хоста, поверх — то, что ставит запуск сессии (`LaunchPlan.env`:
 * переменные Parley, `TMPDIR` копии), и `OWN_GIT_ENV` последним. Вход не меняется.
 */
export function ownCopyEnv(inherited: NodeJS.ProcessEnv, planEnv: Readonly<Record<string, string>>): Record<string, string> {
  const env: Record<string, string> = {};
  for (const name of OWN_ENV_ALLOW) {
    const value = inherited[name];
    if (value !== undefined) env[name] = value;
  }
  return { ...env, ...planEnv, ...OWN_GIT_ENV };
}

export type OwnCopyBlock = 'unsupported' | 'custom-command' | 'address' | 'version-unknown' | 'version-old';

/** Нижняя версия CLI режима `own` у записи: у Claude с адресом тот же CLI и та же граница, что у `claude`. */
export const ownCopyMinVersion = (entry: ProviderEntry): string | null =>
  OWN_COPY_MIN_VERSIONS[ownCopyKind(entry) === 'address' ? 'claude' : entry.id] ?? null;

/**
 * Почему запись не эталонная без проверки версии: `null` — эталон. То же сравнение, что в `ownCopyBlock`, но без версии CLI —
 * для точек, где версию проверяет свой допуск (гостевой запуск сверяет её с точным списком проверенных).
 */
export function ownCopyShapeProblem(entry: ProviderEntry): 'unsupported' | 'custom-command' | 'address' | null {
  const builtin = ownCopyBuiltin(entry);
  if (builtin === null) return 'unsupported';
  if (entry.family !== builtin.family || entry.runner.command !== builtin.runner.command
    || (['args', 'resumeArgs', 'env'] as const).some(key => JSON.stringify(entry.runner[key] ?? null) !== JSON.stringify(builtin.runner[key] ?? null))) {
    return 'custom-command';
  }
  if (ownCopyKind(entry) === 'address' && ownProviderHost(entry) === null) return 'address';
  return null;
}

/**
 * Почему запись нельзя запускать в режиме `own`; `null` — можно. Эталон — запись провайдера из `PROVIDERS` в коде, у своего
 * провайдера с адресом — построенная по его записи: команда, аргументы запуска и продолжения, окружение. У записи с
 * адресом — ещё и сам адрес (`ownProviderHost`). Версия — не ниже `ownCopyMinVersion`.
 */
export function ownCopyBlock(entry: ProviderEntry, version: string | null): OwnCopyBlock | null {
  const shape = ownCopyShapeProblem(entry);
  if (shape !== null) return shape;
  const have = version === null ? null : parseVersion(version);
  const need = parseVersion(ownCopyMinVersion(entry) ?? '');
  if (have === null || need === null) return 'version-unknown';
  for (let i = 0; i < 3; i += 1) {
    if (have[i] !== need[i]) return (have[i] as number) > (need[i] as number) ? null : 'version-old';
  }
  return null;
}

/**
 * Принимает ли провайдер модель при запуске. Решает шаблон, а не отдельный признак реестра:
 * флаг подтверждён документацией CLI ровно там, где он стоит в `args`, а оверрайд
 * `providers.json` без `{model}` честно его выключает. Не принимает — выбор молча
 * отбрасывается (`substituteArgs`), а окно контрол прячет.
 *
 * Считается только `{model}` целым элементом, как его и подставляет `substituteArgs`: внутри
 * строки (`--model={model}`) он не подставился бы, и окно показало бы контрол, а в команду ушёл
 * бы буквальный `--model={model}`.
 */
export const supportsModel = (entry: ProviderEntry): boolean =>
  // OpenCode's TUI has no model flag: the model goes into the server config document (`opencode-config.ts`, spec 2026-11-12, 4.3),
  // Kimi also applies choices through ACP config rather than CLI flags. These routes accept a model.
  entry.runner.mcpConfig === 'kimi-native' || entry.runner.mcpConfig === 'opencode-server' || (entry.runner.args ?? []).some((item) => item === '{model}');

/**
 * Принимает ли провайдер усилие при запуске — по тому же правилу, что и модель, но `{effort}`
 * подставляется и внутри строки шаблона (`model_reasoning_effort="{effort}"`), поэтому годится
 * любой элемент с ним.
 */
export const supportsEffort = (entry: ProviderEntry): boolean =>
  (entry.runner.mcpConfig === 'kimi-native' && (entry.models ?? []).some((model) => (model.efforts?.length ?? 0) > 0)) ||
  (entry.runner.args ?? []).some((item) => item.includes('{effort}'));

/**
 * Список моделей для окна: из записи реестра (встроенный или из `providers.json`) и только если
 * шаблон запуска вообще принимает модель. `null` — списка нет: окно контрол не показывает, а хост
 * принимает любое значение по прежнему правилу. Отдаётся копия: ответ уходит по проводу, и правка
 * получателем не должна доходить до реестра — в том числе правка уровней: массив уровней у моделей
 * каталога общий.
 */
export function selectableModels(entry: ProviderEntry): ModelOption[] | null {
  const list = entry.models;
  if (!supportsModel(entry) || list === undefined || list === null || (list.length === 0 && entry.runner.mcpConfig !== 'kimi-native')) {
    return null;
  }
  return list.map((model) =>
    model.efforts === undefined || model.efforts === null
      ? { ...model }
      : { ...model, efforts: model.efforts.map((effort) => ({ ...effort })) },
  );
}

/**
 * Что именно запускается вместо команды провайдера. Оверрайд нужен
 * нестандартным установкам и тестам, где вместо настоящего агента стоит stub;
 * никакой подмены бинаря за спиной пользователя здесь нет.
 */
export function commandBinary(command: string, env: NodeJS.ProcessEnv = process.env): string {
  return overrideValue(command, env) ?? command;
}

/**
 * Метки родительской сессии: Claude Code ставит их своим дочерним процессам, а
 * харнесс — никогда. Значит, значение в окружении — наследство: хост или CLI
 * запущен из сессии Claude Code. Агент с такой меткой считает себя вложенным в чужую
 * сессию, а интерактивный вдобавок перестаёт писать транскрипт (claude 2.1.283:
 * «Transcript saving is off — inherited CLAUDE_CODE_CHILD_SESSION marker») —
 * тот самый, по которому харнесс строит индекс сессий, метрики и страховку
 * активности. Claude Code и сам поднимает свои фоновые сессии без этих меток.
 */
const PARENT_SESSION_ENV = [
  'CLAUDE_CODE_CHILD_SESSION',
  'CLAUDE_CODE_SESSION_ID',
  'CLAUDE_CODE_BRIDGE_SESSION_ID',
];

/** Окружение запускаемого агента: всё то же, кроме меток родительской сессии. */
export function agentEnv(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const clean = { ...env };
  for (const name of PARENT_SESSION_ENV) delete clean[name];
  return clean;
}

async function isExecutableFile(candidate: string): Promise<boolean> {
  try {
    const info = await stat(candidate);
    if (!info.isFile()) return false;
    await access(candidate, constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

/**
 * Есть ли команда провайдера в PATH. `spawn_session` отказывает сразу, если
 * бинаря нет (спецификация, раздел 8), — записи в карте при этом не появляется.
 *
 * Учитывается та же переменная-оверрайд, что и при запуске в PTY
 * (`work/find-binary.ts`): иначе проверка отвергала бы
 * провайдера, которого харнесс на самом деле запустит.
 */
export async function commandInPath(
  command: string,
  env: NodeJS.ProcessEnv = process.env,
): Promise<boolean> {
  const binary = commandBinary(command, env);
  if (binary === '') return false;
  if (binary.includes(path.sep)) return isExecutableFile(path.resolve(binary));

  for (const dir of (env['PATH'] ?? '').split(path.delimiter)) {
    if (dir === '') continue;
    if (await isExecutableFile(path.join(dir, binary))) return true;
  }
  // Точный ожидаемый бинарь CLI из таблицы — тот же запасной путь, что у `resolveRunnerBinary`; не при подмене.
  const expected = binary === command ? expectedRunnerBinary(command, env) : null;
  return expected !== null && isExecutableFile(expected);
}

/** Local, bounded version-only probe; no session/config/authentication operation. */
export async function probeCliVersion(command: string, timeoutMs = 3000, env: NodeJS.ProcessEnv = process.env): Promise<string | null> {
  if (command === 'grok') {
    const found = await resolveRunnerBinary(command, env).catch(() => null);
    return found === null ? null : probeGrokVersion(found.path, env, timeoutMs);
  }
  // Тот же бинарь, что запускается (подмена, PATH, точный ожидаемый путь); не нашли — как раньше, по имени.
  const binary = await resolveRunnerBinary(command, env).then((found) => found.path, () => commandBinary(command, env));
  return new Promise((resolve) => {
    const child = execFile(binary, ['--version'], {
      env, timeout: timeoutMs, killSignal: 'SIGKILL', windowsHide: true,
    }, (error, stdout) => {
      // OpenCode prints `opencode v2.2.7` (2.x) or a bare `1.19.5` (1.x): its own parser keeps unknown output out.
      if (command === 'opencode') return resolve(error === null ? parseOpenCodeVersion(stdout) : null);
      const version = error === null ? parseVersion(stdout) : null;
      resolve(version === null ? null : version.join('.'));
    });
    child.stdin?.on('error', () => {});
    child.stdin?.end();
  });
}

/** Custom commands cannot receive the built-in Z.ai authentication contract. */
export function providerCompatibilityError(entry: ProviderEntry): string | null {
  if (entry.family === 'grok' && (entry.runner.command !== 'grok' || entry.argsOverridden === true)) {
    return 'Grok Build requires its official CLI and does not support runner command or argument overrides';
  }
  if (entry.runner.secret === undefined) return null;
  const name = entry.custom?.label ?? 'GLM';
  if (entry.runner.command !== 'claude') return `${name} requires the official claude command; custom runner commands are unsupported`;
  const flags = [...(entry.runner.args ?? []), ...(entry.runner.resumeArgs ?? [])];
  return flags.some((arg) => /^--(?:bare|safe-mode|setting-sources)(?:=|$)/.test(arg))
    ? `${name} runner template is unsupported: --bare, --safe-mode and --setting-sources conflict with the shared host-managed configuration`
    : null;
}

export interface ProviderReadiness {
  /** `sign-in` — у аккаунта подписки нет входа (спека подписок 5.5); CLI и версия при этом в порядке. */
  needs: 'cli' | 'key' | 'sign-in' | null;
  /** Incompatible runner, distinct from an install/key action. */
  error: string | null;
  version: string | null;
}

export interface ProviderReadinessOptions {
  env?: NodeJS.ProcessEnv;
  /** Explicit null means an unknown version; absence requests a fresh probe. */
  version?: string | null;
  probeVersion?: (command: string) => Promise<string | null>;
  /** Optional snapshot when the caller has already read the key for its hint. */
  keyPresent?: boolean;
  /**
   * Вошёл ли аккаунт подписки (его даёт служба входа хоста, спека подписок 5.5): `null` — не проверялось,
   * для аккаунта это тоже «нужен вход». Остальные провайдеры поле не читают.
   */
  signedIn?: boolean | null;
}

/** Shared preflight, before map/settings/worktree changes. Never returns a key. */
export async function providerReadiness(entry: ProviderEntry, options: ProviderReadinessOptions = {}): Promise<ProviderReadiness> {
  const error = providerCompatibilityError(entry);
  if (error !== null) return { needs: null, error, version: null };
  const env = options.env ?? process.env;
  if (entry.family === 'grok') {
    const cli = await probeGrokCli(env);
    return { version: cli.version, error: null, needs: cli.status !== 'supported' ? 'cli' : options.signedIn === false ? 'sign-in' : null };
  }
  if (!(await commandInPath(entry.runner.command, env))) return { needs: 'cli', error: null, version: null };
  let version: string | null = null;
  if (entry.runner.minVersion !== undefined) {
    version = options.version !== undefined
      ? options.version
      : await (options.probeVersion ?? ((command) => probeCliVersion(command, 3000, env)))(entry.runner.command);
    const have = version === null ? null : parseVersion(version);
    const need = parseVersion(entry.runner.minVersion);
    const supported = have !== null && need !== null && (
      have[0] > need[0] || (have[0] === need[0] && (have[1] > need[1] || (have[1] === need[1] && have[2] >= need[2])))
    );
    if (!supported) return { needs: 'cli', error: null, version };
  }
  // Вход — после CLI и версии: без подходящего `claude` проверять его не у кого (спека подписок 5.5).
  if ((entry.account !== undefined && options.signedIn !== true) || (entry.id === 'kimi' && options.signedIn === false)) return { needs: 'sign-in', error: null, version };
  if (entry.runner.secret !== undefined && entry.runner.keyOptional !== true && !(options.keyPresent ?? ((await readSecret(entry.runner.secret)) !== null))) {
    return { needs: 'key', error: null, version };
  }
  return { needs: null, error: null, version };
}

/** Safe refusal text shared by MCP and host; includes no credentials. */
export function providerReadinessError(entry: ProviderEntry, readiness: ProviderReadiness, env: NodeJS.ProcessEnv = process.env): string | null {
  if (readiness.error !== null) return readiness.error;
  // Провайдер окна называется своим именем (`entry.label`: у аккаунта с пустой меткой стандартное уже посчитано).
  const name = isManagedEntry(entry) || entry.family === 'qwen' ? entry.label : 'GLM';
  // The CLI the version belongs to: Qwen Code has its own; every other versioned entry runs Claude Code.
  const cli = entry.family === 'qwen' ? entry.runner.command : 'Claude Code';
  if (entry.family === 'grok') {
    if (readiness.needs === 'cli') return `Install or update the official Grok Build CLI (${GROK_MIN_VERSION} or newer with ACP v1 support)`;
    if (readiness.needs === 'sign-in') return 'Grok Build sign-in is required or has not been verified. Open Settings → Providers';
  }
  if (readiness.needs === 'sign-in' && entry.id === 'kimi') return 'Kimi Code is not signed in. Run kimi login and try again.';
  if (readiness.needs === 'sign-in') return `${name} is not signed in: open Settings → Providers and press Sign in`;
  if (readiness.needs === 'cli') {
    const override = binaryOverride(entry.runner.command, env);
    const hint = override === undefined ? '' : overrideMessage(override.name, override.value);
    // DO1: a 1.x OpenCode is found but never run; the card says what to do instead of a generic "newer required".
    if (entry.family === 'opencode' && readiness.version !== null && isOpenCodeLegacy(readiness.version)) {
      const message = `OpenCode 1.x found (${readiness.version}); Parley supports 2.x: install OpenCode 2 and check again`;
      return hint ? `${message}. ${hint}` : message;
    }
    if (entry.runner.minVersion === undefined) {
      return hint || `command ${entry.runner.command} is not in PATH — provider ${entry.id} is unavailable`;
    }
    const requirement = `${name} requires ${cli} ${entry.runner.minVersion} or newer`;
    return hint ? `${requirement}. ${hint}` : `${requirement}; install or update the CLI and check again`;
  }
  if (readiness.needs !== 'key') return null;
  return entry.custom === undefined
    ? 'GLM requires a saved Z.ai key in Providers'
    : `${entry.custom.label} requires a saved key in Settings → Providers`;
}

/** Необязательный файл переопределений и дополнений реестра. */
export function providersFile(): string {
  return path.join(parleyHome(), 'providers.json');
}

/**
 * Каталог моделей Codex, снятый хостом с `codex debug models` (спека нормалайзера, 5.2): файл Parley в доме,
 * `{ "fetchedAt": "<ISO>", "models": ModelOption[] }`. Пишет его только хост, атомарно, после удачной пробы.
 * `loadProviders` подставляет его модели в запись `codex`, поэтому окно, хост и MCP агента (отдельный
 * процесс) видят один список.
 */
export function codexModelsFile(): string {
  return path.join(parleyHome(), 'codex-models.json');
}

/**
 * Каталог моделей Qwen Code, снятый хостом через `qwen --acp` (спека 2026-11-12, 8.4): файл Parley в доме, форма та же, что у
 * `codexModelsFile`. Пишет его только хост, атомарно, после удачной пробы; `loadProviders` кладёт его модели в запись `qwen`.
 */
export function qwenModelsFile(): string {
  return path.join(parleyHome(), 'qwen-models.json');
}

/**
 * OpenCode model catalog taken by the host from `opencode models --standalone` (spec 2026-11-12, 4.7): a Parley file in the home,
 * the same shape as `qwenModelsFile`. Only the host writes it, atomically, after a good probe; `loadProviders` puts its models into the
 * `opencode` entry.
 */
export function opencodeModelsFile(): string {
  return path.join(parleyHome(), 'opencode-models.json');
}

/** Sanitized Kimi CLI model metadata, shared by host, renderer and agent processes. */
export function kimiModelsFile(): string {
  return path.join(parleyHome(), 'kimi-models.json');
}

/**
 * Пределы подписи модели и описания уровня из каталога CLI: длиннее обрезают и разбор `codex debug models` в хосте,
 * и чтение `codexModelsFile` — внешний ввод не растягивает ни окно, ни ответ `get_map`.
 */
export const MODEL_LABEL_MAX = 100;
export const EFFORT_DESCRIPTION_MAX = 300;

/** Запись `providers.json`: плоская, все поля необязательные (спецификация, раздел 5). */
export interface ProviderOverride {
  badge?: string;
  mark?: string;
  hasHistory?: boolean;
  linkBy?: SessionLink;
  command?: string;
  args?: string[];
  resumeArgs?: string[];
  printArgs?: string[];
  assistantArgs?: string[];
  assistantResumeArgs?: string[];
  mcpConfig?: McpConfigKind;
  /**
   * Свой список моделей вместо встроенного, целиком (как `args`); `[]` убирает список. Элемент —
   * `{ id, label }` и необязательные `efforts`; `id` — одно слово, не с дефиса, до 200 знаков, и в
   * списке не повторяется. `efforts` — уровни модели (непустой список токенов `EFFORT_TOKEN` без
   * повторов, подписи выводит `effortLabel`) или `null`, если effort у модели нет; без поля —
   * прежние `low|medium|high` (`effortsFor`).
   */
  models?: Array<{ id: string; label: string; efforts?: string[] | null }>;
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

const isStrings = (value: unknown): value is string[] =>
  Array.isArray(value) && value.every((item) => typeof item === 'string');

const isNonEmptyString = (value: unknown): value is string =>
  typeof value === 'string' && value !== '';

/**
 * Значение `--model`: одно слово, не с дефиса (CLI принял бы его за флаг) и не длиннее 200 знаков —
 * то же правило, что у `sessions.create.model` в protocol (тест хоста сверяет их между собой).
 * Слабее нельзя: список с таким значением загрузился бы, окно его показало бы, а `sessions.create`
 * с ним всегда падал бы на схеме.
 */
const MODEL_ID = /^[^\s-]\S*$/;
const MODEL_ID_MAX_LENGTH = 200;
const isModelId = (value: unknown): value is string =>
  typeof value === 'string' && value.length <= MODEL_ID_MAX_LENGTH && MODEL_ID.test(value);

/**
 * Только форма значения `--model`, без списка вендора: у агентов, расписаний и карточек список — подсказка,
 * человек может ввести свой id, а отказ вендора виден в запуске.
 */
export function modelIdError(model: string): string | null {
  return isModelId(model)
    ? null
    : `model ${JSON.stringify(model)}: must be one word, must not start with a hyphen and must not be longer than ${MODEL_ID_MAX_LENGTH} characters`;
}

/**
 * Модель запуска: своя (расписания, карточки, «Run now»), иначе модель агента, но только на его провайдере;
 * провайдер без выбора модели (нет `{model}` в шаблоне) её не берёт. `null` — по умолчанию провайдера.
 */
export function agentModel(entry: ProviderEntry, agent: { provider?: string; model?: string }, choice: string | null): string | null {
  return choice ?? (agent.provider === entry.id && supportsModel(entry) ? agent.model ?? null : null);
}

/**
 * Выбор модели против записи реестра: `null` — значение годится, иначе текст отказа. Одно правило на
 * два входа, `sessions.create` хоста и `spawn_session` MCP, чтобы они не разошлись: одно слово, не с
 * дефиса (CLI принял бы его за флаг), и — если у провайдера есть список (`selectableModels`) — из списка.
 * Пустое значение — «по умолчанию», без флага: его сюда не пускают, решает вызывающий. Провайдер без
 * списка принимает любое значение прежней формы: дойдёт ли оно до команды, решает шаблон запуска.
 */
export function modelChoiceError(entry: ProviderEntry, model: string): string | null {
  const form = modelIdError(model);
  if (form !== null) return form;
  const list = selectableModels(entry);
  if (list !== null && !list.some((option) => option.id === model)) {
    const allowed = list.map((option) => option.id).join(', ');
    return `model ${model} is not in the list of provider ${entry.id}; allowed: ${allowed}`;
  }
  return null;
}

/**
 * Уровни effort, из которых можно выбрать при этой модели: `model` — id из списка провайдера,
 * `undefined` — «Default» (без флага модели). `null` — effort выбрать нельзя: провайдер его не
 * принимает (нет `{effort}` в шаблоне) или у модели его нет (Haiku, пустой список). Правила (спека
 * нормалайзера, 5.1 и 5.3; окно повторяет их в `effortChoices`):
 * - провайдер без списка моделей, модель вне списка и модель без поля `efforts` (свой список из
 *   `providers.json` без уровней) — прежние `low|medium|high` (`LEGACY_EFFORTS`);
 * - «Default» — уровни, общие для всех моделей провайдера с уровнями, в порядке первой из них: какую
 *   модель возьмёт CLI, Parley не знает (настройки CLI рамка читать не даёт), а общий уровень годится
 *   любой. Общих нет — `null`.
 * Отдаётся копия, как у `selectableModels`.
 */
export function effortsFor(entry: ProviderEntry, model: string | undefined): EffortOption[] | null {
  if (!supportsEffort(entry)) return null;
  const legacy = (): EffortOption[] => LEGACY_EFFORTS.map((level) => ({ ...level }));
  const list = selectableModels(entry);
  if (list === null) return legacy();
  if (model !== undefined) {
    const option = list.find((candidate) => candidate.id === model);
    if (option === undefined || option.efforts === undefined) return legacy();
    return option.efforts === null || option.efforts.length === 0 ? null : option.efforts;
  }
  const lists = list.flatMap((option) => {
    const levels = option.efforts === undefined ? legacy() : option.efforts;
    return levels === null || levels.length === 0 ? [] : [levels];
  });
  const [first, ...rest] = lists;
  if (first === undefined) return null;
  const shared = first.filter((level) =>
    rest.every((levels) => levels.some((other) => other.id === level.id)),
  );
  return shared.length === 0 ? null : shared;
}

/** Выбор модели и effort; поля нет — «Default», без флага. */
export interface ModelEffortChoice {
  model?: string;
  effort?: string;
}

/** Итог `resolveModelEffort`: что ляжет в карту и в команду, или причина отказа. */
export type ModelEffortResolution = { choice: ModelEffortChoice } | { error: string };

/**
 * Проверка пары «модель + effort» — одна для окна (`sessions.create` хоста) и MCP (`spawn_session`),
 * до записи в карту (спека нормалайзера, 5.3). Пустая строка и отсутствие поля — «Default»: в ответе
 * поля нет. Модель проверяет `modelChoiceError`. Effort должен проходить `EFFORT_TOKEN` и быть
 * уровнем из `effortsFor` для выбранной модели (или для «Default»). Флаг, которого нет в шаблоне
 * запуска, выбор отбрасывает молча, как и прежде: в ответ и в карту ложится только то, что дойдёт
 * до CLI. Ошибка — текст причины со списком допустимого.
 */
export function resolveModelEffort(
  entry: ProviderEntry,
  choice: ModelEffortChoice,
  { anyModel = false }: { anyModel?: boolean } = {},
): ModelEffortResolution {
  const model = choice.model === '' ? undefined : choice.model;
  const effort = choice.effort === '' ? undefined : choice.effort;
  if (model !== undefined) {
    const refusal = anyModel ? modelIdError(model) : modelChoiceError(entry, model);
    if (refusal !== null) return { error: refusal };
  }
  const kept = model !== undefined && supportsModel(entry) ? model : undefined;
  const resolved: ModelEffortChoice = kept === undefined ? {} : { model: kept };
  if (effort === undefined) return { choice: resolved };

  const levels = effortsFor(entry, kept);
  const allowed = levels === null ? '' : `; allowed: ${levels.map((level) => level.id).join(', ')}`;
  if (!EFFORT_TOKEN.test(effort)) {
    return { error: `effort ${JSON.stringify(effort)} is not a level name${allowed}` };
  }
  if (!supportsEffort(entry) && entry.runner.mcpConfig !== 'kimi-native') return { choice: resolved };
  const subject = kept ?? 'the default model';
  if (levels === null) return { error: `${subject} has no effort levels; omit effort` };
  if (!levels.some((level) => level.id === effort)) {
    return { error: `${effort} is not a level of ${subject}${allowed}` };
  }
  return { choice: { ...resolved, effort } };
}

const isModelEntry = (value: unknown): value is ModelOption =>
  isRecord(value) && isModelId(value['id']) && isNonEmptyString(value['label']);

/** Список пар без повторов `id`: два одинаковых окну не различить, а хост принял бы любое из них. */
const isModelList = (value: unknown): value is ModelOption[] =>
  Array.isArray(value) &&
  value.every(isModelEntry) &&
  new Set(value.map((model) => model.id)).size === value.length;

/**
 * Уровни модели в `providers.json`: `null` — effort у модели нет, иначе непустой список токенов
 * `EFFORT_TOKEN` без повторов. Пустой список не «уровней нет» — для этого есть `null`.
 */
const isEffortList = (value: unknown): value is string[] | null =>
  value === null ||
  (Array.isArray(value) &&
    value.length > 0 &&
    value.every((item) => typeof item === 'string' && EFFORT_TOKEN.test(item)) &&
    new Set(value).size === value.length);

/** Уровень из каталога Codex: id — токен, подпись непустая, описание — строка или его нет. */
const isEffortOption = (value: unknown): value is EffortOption =>
  isRecord(value) &&
  typeof value['id'] === 'string' &&
  EFFORT_TOKEN.test(value['id']) &&
  isNonEmptyString(value['label']) &&
  (value['description'] === undefined || typeof value['description'] === 'string');

/**
 * Модели из файла каталога Codex (`codexModelsFile`). Файла нет, он не разбирается, список пуст или хоть одна
 * модель или уровень не той формы — `null`: это кэш Parley, а не настройка человека, и тогда молча действует
 * запасной список. В запись ложатся только известные поля; подпись модели и описание уровня — не длиннее
 * `MODEL_LABEL_MAX` и `EFFORT_DESCRIPTION_MAX`, подпись уровня — `effortLabel(id)`, а не из файла.
 */
async function readCodexModels(file: string, allowEmpty = false): Promise<ModelOption[] | null> {
  let data: unknown;
  try {
    data = JSON.parse(await readFile(file, 'utf8'));
  } catch {
    return null;
  }
  const models = isRecord(data) ? data['models'] : undefined;
  if (!isModelList(models) || (!allowEmpty && models.length === 0)) return null;
  const levelsValid = models.every(
    (model) =>
      model.efforts === undefined ||
      model.efforts === null ||
      (Array.isArray(model.efforts) &&
        model.efforts.length > 0 &&
        model.efforts.every(isEffortOption) &&
        new Set(model.efforts.map((level) => level.id)).size === model.efforts.length),
  );
  if (!levelsValid) return null;
  return models.map((model) => ({
    id: model.id,
    label: model.label.slice(0, MODEL_LABEL_MAX),
    ...(model.efforts === undefined
      ? {}
      : {
          efforts:
            model.efforts === null
              ? null
              : model.efforts.map((level) => ({
                  id: level.id,
                  // Подпись строит Parley, как для `providers.json`: ручная правка кэша не растянет окно.
                  label: effortLabel(level.id),
                  ...(level.description === undefined
                    ? {}
                    : { description: level.description.slice(0, EFFORT_DESCRIPTION_MAX) }),
                })),
        }),
  }));
}

function checkShape(id: string, file: string, patch: Record<string, unknown>): void {
  const wrong =
    ['family', 'env', 'settingsModel', 'secret', 'minVersion', 'runner'].some(
      (name) => name in patch,
    ) ||
    (patch['badge'] !== undefined && typeof patch['badge'] !== 'string') ||
    (patch['mark'] !== undefined && typeof patch['mark'] !== 'string') ||
    (patch['hasHistory'] !== undefined && typeof patch['hasHistory'] !== 'boolean') ||
    (patch['linkBy'] !== undefined &&
      patch['linkBy'] !== 'session-id' &&
      patch['linkBy'] !== 'cwd+time') ||
    (patch['command'] !== undefined && typeof patch['command'] !== 'string') ||
    (patch['args'] !== undefined && !isStrings(patch['args'])) ||
    (patch['resumeArgs'] !== undefined && !isStrings(patch['resumeArgs'])) ||
    (patch['printArgs'] !== undefined && !isStrings(patch['printArgs'])) ||
    (patch['assistantArgs'] !== undefined && !isStrings(patch['assistantArgs'])) ||
    (patch['assistantResumeArgs'] !== undefined && !isStrings(patch['assistantResumeArgs'])) ||
    (patch['models'] !== undefined && !isModelList(patch['models'])) ||
    (patch['mcpConfig'] !== undefined &&
      patch['mcpConfig'] !== 'json-file' &&
      patch['mcpConfig'] !== 'codex-override');
  if (wrong) throw new Error(`provider ${id} in ${file}: unexpected entry shape`);
  // Уровни моделей — с причиной: их правят руками, и «unexpected entry shape» не сказал бы, что не так.
  for (const model of (patch['models'] ?? []) as Array<{ id: string; efforts?: unknown }>) {
    if (model.efforts !== undefined && !isEffortList(model.efforts)) {
      throw new Error(
        `provider ${id} in ${file}: model ${model.id}: efforts must be null or a non-empty list of unique levels (lowercase letters, digits, - and _, up to 32 characters)`,
      );
    }
  }
}

/** Накладывает переопределение на запись встроенного реестра (или создаёт свою). */
function applyOverride(
  id: string,
  file: string,
  patch: ProviderOverride,
  base: ProviderEntry | undefined,
): ProviderEntry {
  // Префиксы принадлежат окну: `custom-` — своим провайдерам и аккаунтам Claude (спека своих провайдеров, 5.3),
  // `codex-` — аккаунтам Codex (спека подписок 5.1, К8). Руками их не занять.
  if (base === undefined && isManagedProviderId(id)) {
    throw new Error(`provider ${id} in ${file}: the custom- and codex- prefixes are reserved`);
  }
  const command = patch.command ?? base?.runner.command;
  const label = patch.badge ?? base?.label;
  if (command === undefined || command === '' || label === undefined || label === '') {
    throw new Error(`provider ${id} in ${file}: a new provider needs badge and command`);
  }

  const runner: RunnerConfig = {
    ...base?.runner,
    command,
    ...(base?.runner.env === undefined ? {} : { env: { ...base.runner.env } }),
  };
  const args = patch.args ?? base?.runner.args;
  const resumeArgs = patch.resumeArgs ?? base?.runner.resumeArgs;
  const printArgs = patch.printArgs ?? base?.runner.printArgs;
  const mcpConfig = patch.mcpConfig ?? base?.runner.mcpConfig;
  if (args !== undefined) runner.args = args;
  if (resumeArgs !== undefined) runner.resumeArgs = resumeArgs;
  if (printArgs !== undefined) runner.printArgs = printArgs;
  const assistantArgs = patch.assistantArgs ?? base?.runner.assistantArgs;
  const assistantResumeArgs = patch.assistantResumeArgs ?? base?.runner.assistantResumeArgs;
  if (assistantArgs !== undefined) runner.assistantArgs = assistantArgs;
  if (assistantResumeArgs !== undefined) runner.assistantResumeArgs = assistantResumeArgs;
  if (mcpConfig !== undefined) runner.mcpConfig = mcpConfig;

  // Из файла в запись ложатся свои копии пар, а не объекты разобранного JSON; уровни в файле — id,
  // в записи — с подписями, как у встроенного каталога.
  const models =
    patch.models === undefined
      ? base?.models
      : patch.models.map((model) => ({
          id: model.id,
          label: model.label,
          ...(model.efforts === undefined
            ? {}
            : {
                efforts:
                  model.efforts === null
                    ? null
                    : model.efforts.map((effort) => ({ id: effort, label: effortLabel(effort) })),
              }),
        }));
  return {
    id,
    ...(base?.family === undefined ? {} : { family: base.family }),
    label,
    mark: patch.mark ?? base?.mark ?? label.slice(0, 2),
    hasHistory: patch.hasHistory ?? base?.hasHistory ?? false,
    linkBy: patch.linkBy ?? base?.linkBy ?? 'cwd+time',
    runner,
    ...(models === undefined ? {} : { models }),
    ...(patch.args === undefined ? {} : { argsOverridden: true as const }),
  };
}

/**
 * Встроенный реестр плюс необязательные переопределения из
 * `providers.json` дома (`parleyHome()`): merge по id, свои провайдеры добавляются.
 * Битый файл — ошибка: реестр пишем не мы, но догадываться о его форме нельзя,
 * иначе харнесс молча запустит не то, что просил пользователь. Модели `codex` до
 * `providers.json` берутся из каталога хоста (`codexModelsFile`), если он есть и цел.
 */
export async function loadProviders(
  file = providersFile(),
  codexFile = codexModelsFile(),
  customFile = customProvidersFile(),
  qwenFile = qwenModelsFile(),
  opencodeFile = opencodeModelsFile(),
  kimiFile = kimiModelsFile(),
): Promise<Record<WorkProvider, ProviderEntry>> {
  const registry = await loadBaseProviders(file, codexFile, qwenFile, opencodeFile, kimiFile);
  // Свои провайдеры (спека 5.3) и аккаунты подписок (спека подписок 5.2) — после providers.json; занятый id
  // (встроенный или из файла) не перекрывают. Аккаунту нужна запись `claude` уже со всеми переопределениями.
  for (const record of await readCustomProviders(customFile)) {
    if (Object.hasOwn(registry, record.id)) continue;
    if (!isAccountRecord(record)) registry[record.id] = customProviderEntry(record);
    // Аккаунт Codex — этап 3: хост до тех пор такую запись не создаёт, а чужую пропускаем молча.
    else if (record.kind === 'claude-account') registry[record.id] = accountProviderEntry(record, registry);
  }
  return registry;
}

async function loadBaseProviders(
  file: string,
  codexFile: string,
  qwenFile: string,
  opencodeFile: string,
  kimiFile: string,
): Promise<Record<WorkProvider, ProviderEntry>> {
  const registry: Record<WorkProvider, ProviderEntry> = Object.fromEntries(
    Object.values(PROVIDERS).map((entry) => [
      entry.id,
      {
        ...entry,
        runner: {
          ...entry.runner,
          ...(entry.runner.env === undefined ? {} : { env: { ...entry.runner.env } }),
        },
      } as ProviderEntry,
    ]),
  );

  // Живой каталог Codex — раньше `providers.json`: свой список человека важнее обоих (спека нормалайзера, 5.2).
  const codex = registry['codex'];
  const live = await readCodexModels(codexFile);
  if (codex !== undefined && live !== null) registry['codex'] = { ...codex, models: live };
  // Каталог Qwen Code с ACP — тоже раньше `providers.json`; нет файла или он негоден — `models: null`, как раньше.
  const qwen = registry['qwen'];
  const qwenLive = await readCodexModels(qwenFile);
  if (qwen !== undefined && qwenLive !== null) registry['qwen'] = { ...qwen, models: qwenLive };
  // The OpenCode catalog (`opencode models`) is read the same way, before `providers.json`.
  const opencode = registry['opencode'];
  const opencodeLive = await readCodexModels(opencodeFile);
  if (opencode !== undefined && opencodeLive !== null) registry['opencode'] = { ...opencode, models: opencodeLive };

  const kimi = registry['kimi'];
  const kimiLive = await readCodexModels(kimiFile, true);
  if (kimi !== undefined && kimiLive !== null) registry['kimi'] = { ...kimi, models: kimiLive };

  let raw: string;
  try {
    raw = await readFile(file, 'utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return registry;
    throw error;
  }

  let data: unknown;
  try {
    data = JSON.parse(raw);
  } catch (error) {
    throw new Error(`provider registry ${file} cannot be parsed: ${(error as Error).message}`);
  }
  if (!isRecord(data)) {
    throw new Error(`provider registry ${file} cannot be parsed: unexpected shape`);
  }

  for (const [id, patch] of Object.entries(data)) {
    if (!isRecord(patch)) throw new Error(`provider ${id} in ${file}: unexpected entry shape`);
    checkShape(id, file, patch);
    registry[id] = applyOverride(id, file, patch as ProviderOverride, registry[id]);
  }
  return registry;
}
