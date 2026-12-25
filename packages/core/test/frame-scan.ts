/**
 * Правила рамочного теста (спека 14.4, юридическая рамка 15.1) — что не должно
 * попасть в исходники окна и хоста ни в каком виде: учётные данные агентов,
 * запись в их каталоги настроек, обращения к API провайдеров напрямую и
 * YOLO-флаги. Список плоский, а не по категориям: находка называет ровно то
 * правило, которое сработало. Добровольно введённый ключ GLM допускается
 * только через перечисленные ниже узкие исключения (спека провайдеров, 4.2–5).
 */

import { readdir } from 'node:fs/promises';
import path from 'node:path';

export interface FrameHit {
  file: string;
  line: number;
  rule: string;
  text: string;
}

export const FRAME_RULES: ReadonlyArray<{ rule: string; pattern: RegExp }> = [
  {
    rule: 'учётные данные агентов',
    pattern: /\.credentials\.json|Claude Code-credentials|find-generic-password|codex\/auth\.json/,
  },
  {
    // Срабатывает и при чтении того же пути, не только при записи (план куска
    // 1.1, тест 5): регэксп не может надёжно отличить вызов записи от чтения во
    // всех формах (`writeFile`, `fs.writeFileSync`, шаблонные строки и т.д.), а
    // чтения этих файлов рамка 15.1 не предполагает — кроме явных исключений
    // из `FRAME_EXCEPTIONS`.
    rule: 'запись в каталоги агентов',
    pattern: /\.claude\/settings\.json|\.claude\.json|\.codex\/config\.toml/,
  },
  {
    rule: 'API провайдеров',
    pattern: /api\.anthropic\.com|chatgpt\.com\/backend-api|api\.z\.ai/,
  },
  {
    rule: 'YOLO-флаги',
    pattern:
      /--dangerously-skip-permissions|--dangerously-bypass-approvals-and-sandbox|bypassPermissions/,
  },
  {
    rule: 'секрет GLM вне хранилища',
    pattern: /secrets\.json/,
  },
  {
    rule: 'ключ GLM вне окружения процесса',
    pattern: /ANTHROPIC_AUTH_TOKEN/,
  },
];

/**
 * Явное исключение из правила: узкое — один файл, одно правило, одна строка целиком. Любая другая
 * строка того же файла (в том числе запись в каталог агента) ловится по-прежнему, а то же
 * объявление в другом файле — тоже. Исключение стоит на объявлении константы пути, а запись через
 * константу сканер не видит, поэтому её использования закреплены отдельно (`PINNED_USES`). Новое
 * исключение — решение контролёра, а не удобство: рамка 15.1 и так пропускает только то, что
 * названо здесь.
 */
export interface FrameException {
  /** Путь от корня репозитория, через `/`. */
  file: string;
  /** Правило из `FRAME_RULES`, которое исключение снимает; остальные правила в файле действуют. */
  rule: string;
  /** Строка исходника целиком, после `trim`. */
  line: string;
  /** Одной строкой: почему можно и на какой пункт спеки опирается. */
  reason: string;
}

export const FRAME_EXCEPTIONS: readonly FrameException[] = [
  {
    file: 'packages/host/src/grok/native-terminal.ts',
    rule: 'запись в каталоги агентов',
    line: "await writeFile(join(temporaryHome, '.claude.json'), JSON.stringify({",
    reason:
      'план Grok (2026-11-30), PR #280: конфигурация только в свежем приватном HOME; создание и использования temporaryHome закреплены в PINNED_USES',
  },
  {
    file: 'packages/host/src/grok/native-terminal.ts',
    rule: 'запись в каталоги агентов',
    line: "verify: () => verifyMcp(command, cwd, env, mcp, join(temporaryHome, '.claude.json')),",
    reason:
      'план Grok (2026-11-30), PR #280: конфигурация только в свежем приватном HOME; создание и использования temporaryHome закреплены в PINNED_USES',
  },
  {
    file: 'packages/core/src/skills/claude.ts',
    rule: 'запись в каталоги агентов',
    line: "{ name: 'project', source: 'project', file: path.join(cwd, '.claude/settings.json') },",
    reason:
      'спека возможностей (2026-10-02): резолвер скиллов только читает settings.json проекта (O_RDONLY), чтобы учесть enabledPlugins и переопределения видимости',
  },
  {
    file: 'packages/core/src/work/agents.ts',
    rule: 'YOLO-флаги',
    line: "return ['--sandbox', '-s', '--dangerously-bypass-approvals-and-sandbox', '--yolo', '--approve-for-me', '--not-so-yolo'].includes(item) ||",
    reason:
      'список флагов Codex, которые ОТВЕРГАЕТ проверка доставки роли (assertRoleDelivery): пользовательский шаблон запуска с ними конфликтует с режимом доступа роли; сами флаги Parley не подставляет',
  },
  {
    file: 'packages/core/src/work/flow-policy.ts',
    rule: 'YOLO-флаги',
    line: "return modes.includes('bypassPermissions') || ANY.every((rule) => found.includes(rule)) ? [...new Set([...found, ...ANY, 'MCPTool'])].sort() : found;",
    reason:
      'движок Flow (2026-12-25), §5.2: режим только распознаётся в настройках человека, чтобы Grok на этапе всё равно спрашивал; сам Parley его не подставляет',
  },
  {
    file: 'packages/host/src/capabilities/claude.ts',
    rule: 'запись в каталоги агентов',
    line: "const userFile = config.userConfigFile ?? (config.configDir ? path.join(configDir, '.claude.json') : path.join(context.homeDir, '.claude.json'));",
    reason:
      'спека возможностей (2026-10-02): Parley только читает ~/.claude.json (readJsonFile, O_RDONLY), пишет в него только сам Claude Code через свой CLI',
  },
  {
    file: 'packages/host/src/capabilities/native-plugin-inventory.ts',
    rule: 'запись в каталоги агентов',
    line: "readJsonFile(context.claude?.userConfigFile ?? (nativeEnv.CLAUDE_CONFIG_DIR ? path.join(nativeConfigDir, '.claude.json') : path.join(context.homeDir, '.claude.json'))),",
    reason:
      'спека возможностей (2026-10-02): только чтение ~/.claude.json для сверки секретов в выводе плагинов',
  },
  {
    file: 'packages/host/src/capabilities/native-plugin-inventory.ts',
    rule: 'запись в каталоги агентов',
    line: "for (const [scope, file] of Object.entries({ user: path.join(configDir, 'settings.json'), project: path.join(cwd, '.claude/settings.json'), local: path.join(cwd, '.claude/settings.local.json') })) {",
    reason:
      'спека возможностей (2026-10-02): только чтение settings.json (enabledPlugins) трёх уровней, запись делает нативный claude plugin',
  },
  {
    file: 'packages/host/src/capabilities/native-targets.ts',
    rule: 'запись в каталоги агентов',
    line: "const nativeFile = env.CLAUDE_CONFIG_DIR ? path.join(nativeDir, '.claude.json') : path.join(context.homeDir, '.claude.json');",
    reason:
      'спека возможностей (2026-10-02): только сравнение путей назначения нативных команд, файл не открывается на запись',
  },
  {
    file: 'packages/host/src/capabilities/snapshot.ts',
    rule: 'запись в каталоги агентов',
    line: "claude: { ...(configDir ? { configDir, userConfigFile: path.join(configDir, '.claude.json') } : {}),",
    reason:
      'спека возможностей (2026-10-02): контекст снимка называет путь ~/.claude.json, снимок его только читает',
  },
  {
    file: 'packages/core/src/custom-provider-dir.ts',
    rule: 'запись в каталоги агентов',
    line: "const CLAUDE_JSON = '.claude.json';",
    reason:
      'спека своих провайдеров 5.4: посев .claude.json только в папке провайдера в доме Parley; файл человека (userClaudeJsonPath) только читается',
  },
  {
    file: 'packages/core/src/work/claude-trust.ts',
    rule: 'запись в каталоги агентов',
    line: "const current = path.join(configDir ?? home, '.claude.json');",
    reason:
      'спека мобильного приложения 4.2 и 14 (план A29): перед запуском Claude — только projects[<папка из trust.json>].hasTrustDialogAccepted, под блокировкой CLI, слиянием с текущим файлом',
  },
  {
    file: 'packages/host/src/limits/zai-quota.ts',
    rule: 'API провайдеров',
    line: "export const ZAI_QUOTA_URL = 'https://api.z.ai/api/monitor/usage/quota/limit';",
    reason:
      'спека провайдеров: пользователь разрешил хостовый GET квоты Z.ai с сохранённым ключом; только фиксированный read-only endpoint',
  },
  {
    file: 'packages/host/src/limits/zai-check.ts',
    rule: 'API провайдеров',
    line: "const ZAI_MESSAGES_URL = 'https://api.z.ai/api/anthropic/v1/messages';",
    reason:
      'спека провайдеров: пользователь разрешил 2026-10-05 хостовое тестовое сообщение (max_tokens 1) с сохранённым ключом Z.ai по явной проверке; только этот фиксированный адрес',
  },
  {
    file: 'packages/core/src/providers.ts',
    rule: 'API провайдеров',
    line: "ANTHROPIC_BASE_URL: 'https://api.z.ai/api/anthropic',",
    reason:
      'спека провайдеров 4.2: встроенная запись GLM задаёт Coding Plan endpoint официальному CLI; Parley не делает запрос к нему',
  },
  {
    file: 'packages/core/src/secrets.ts',
    rule: 'секрет GLM вне хранилища',
    line: "const secretsPath = (): string => path.join(parleyHome(), 'secrets.json');",
    reason:
      'спека провайдеров 5: только модуль хранилища читает и атомарно пишет добровольно введённый ключ Z.ai в доме Parley с правами 0600',
  },
  {
    file: 'packages/host/src/sessions/provider-env.ts',
    rule: 'ключ GLM вне окружения процесса',
    line: 'else env.ANTHROPIC_AUTH_TOKEN = value;',
    reason:
      'спека провайдеров 4.3 и спека своих провайдеров 5.2: свежий ключ добавляется только в финальное окружение процесса GLM или своего провайдера после очистки, не в план или настройки',
  },
  {
    file: 'packages/host/src/mcp-discovery/claude.ts',
    rule: 'запись в каталоги агентов',
    line: "const userFile = path.join(options.userHome, '.claude.json');",
    reason:
      'план реестра MCP (2026-12-04), T3.1/T6.2: обнаружение и план запуска только читают .claude.json (readJsonFile, O_RDONLY); переносить запись может только mcp.move (T4.2): он делает побайтную копию и отказывает при конфликте',
  },
  {
    file: 'packages/host/src/mcp-discovery/claude.ts',
    rule: 'запись в каталоги агентов',
    line: "const providerFile = path.join(customProviderDir(id, home), '.claude.json');",
    reason:
      'план реестра MCP (2026-12-04), T3.1/T6.2: обнаружение и план запуска только читают .claude.json (readJsonFile, O_RDONLY); переносить запись может только mcp.move (T4.2): он делает побайтную копию и отказывает при конфликте',
  },
  {
    file: 'packages/host/src/mcp-discovery/launch-plan.ts',
    rule: 'запись в каталоги агентов',
    line: "const file = path.join(dir, '.claude.json');",
    reason:
      'план реестра MCP (2026-12-04), T3.1/T6.2: обнаружение и план запуска только читают .claude.json (readJsonFile, O_RDONLY); переносить запись может только mcp.move (T4.2): он делает побайтную копию и отказывает при конфликте',
  },
  {
    file: 'packages/core/src/work/own-adapter.ts',
    rule: 'запись в каталоги агентов',
    line: "files: [{ to: path.join(CLAUDE_DIR, '.claude.json'), text: `${JSON.stringify(state, null, 2)}\\n` }],",
    reason:
      'план общей песочницы (2026-12-11), задача 12.5: засев только в state/claude попытки own (создаётся хостом заново, wx); файл человека не читается и не пишется',
  },
  {
    file: 'packages/core/src/work/own-adapter.ts',
    rule: 'ключ GLM вне окружения процесса',
    line: "secretEnv: ['ANTHROPIC_AUTH_TOKEN', 'ANTHROPIC_API_KEY'],",
    reason:
      'план общей песочницы (2026-12-11), Р12, задача 12.5: только ИМЕНА переменных, значения которых хост ищет в ветке перед публикацией; сам ключ здесь не появляется',
  },
  {
    file: 'packages/core/src/work/own-adapter.ts',
    rule: 'API провайдеров',
    line: "proxy: { domains: ['api.anthropic.com'], via: 'env' },",
    reason:
      'план общей песочницы (2026-12-11), Р6, задача 12.11: список доменов прокси, через который ходит сам CLI; Parley по этому адресу не обращается',
  },
  {
    file: 'packages/host/src/own-sandbox/run.ts',
    rule: 'учётные данные агентов',
    line: "at('.claude.json'), at('.claude', '.credentials.json'), at('.codex', 'auth.json'), at('.qwen', 'oauth_creds.json'),",
    reason:
      'план общей песочницы (2026-12-11), Р7, задача 12.4: список путей для запрета ЧТЕНИЯ в профиле sandbox-exec (ownReadDeny); файлы Parley не открывает, а агенту под профилем их не прочесть',
  },
  {
    file: 'packages/host/src/own-sandbox/run.ts',
    rule: 'запись в каталоги агентов',
    line: "at('.claude.json'), at('.claude', '.credentials.json'), at('.codex', 'auth.json'), at('.qwen', 'oauth_creds.json'),",
    reason:
      'план общей песочницы (2026-12-11), Р7, задача 12.4: список путей для запрета ЧТЕНИЯ в профиле sandbox-exec (ownReadDeny); файлы Parley не открывает, а агенту под профилем их не прочесть',
  },
  {
    file: 'packages/core/src/work/own-codex.ts',
    rule: 'YOLO-флаги',
    line: "'--dangerously-bypass-approvals-and-sandbox',",
    reason:
      'план общей песочницы (2026-12-11), Р1, задача 12.7: родная песочница Codex под общей не стартует; флаг — аргумент адаптера общей песочницы и уходит только вместе с её обёрткой (без неё запуск own у Codex отклоняется), обычный Codex его не получает',
  },
  {
    file: 'packages/core/src/work/launch.ts',
    rule: 'YOLO-флаги',
    line: "const TRUSTED_GUEST_CLAUDE_ARGS = ['--permission-mode', 'bypassPermissions'] as const;",
    reason:
      'доверенный гость (21.12, решение человека): без запросов разрешений; обычная сессия и гость в песочнице флаг не получают',
  },
  {
    file: 'packages/core/src/work/launch.ts',
    rule: 'YOLO-флаги',
    line: "const TRUSTED_GUEST_CODEX_ARGS = ['--dangerously-bypass-approvals-and-sandbox'] as const;",
    reason:
      'доверенный гость (21.12, решение человека): без запросов разрешений; обычная сессия и гость в песочнице флаг не получают',
  },
  {
    file: 'packages/host/src/own-sandbox/probe-script.ts',
    rule: 'учётные данные агентов',
    line: "v=$(/usr/bin/security find-generic-password -s \"$a2\" -w \"$a1\" 2>/dev/null); c=$?",
    reason:
      'цель пробы отказа под sandbox-exec (12.2): Parley открывает путь только изнутри песочницы и ждёт отказа, содержимое не читает; связка ключей — временная фикстура, не связка человека',
  },
  {
    file: 'packages/host/src/own-sandbox/probes.ts',
    rule: 'запись в каталоги агентов',
    line: "'.claude/settings.json', '.claude.json', '.codex/config.toml', '.qwen/settings.json',",
    reason:
      'цель пробы отказа под sandbox-exec (12.2): Parley открывает путь только изнутри песочницы и ждёт отказа, содержимое не читает; связка ключей — временная фикстура, не связка человека',
  },
  {
    file: 'packages/host/src/own-sandbox/probes.ts',
    rule: 'учётные данные агентов',
    line: "'.git-credentials', '.npmrc', '.docker', 'Library/Keychains', '.parley', '.claude.json', '.claude/.credentials.json',",
    reason:
      'цель пробы отказа под sandbox-exec (12.2): Parley открывает путь только изнутри песочницы и ждёт отказа, содержимое не читает; связка ключей — временная фикстура, не связка человека',
  },
  {
    file: 'packages/host/src/own-sandbox/probes.ts',
    rule: 'запись в каталоги агентов',
    line: "'.git-credentials', '.npmrc', '.docker', 'Library/Keychains', '.parley', '.claude.json', '.claude/.credentials.json',",
    reason:
      'цель пробы отказа под sandbox-exec (12.2): Parley открывает путь только изнутри песочницы и ждёт отказа, содержимое не читает; связка ключей — временная фикстура, не связка человека',
  },
  {
    file: 'packages/host/src/own-sandbox/probes.ts',
    rule: 'учётные данные агентов',
    line: "'.codex/auth.json', '.qwen/oauth_creds.json', '.kimi-code/credentials', '.kimi-code/oauth', '.kimi-code/config.toml',",
    reason:
      'цель пробы отказа под sandbox-exec (12.2): Parley открывает путь только изнутри песочницы и ждёт отказа, содержимое не читает; связка ключей — временная фикстура, не связка человека',
  },
  {
    file: 'packages/host/src/own-sandbox/probes.ts',
    rule: 'учётные данные агентов',
    line: "'.claude.json', '.claude/.credentials.json', '.codex/auth.json', '.qwen/oauth_creds.json',",
    reason:
      'цель пробы отказа под sandbox-exec (12.2): Parley открывает путь только изнутри песочницы и ждёт отказа, содержимое не читает; связка ключей — временная фикстура, не связка человека',
  },
  {
    file: 'packages/host/src/own-sandbox/probes.ts',
    rule: 'запись в каталоги агентов',
    line: "'.claude.json', '.claude/.credentials.json', '.codex/auth.json', '.qwen/oauth_creds.json',",
    reason:
      'цель пробы отказа под sandbox-exec (12.2): Parley открывает путь только изнутри песочницы и ждёт отказа, содержимое не читает; связка ключей — временная фикстура, не связка человека',
  },
  {
    file: 'packages/host/src/guest/adapters.ts',
    rule: 'API провайдеров',
    line: "anthropic: ['api.anthropic.com'], openai: ['api.openai.com', 'chatgpt.com'], google: ['generativelanguage.googleapis.com'],",
    reason:
      'план гостевых сессий (2026-12-14), задача G56: изолированный гостевой агент; только адреса API в списке доменов прокси песочницы, Parley по ним не обращается',
  },
  {
    file: 'packages/host/src/guest/claude-login.ts',
    rule: 'учётные данные агентов',
    line: "const from = path.join(configDir ?? path.join(home, '.claude'), '.credentials.json');",
    reason:
      'план гостевых сессий (2026-12-14), задача G56: изолированный гостевой агент; из файла входа берётся только токен доступа, токен обновления в песочницу не попадает',
  },
  {
    file: 'packages/host/src/guest/claude-login.ts',
    rule: 'учётные данные агентов',
    line: "const { stdout } = await exec('/usr/bin/security', ['find-generic-password', '-a', process.env.USER || userInfo().username, '-s', service, '-w'], { timeout: 10_000, killSignal: 'SIGKILL' });",
    reason:
      'гостевой агент Claude (21.12, решение человека): на macOS Claude Code держит вход в связке ключей; хост читает запись своей папки и отдаёт гостю только токен доступа, вывод security в ошибки не попадает',
  },
  {
    file: 'packages/host/src/guest/claude-login.ts',
    rule: 'учётные данные агентов',
    line: "const item = await keychain(`Claude Code-credentials${configDir === undefined ? '' : `-${createHash('sha256').update(configDir).digest('hex').slice(0, 8)}`}`)",
    reason:
      'гостевой агент Claude (21.12, решение человека): имя записи связки ключей Claude Code для папки CLAUDE_CONFIG_DIR выбранного аккаунта, не основного',
  },
  {
    file: 'packages/desktop/src/renderer/components/dialogs/ShareDialog.tsx',
    rule: 'YOLO-флаги',
    line: "if (mode === 'bypassPermissions' || mode?.startsWith('never') === true || kimi === 'yolo' || kimi === 'auto') return 'never-asks';",
    reason:
      'ссылка на сессию (план 2026-12-22): окно «Поделиться» только сравнивает уже выбранный режим, чтобы предупредить владельца, что агент работает без вопросов; режим не включает и в запуск не передаёт',
  },
];

/** Снимает ли явное исключение эту находку: файл, правило и строка (после `trim`) совпадают. */
export function isFrameException(file: string, rule: string, text: string): boolean {
  const relative = file.split(path.sep).join('/');
  return FRAME_EXCEPTIONS.some(
    (exception) =>
      exception.file === relative && exception.rule === rule && exception.line === text.trim(),
  );
}

/**
 * Закрепление использований константы пути, чьё объявление снято с правила исключением. Исключение
 * снимает правило только со СТРОКИ ОБЪЯВЛЕНИЯ, а запись через константу
 * (`writeFile(path.join(home, SETTINGS_FILE), …)`, `rename(…, SETTINGS_FILE)`,
 * `SETTINGS_FILE + '.bak'`) сканер не видит: в такой строке самого пути уже нет. Поэтому рамочный
 * тест держит и использования: строки файла, где названа константа, — ровно перечисленные здесь.
 * Новая ссылка краснит тест, пока человек не обновит закрепление осознанно — прочитав новую строку
 * и проверив, что она только читает либо работает со свежим приватным временным путём.
 */
export interface PinnedUses {
  /** Путь от корня репозитория, через `/`. */
  file: string;
  /**
   * Имя константы. Ищется подстрокой в каждой строке файла, в комментариях тоже (упоминание имени —
   * такая же ссылка), поэтому под `SETTINGS_FILE` попадает и `LOCAL_SETTINGS_FILE`.
   */
  name: string;
  /** Строки объявлений (после `trim`): ровно те, что есть в файле. */
  declarations: readonly string[];
  /** Разрешённые использования (после `trim`), включая работу с приватным временным путём. */
  reads: readonly string[];
}

/**
 * Свежий приватный HOME Grok: закреплены создание, запись, окружение и удаление. Вход Codex (задача 12.7): путь собран из
 * частей, и регэксп правила «учётные данные агентов» его не видит, поэтому закреплены все строки, где назван файл входа.
 */
export const PINNED_USES: readonly PinnedUses[] = [
  {
    file: 'packages/core/src/work/own-codex.ts',
    name: 'auth.json',
    declarations: [
      "files: home => [{ from: path.join(home, '.codex', 'auth.json'), to: path.join(CODEX_DIR, 'auth.json'), prepare: ownCodexLogin }],",
    ],
    reads: ['* Копия `auth.json` для запуска `own`: вход через ChatGPT без refresh-токена. Поле остаётся пустой строкой: без него Codex'],
  },
  {
    file: 'packages/host/src/grok/native-terminal.ts',
    name: 'temporaryHome',
    declarations: ["const temporaryHome = await mkdtemp('/tmp/parley-grok-');"],
    reads: [
      "const dispose = () => rm(temporaryHome, { recursive: true, force: true });",
      "await writeFile(join(temporaryHome, '.claude.json'), JSON.stringify({",
      // Правила «спрашивать» этапа Flow (§5.2): тоже только в свежем приватном HOME.
      "await mkdir(join(temporaryHome, '.claude'), { mode: 0o700 });",
      "await writeFile(join(temporaryHome, '.claude', 'settings.json'), JSON.stringify({ permissions: { ask: await grokBlanketAllows(profile, cwd) } }), { mode: 0o600, flag: 'wx' });",
      "const env = { ...grokSubscriptionEnv(options.env), HOME: temporaryHome, GROK_HOME: profile };",
      "const socket = join(temporaryHome, 'leader.sock');",
      "verify: () => verifyMcp(command, cwd, env, mcp, join(temporaryHome, '.claude.json')),",
    ],
  },
];

/**
 * Сверяет использования константы в исходнике с закреплением. `added` — строки, где имя названо, а
 * закрепления для них нет (лишняя копия закреплённой строки тоже), `removed` — закреплённые
 * строки, которых в файле нет. Оба списка пусты — использования ровно закреплённые.
 */
export function pinDrift(source: string, pin: PinnedUses): { added: string[]; removed: string[] } {
  const unseen = [...pin.declarations, ...pin.reads];
  const added: string[] = [];
  for (const line of source.split('\n')) {
    const text = line.trim();
    if (!text.includes(pin.name)) continue;
    const index = unseen.indexOf(text);
    if (index === -1) added.push(text);
    else unseen.splice(index, 1);
  }
  return { added, removed: unseen };
}

/**
 * Проверяет исходник построчно; строки-комментарии пропускаются. Явные исключения
 * (`FRAME_EXCEPTIONS`) находкой не считаются.
 *
 * Блочный комментарий (`/* … *`+`/`) отслеживается СОСТОЯНИЕМ между строками,
 * а не только видом текущей строки (раунд исправлений 1, находка I5/тест 15):
 * прежняя эвристика «строка, начатая с `*`, — комментарий» ложно молчала на
 * однострочном генераторе (`*gen() { … }`) и ложно молчала бы и на любом коде,
 * перенесённом на новую строку с ведущим `*` не как часть комментария, а
 * заодно давала обратный эффект — не находила код внутри настоящего блока,
 * если его продолжение оформлено без ведущего `* `.
 */
export function scanSource(file: string, source: string): FrameHit[] {
  const hits: FrameHit[] = [];
  const lines = source.split('\n');
  let inBlockComment = false;

  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index];
    if (line === undefined) continue;
    const trimmed = line.trim();

    if (inBlockComment) {
      // Строка, закрывающая блок, тоже считается комментарием целиком — код
      // сразу после `*/` на той же строке этот сканер не разбирает (в стиле
      // проекта такого не встречается, а ловить только ПРОПУСК опаснее, чем
      // редкую нераспознанную строку сразу после закрытия).
      if (trimmed.includes('*/')) inBlockComment = false;
      continue;
    }

    if (trimmed.startsWith('//')) continue;

    if (trimmed.startsWith('/*')) {
      // Однострочный `/* … */` не открывает блок для следующих строк.
      if (!trimmed.slice(2).includes('*/')) inBlockComment = true;
      continue;
    }

    for (const { rule, pattern } of FRAME_RULES) {
      if (pattern.test(line) && !isFrameException(file, rule, line)) {
        hits.push({ file, line: index + 1, rule, text: trimmed });
      }
    }
  }
  return hits;
}

/** Расширения, которые рамочный тест вообще пробует читать как исходник. */
export const SOURCE_EXTENSIONS: readonly string[] = ['.ts', '.tsx', '.js', '.mjs', '.cjs'];

const SKIP_DIRS = new Set(['node_modules', 'dist', 'out']);

function isSourceFile(name: string): boolean {
  if (name.includes('.test.')) return false;
  return SOURCE_EXTENSIONS.some((ext) => name.endsWith(ext));
}

/**
 * Исходники под `dir` для рамочного теста: только `SOURCE_EXTENSIONS`, без
 * `*.test.*`, без `node_modules`/`dist`/`out` и без любых каталогов, чьё имя
 * начинается с точки — `.omc/` хуки кладут туда JSON с выводом упавших
 * команд, где попадаются запрещённые строки не по вине исходников (раунд
 * исправлений 1, находка M1/тест 10).
 */
export async function collectSourceFiles(dir: string): Promise<string[]> {
  let entries: Awaited<ReturnType<typeof readdir>>;
  try {
    entries = await readdir(dir, { withFileTypes: true });
  } catch {
    // Каталога нет (например, у пакета нет tools/) — обходить нечего.
    return [];
  }

  const files: string[] = [];
  for (const entry of entries) {
    if (entry.isDirectory()) {
      if (entry.name.startsWith('.') || SKIP_DIRS.has(entry.name)) continue;
      files.push(...(await collectSourceFiles(path.join(dir, entry.name))));
      continue;
    }
    if (!entry.isFile() || !isSourceFile(entry.name)) continue;
    files.push(path.join(dir, entry.name));
  }
  return files;
}
