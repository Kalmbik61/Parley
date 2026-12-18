/**
 * Адаптер CLI для общей песочницы `own` (Р11 спеки `docs/specs/2026-12-11-own-sandbox-design.md`, задача 12.4 плана
 * этапа 12) и окружение запуска под песочницей (Р4, Р6). Профиль, папки, прокси, самопроверка и остановка — общие
 * (`own-sandbox.ts`, хост); здесь — то, чем CLI отличаются друг от друга, и окружение, которое Parley даёт каждому.
 *
 * Claude с адресом (GLM, свой провайдер) — `claudeAddressAdapter`, его выбирает запись провайдера (12.5); Claude по подписке —
 * `claudeTokenAdapter`, если человек подключил токен (12.11); Codex — `own-codex.ts` (12.7), Kimi — `own-kimi.ts` (12.8), Qwen —
 * `own-qwen.ts` (12.9). Нет адаптера — сессия `own` идёт путём этапа 11 (Claude по подписке без токена, Р5).
 */

import path from 'node:path';

import { apiKeyApproval } from '../custom-provider-dir.js';
import type { McpStdioServer } from './mcp-config.js';
import type { McpConfigKind, ProviderEntry } from '../providers.js';
import { ownCopyEnv, ownCopyKind, ownProviderHost } from '../providers.js';
import { codexOwnAdapter } from './own-codex.js';
import { kimiOwnAdapter } from './own-kimi.js';
import { qwenOwnAdapter } from './own-qwen.js';
import { OWN_SANDBOX_INPUT_FD } from './own-sandbox.js';

/** Признак запуска под общей песочницей в окружении CLI и его сервера MCP (Р8): сервер ходит только каналом к хосту. */
export const OWN_SANDBOX_ENV = 'PARLEY_OWN_SANDBOX';

/** Папки запуска внутри `state` (Р3, Р4): дом CLI и кэши инструментов. Пути — настоящие (`realpath`), без ссылок. */
export interface OwnStateLayout {
  /** `agent-copies/<запись>/<попытка>/state`. */
  state: string;
  /** `state/home` — `HOME` CLI и всех его потомков. */
  home: string;
}

/** Как хост узнаёт о вопросе агента (`need`) и конце хода (Р11). */
export type OwnSignalRoute =
  /** HTTP-хуки на `localhost:<порт хоста>`; хост сам дописывает их в журнал сессии (семейство Claude). */
  | 'http-hooks'
  /** Поток терминала и журнал сессии (`activity-service.ts`, Codex): хуков у запуска нет, в приёмник хоста он не пишет. */
  | 'codex-bridge'
  /** HTTP-хуки Qwen из системного файла настроек запуска (`own-qwen.ts`, 12.9); в журнал сессии их дописывает хост. */
  | 'qwen-hook'
  /** Журнал Kimi (`wire.jsonl`) в `state`: запуск `-p` хуков не зовёт (12.8). */
  | 'kimi-wire'
  /** Guest ACP child: Host projects authenticated conversation events, never terminal output. */
  | 'guest-acp';

/** Файл входа CLI: копия (не ссылка) из настоящего дома человека в `state` (Р4). */
export interface OwnLoginFile {
  /** Абсолютный путь у человека: читается хостом вне песочницы. */
  from: string;
  /** Путь внутри `state`, относительный. */
  to: string;
  /**
   * Что из файла попадает в копию; отказ — `OwnLoginError`. С этой функцией источник читается строго (обычный файл, одно
   * имя, без ссылок в пути, предел размера), а годность входа проверяется ещё и до создания копии проекта.
   */
  prepare?(text: string, now: number): string;
}

/** Вход, который хост прочёл для запуска: что отдать, до какого времени он живёт и когда его пора обновить (мс). */
export interface OwnHeldToken { text: string; expiresAt: number; renewAt: number }

/** Учётная запись CLI с коротким входом. Пути — относительно дома CLI. */
export interface OwnLoginAccount {
  /** Файл входа; запуск видит его папку ссылкой на папку попытки, куда пишет только хост. */
  file: string;
  /** Папки человека, которые служебный запуск обновления видит ссылками: вход и блокировка CLI. */
  links: readonly string[];
  /** Файлы учётной записи, одинаковые у запуска и у служебного дома. */
  files: ReadonlyArray<{ to: string; text: string }>;
  secrets: readonly string[];
  /** Домены прокси этой записи и закрытый домен обновления входа (`proxy.signIn`). */
  domains: readonly string[];
  signIn: string;
}

/** Обновление в своём доме, где папки входа и блокировки — ссылки на настоящие (Kimi). */
export interface OwnLinkedRenewal {
  args: readonly string[];
  /** Всё окружение служебного запуска: из окружения хоста в него ничего не переходит. */
  env(home: string): Record<string, string>;
  files: ReadonlyArray<{ to: string; text: string }>;
  /** Строка вывода, после которой CLI только ждёт человека: обновления в этот миг уже нет, процесс можно остановить. */
  stopOn: string;
  writes?: undefined;
}

/**
 * Обновление в настоящем доме CLI (Qwen, 12.9): файл входа он открывает без перехода по ссылкам, а блокировку ставит рядом.
 * Процесс идёт под узким профилем: в доме CLI он пишет только названные файлы, остальное — в служебную папку.
 */
export interface OwnInPlaceRenewal {
  args: readonly string[];
  /** `cliHome` — настоящий дом CLI, `service` — служебная папка, открытая на запись. Из окружения хоста ничего не переходит. */
  env(paths: { cliHome: string; service: string }): Record<string, string>;
  /** Файлы в служебной папке. */
  files: ReadonlyArray<{ to: string; text: string }>;
  /** Что в доме CLI можно писать: регулярное выражение профиля на хвост пути, от последнего `/`. */
  writes: string;
  stopOn?: undefined;
  /** Программы помимо самого CLI и его Node: регулярное выражение профиля на путь. */
  programs: string;
  /** Весь ввод процесса и строка ответа, после которой его можно закрыть: раньше вход терялся бы. */
  input(cwd: string): string;
  answer: string;
}

/**
 * Вход короче запуска (12.8): в песочницу идёт только токен доступа, а обновляет его снаружи сам CLI человека служебным
 * запуском. Свежий токен хост кладёт каждому запуску.
 */
export interface OwnHeldLogin {
  /** Дом CLI в доме человека и внутри `state`. */
  folder: string;
  stateFolder: string;
  /** Файлы дома CLI, по которым узнаётся учётная запись; читаются так же строго, как вход. Нет файла — нет значения. */
  side: readonly string[];
  /** Все возможные файлы входа; в `present` — те, где вход есть: стёртый самим CLI (`prepare` — `missing`) не считается. */
  logins: readonly string[];
  account(side: Readonly<Record<string, string | undefined>>, env: Readonly<Record<string, string | undefined>>, present: ReadonlySet<string>): OwnLoginAccount;
  /** Файл входа → то, что получит запуск; не годится — `OwnLoginError`. */
  prepare(text: string): OwnHeldToken;
  /**
   * Как новый токен попадает в живой запуск. Без поля — заменой файла в папке попытки, которую запуск видит ссылкой. `writer` —
   * CLI ссылок не принимает, файл лежит в `state`, и пишет его отдельный процесс под профилем запуска (12.9).
   */
  delivery?: 'writer';
  /** Конец пути программы в единственной поддержанной установке (12.9). Другая лежит вне профилей — отказ до копии. */
  install?: string;
  renew: OwnLinkedRenewal | OwnInPlaceRenewal;
}

/** Засев дома CLI до запуска: папки и файлы внутри `state` (пути относительные) и строки секретов, которые попали в файлы. */
export interface OwnSeed {
  folders: readonly string[];
  files: ReadonlyArray<{ to: string; text: string }>;
  /** Файлы в папке попытки, рядом со `state`: для запуска они только на чтение. Имя — без папок. */
  fixed?: ReadonlyArray<{ name: string; text: string }>;
  secrets: readonly string[];
}

/** Что нужно «читающему» запуску Codex, Kimi и Qwen (этап 13): вариант адаптера строит по этому свои аргументы и засев. */
export interface OwnReadRun {
  /** Сервер `parley-agent`: команда и окружение с адресом и токеном. */
  server: McpStdioServer;
  /** Токен запуска: идёт только в файл настроек и в поиск секретов. */
  token: string;
  /** Текст запуска (`agentRunPrompt`) и сообщение задачи; ни один не начинается с `-`. */
  system: string;
  prompt: string;
  model: string | null;
  /** Настоящий путь `state` запуска. */
  state: string;
}

export interface OwnCliAdapter {
  /** Id провайдера в реестре (`claude`, `codex`, …). */
  provider: string;
  /** Переменные дома и входа CLI внутри `state` (`CLAUDE_CONFIG_DIR`, `CODEX_HOME`, `KIMI_CODE_HOME`, `QWEN_HOME`, …). */
  env(layout: OwnStateLayout): Record<string, string>;
  /** Аргументы «без своей песочницы и без вопросов» (Р1): родная песочница CLI под общей не стартует (факт 1). */
  args: readonly string[];
  /**
   * Короткий запуск того же CLI в той же песочнице перед основным (слова команды, без оболочки): не удался — основной не
   * начинается.
   */
  prelude?: readonly string[];
  /**
   * Файл настроек CLI, который лежит в самом проекте, и аргументы, снимающие его влияние на запуск: он сильнее засева.
   * Файла нет — аргументов нет. Настройка, с которой запускать нельзя, — ошибка с причиной. `restore` — CLI переписывает
   * этот файл на старте: хост возвращает исходный до первого запроса к модели, иначе правка ушла бы в ветку.
   */
  project?: { file: string; args(text: string): string[]; restore?: true };
  /**
   * Вход: какие файлы скопировать в `state`. Обратно к человеку из песочницы не возвращается ничего (Р4): либо копия живёт
   * дольше запуска, либо вход держит хост (`held`).
   */
  login: {
    files(home: string): readonly OwnLoginFile[];
    /** Переменная, которой человек переносит дом CLI: с ней вход лежал бы в другом месте, и запуск отказывает. */
    homeEnv?: string;
    held?: OwnHeldLogin;
  };
  /**
   * Засев дома CLI, чтобы он стартовал без диалогов. `copy` — настоящий путь копии, `env` — готовое окружение запуска,
   * `directTools` — версия CLI умеет отдать инструменты Parley модели сразу (Codex, `OWN_CODEX_DIRECT_TOOLS`), `mcp` — файл
   * сервера MCP, который CLI ждёт в своём доме (`LaunchPlan.ownMcp`).
   */
  seed?(input: { copy: string; env: Readonly<Record<string, string>>; directTools?: boolean; mcp?: string }): OwnSeed;
  /** Корень ленты (истории) CLI внутри `state`: хост читает её оттуда (Р4). */
  feedRoot(layout: OwnStateLayout): string;
  /**
   * Домены прокси провайдера и как их передать CLI: окружение `HTTPS_PROXY`/`HTTP_PROXY` или своя настройка CLI (Р6).
   * `signIn` — домен обновления входа, закрытый для запуска: отказ прокси на нём значит, что сервер вход не принял.
   */
  proxy: { domains: readonly string[]; via: 'env' | 'cli-setting'; signIn?: string };
  /**
   * Переменная с файлом корневых сертификатов: службы доверия macOS под профилем закрыты, и CLI, который берёт корни у
   * системы, не проверит ни одного сервера. Файл пишет хост в папку попытки, для CLI он только на чтение.
   */
  caEnv?: string;
  /** Как отдать CLI сервер MCP Parley — тот же вид, что у записи реестра провайдеров. */
  mcp: McpConfigKind;
  /** Как хост узнаёт о вопросе и конце хода. */
  signals: OwnSignalRoute;
  /**
   * Белый список чтения каталога установки CLI — по подпапкам, не по корню (Р7): рядом с программами Codex и Kimi лежит
   * их вход. `home` — дом настоящего пользователя.
   */
  readAllow(home: string): readonly string[];
  /**
   * Переменные окружения запуска, значения которых — секреты (ключ API провайдера): перед публикацией ветки хост ищет их
   * в собранном дереве (Р12).
   */
  secretEnv: readonly string[];
  /** Вход — токен из секретов Parley: хост отдаёт его дескриптором (`OwnSandboxInput.inputFile`), без токена запуска нет (12.11). */
  token?: true;
}

/** Дом Claude Code внутри `state`. */
const CLAUDE_DIR = 'claude';
/** Внутренняя временная папка Claude Code внутри `state`: без переменной он пишет в `/tmp`, а `/private/tmp` под профилем закрыт. */
const CLAUDE_TMP = 'claude-tmp';

/** Общее у Claude Code под общей песочницей, с каким бы входом он ни шёл. Дом CLI новый и пустой: ни настроек, ни навыков, ни `CLAUDE.md` человека в нём нет. */
const claudeOwnEnv = ({ state }: OwnStateLayout): Record<string, string> => ({
  CLAUDE_CONFIG_DIR: path.join(state, CLAUDE_DIR),
  CLAUDE_CODE_TMPDIR: path.join(state, CLAUDE_TMP),
  CLAUDE_CODE_AUTO_CONNECT_IDE: 'false',
  CLAUDE_CODE_DISABLE_OFFICIAL_MARKETPLACE_AUTOINSTALL: '1',
  // Описания инструментов Parley — сразу в запросе. Отложенные (`tool_reference`) раскрывает сервер API, а промежуточный
  // адрес может этого не делать: он держится набора инструментов первого запроса хода, и в живых запусках агент не увидел
  // `report` (own-sandbox-12.5.md). Отложенные в этот набор не входят, а сервер MCP Claude Code не ждёт, поэтому нужны
  // и эта переменная, и удержание первого хука на хосте (`first-turn-hold.ts`).
  ENABLE_TOOL_SEARCH: 'false',
});

/**
 * Режим `dontAsk`: что спросило бы человека, отклоняется; проходит только `permissions.allow` файла настроек, `deny`
 * действует. Согласия на режим он, в отличие от режима «разрешить всё», не просит.
 */
const claudeOwnBase = {
  args: ['--permission-mode', 'dontAsk'],
  login: { files: () => [] },
  seed: ({ copy, env }) => {
    const key = env.ANTHROPIC_API_KEY;
    const approval = key === undefined ? undefined : apiKeyApproval(key);
    const state = {
      hasCompletedOnboarding: true,
      projects: { [copy]: { hasTrustDialogAccepted: true } },
      ...(approval === undefined ? {} : { customApiKeyResponses: approval }),
    };
    return {
      folders: [CLAUDE_TMP, path.join(CLAUDE_DIR, 'projects')],
      files: [{ to: path.join(CLAUDE_DIR, '.claude.json'), text: `${JSON.stringify(state, null, 2)}\n` }],
      // Хвост ключа лежит в файле `state`: в ветке он тоже останавливает публикацию (Р12).
      secrets: approval?.approved ?? [],
    };
  },
  feedRoot: ({ state }) => path.join(state, CLAUDE_DIR, 'projects'),
  mcp: 'json-file',
  signals: 'http-hooks',
  readAllow: (home) => [path.join(home, '.local', 'share', 'claude', 'versions'), '/Library/Application Support/ClaudeCode'],
} satisfies Partial<OwnCliAdapter>;

/**
 * Claude Code с адресом и ключом (GLM, свой провайдер; задача 12.5). Ключ и адрес приходят окружением запуска, здесь —
 * только имена переменных.
 */
export function claudeAddressAdapter(entry: ProviderEntry): OwnCliAdapter {
  const host = ownProviderHost(entry);
  if (host === null) throw new Error(`own sandbox: the address of ${entry.id} cannot be reached through the sandbox proxy`);
  return {
    ...claudeOwnBase,
    provider: entry.id,
    env: claudeOwnEnv,
    proxy: { domains: [host], via: 'env' },
    secretEnv: ['ANTHROPIC_AUTH_TOKEN', 'ANTHROPIC_API_KEY'],
  };
}

/**
 * Claude Code по подписке с токеном `claude setup-token` (Р5, задача 12.11). Токен CLI читает из дескриптора: в его окружении
 * токен увидела бы служебная `security`, а через `kern.procargs2` — любая команда агента (own-sandbox-12.11.md). Без
 * необязательного трафика CLI ходит только на один домен API.
 */
export const claudeTokenAdapter: OwnCliAdapter = {
  ...claudeOwnBase,
  provider: 'claude',
  env: (layout) => ({
    ...claudeOwnEnv(layout),
    CLAUDE_CODE_OAUTH_TOKEN_FILE_DESCRIPTOR: String(OWN_SANDBOX_INPUT_FD),
    CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1',
  }),
  proxy: { domains: ['api.anthropic.com'], via: 'env' },
  secretEnv: [],
  token: true,
};

/** Адаптеры по id провайдера. Claude с адресом здесь нет: id у него произвольный, его выбирает запись. */
export const OWN_SANDBOX_ADAPTERS: Readonly<Record<string, OwnCliAdapter>> = { codex: codexOwnAdapter, kimi: kimiOwnAdapter, qwen: qwenOwnAdapter };

/**
 * Адаптер записи или `undefined` — у провайдера нет общего пути. Claude по подписке получает его, только когда человек подключил
 * токен (`claudeToken`); без токена он идёт путём этапа 11. Реестр подставляют тесты.
 */
export function ownSandboxAdapter(
  entry: ProviderEntry, registry: Readonly<Record<string, OwnCliAdapter>> = OWN_SANDBOX_ADAPTERS, claudeToken = false,
): OwnCliAdapter | undefined {
  if (Object.hasOwn(registry, entry.id)) return registry[entry.id];
  const kind = ownCopyKind(entry);
  if (kind === 'subscription') return claudeToken ? claudeTokenAdapter : undefined;
  return kind === 'address' ? claudeAddressAdapter(entry) : undefined;
}

/**
 * Куда инструменты разработки пишут сами (`own-sandbox-12.0-homes.md`): всё — в `state`. npm, pip и go ушли бы в новый
 * `HOME` и без переменных; pnpm и uv могут взять путь из настроек человека, поэтому переменные заданы явно.
 */
export function ownToolCacheEnv(state: string): Record<string, string> {
  const cache = path.join(state, 'cache');
  const go = path.join(state, 'go');
  return {
    npm_config_cache: path.join(cache, 'npm'),
    npm_config_store_dir: path.join(cache, 'pnpm-store'),
    PIP_CACHE_DIR: path.join(cache, 'pip'),
    UV_CACHE_DIR: path.join(cache, 'uv'),
    GOPATH: go,
    GOCACHE: path.join(cache, 'go-build'),
    GOMODCACHE: path.join(go, 'pkg', 'mod'),
  };
}

/**
 * Прокси хоста для CLI и его потомков (Р6). `NO_PROXY` обязателен: иначе HTTP-хуки и канал MCP к хосту на `127.0.0.1`
 * уйдут в прокси и получат отказ (12.3). `NODE_USE_ENV_PROXY=1` — без неё `fetch` Node 22 прокси из окружения не берёт.
 * Имена в обоих регистрах: curl читает `http_proxy` только строчными.
 */
export function ownProxyEnv(proxyPort: number): Record<string, string> {
  const url = `http://127.0.0.1:${proxyPort}`;
  const local = '127.0.0.1,localhost';
  return {
    HTTPS_PROXY: url, HTTP_PROXY: url, https_proxy: url, http_proxy: url,
    NO_PROXY: local, no_proxy: local,
    NODE_USE_ENV_PROXY: '1',
  };
}

/**
 * `PATH`, в котором настоящий git стоит раньше `/usr/bin`: `/usr/bin/git` — оболочка xcrun, её кэш пишется в системную
 * временную папку мимо `TMPDIR`, а под профилем это отказ и строка в stderr на каждый вызов (факт 9 спеки). `gitDir` —
 * папка настоящего git (её находит хост); нет — `PATH` как есть.
 */
export function ownSandboxPath(pathValue: string | undefined, gitDir: string | undefined): string {
  const entries = (pathValue ?? '').split(':').filter(Boolean);
  if (gitDir === undefined) return entries.join(':');
  return [gitDir, ...entries.filter(entry => entry !== gitDir)].join(':');
}

export interface OwnSandboxEnvInput {
  /** Окружение хоста: из него берутся только переменные `OWN_ENV_ALLOW` (`ownCopyEnv`). */
  inherited: NodeJS.ProcessEnv;
  /** Переменные запуска сессии (`LaunchPlan.env`: `PARLEY_*`, `TMPDIR` копии). */
  planEnv: Readonly<Record<string, string>>;
  layout: OwnStateLayout;
  adapter: OwnCliAdapter;
  proxyPort: number;
  /** Папка настоящего git для `PATH`. */
  gitDir?: string;
}

/**
 * Окружение CLI под общей песочницей (Р4, Р6, Р8): список Parley (`ownCopyEnv`), поверх — дома CLI из адаптера, затем
 * общее, которое адаптер не перекрывает: `HOME` = `state/home`, кэши инструментов в `state`, прокси хоста, признак общей
 * песочницы и git без чужой настройки. `TMPDIR` остаётся в копии (`.parley-tmp`); там же `TMPPREFIX`: zsh кладёт файлы
 * heredoc и `<<<` по нему, мимо `TMPDIR`, а `/tmp` профиль закрывает.
 */
export function ownSandboxEnv(input: OwnSandboxEnvInput): Record<string, string> {
  const base = ownCopyEnv(input.inherited, input.planEnv);
  const fixed = {
    HOME: input.layout.home,
    PATH: ownSandboxPath(base.PATH, input.gitDir),
    ...ownToolCacheEnv(input.layout.state),
    ...ownProxyEnv(input.proxyPort),
    ...(base.TMPDIR === undefined ? {} : { TMPPREFIX: path.join(base.TMPDIR, 'zsh') }),
    [OWN_SANDBOX_ENV]: '1',
  };
  // `ownCopyEnv` ставит настройку git последней — здесь так же: адаптер её не перекроет.
  const git = Object.fromEntries(Object.entries(base).filter(([name]) => name.startsWith('GIT_')));
  return { ...base, ...input.adapter.env(input.layout), ...fixed, ...git };
}
