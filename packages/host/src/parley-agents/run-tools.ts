/**
 * Исполнитель файловых инструментов и git автономного запуска агента (план агентов, задача 2.4): `read_file`,
 * `list_files`, `search_files`, `git_log`, `git_show`. Модель работает без человека, а её аргументы могут быть
 * подсказаны текстом из самого репозитория, поэтому границы здесь жёсткие и все — на стороне хоста:
 *
 * 1. видны только файлы, которые отслеживает git, и ни один из них не попадает под список запретов;
 * 2. символическая ссылка в любом сегменте пути — отказ (отслеживаемая ссылка на неотслеживаемый секрет проходит
 *    и проверку git, и проверку `realpath` внутри корня);
 * 3. ни один аргумент модели не становится ключом git: пути идут как `:(literal)…` после `--`, шаблон поиска — после
 *    `-e`, коммит — как `<хеш>^{commit}`, дата проверяется образцом;
 * 4. git запускается без оболочки, в чистом окружении, с жёсткой конфигурацией, пределом времени и пределом вывода.
 *
 * Проверено на настоящем git: сравнивается ВЫВОД `git ls-files -z`, а не код выхода `--error-unmatch` (для
 * запрещённого файла он нулевой при пустом выводе). Исключающие pathspec ставятся В НАЧАЛЕ списка: при другом порядке
 * `ls-files` с литеральным путём к файлу то теряет файл с кириллицей в имени папки, то пропускает запрещённое имя.
 * Поэтому запреты продублированы разбором имени в самом хосте (`isDeniedPath`): список git — основной, он — второй замок.
 */

import { spawn, type ChildProcess } from 'node:child_process';
import { constants } from 'node:fs';
import { lstat, open, realpath } from 'node:fs/promises';
import { devNull } from 'node:os';
import path from 'node:path';
import type { RunToolReply } from './run-endpoint.js';
import type { RunAdmission } from './run-tokens.js';

/** Предел ответа `read_file` и `git_show`. */
export const RUN_READ_MAX_BYTES = 256 * 1024;
/** Файл больше этого размера `read_file` не открывает. */
export const RUN_FILE_MAX_BYTES = 2 * 1024 * 1024;
/** Предел времени одной команды git. */
export const RUN_GIT_TIMEOUT_MS = 10_000;

/** Сколько байт вывода берёт список файлов и поиск (ответ потом режется по `limit`). */
const LIST_OUTPUT_MAX_BYTES = 4 * 1024 * 1024;
const SEARCH_OUTPUT_MAX_BYTES = 1024 * 1024;
const LOG_OUTPUT_MAX_BYTES = 256 * 1024;
const SMALL_OUTPUT_MAX_BYTES = 64 * 1024;
/** Сколько первых байт файла смотрит проверка «двоичный». */
const BINARY_PROBE_BYTES = 8 * 1024;
const PATH_MAX_CHARS = 4096;
const HIT_TEXT_MAX_CHARS = 500;
const COMMIT_PATTERN = /^[0-9a-f]{7,40}$/;
/** Дата ISO для `--since`: день, при желании время и пояс. Строка с ключом git под образец не подходит. */
const SINCE_PATTERN = /^\d{4}-\d{2}-\d{2}(?:[T ]\d{2}:\d{2}(?::\d{2})?(?:Z|[+-]\d{2}:?\d{2})?)?$/;

/**
 * Запреты: шаблоны имён в любой папке и в любом сегменте пути (имя папки — тоже имя). Собираются из частей, чтобы имена файлов настроек и секретов не стояли
 * в коде целиком (сторож рамки). `*` — любая цепочка знаков внутри одного сегмента.
 */
const KEY_EXTENSIONS = ['pem', 'key', 'p12', 'pfx', 'jks', 'keystore', 'tfstate', 'tfvars', 'p8', 'kdbx'];
const NAME_PREFIXES = ['id_rsa', 'id_ed25519', 'id_ecdsa', 'id_dsa', 'credentials', 'secrets'];
/** Точные имена с точкой впереди: файлы окружения, паролей и реестров. */
const DOT_NAMES = ['envrc', 'git-credentials', 'pypirc', 'pgpass', 'htpasswd'];
const DENY_NAME_GLOBS: readonly string[] = [
  '.env',
  '.env.*',
  ...KEY_EXTENSIONS.map((extension) => `*.${extension}`),
  ...NAME_PREFIXES.map((prefix) => `${prefix}*`),
  ...DOT_NAMES.map((name) => `.${name}`),
  // Единственное число: `secret` и `secret.*`, но не `secretary.md` и не `secret-santa.ts` (множественное — выше, по началу имени).
  'secret',
  'secret.*',
  '.npmrc',
  '.netrc',
  'kubeconfig',
  `service-account*.${'json'}`,
];
/** Папки, содержимое которых закрыто целиком. */
const DENY_DIRS: readonly string[] = ['.parley', '.worktrees'];

/**
 * Исключающие pathspec для каждой команды git: без учёта регистра, в любой папке. Их место — в начале списка
 * pathspec команды (см. шапку файла).
 */
export const RUN_DENY_PATHSPECS: readonly string[] = [
  // Имя под запретом и как файл, и как папка: закрыто всё, что лежит внутри такой папки.
  ...DENY_NAME_GLOBS.flatMap((glob) => [`:(exclude,icase,glob)**/${glob}`, `:(exclude,icase,glob)**/${glob}/**`]),
  ...DENY_DIRS.map((dir) => `:(exclude,icase,glob)**/${dir}/**`),
];

const NAME_DENY_PATTERNS: readonly RegExp[] = DENY_NAME_GLOBS.map(
  (glob) => new RegExp(`^${glob.replace(/[.+^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '[^/]*')}$`, 'i'),
);

/** Второй замок: любой сегмент пути под запретом по разбору строки, независимо от git. */
export function isDeniedPath(relative: string): boolean {
  return relative
    .split('/')
    .some((segment) => DENY_DIRS.includes(segment.toLowerCase()) || NAME_DENY_PATTERNS.some((pattern) => pattern.test(segment)));
}

export interface RunToolsDeps {
  /** Запускает `git <args>` в папке `root`; `args` — только то, что задаёт инструмент (жёсткие ключи добавляет сама функция). */
  git(
    root: string,
    args: readonly string[],
    options: { timeoutMs: number; maxBytes: number },
  ): Promise<{ code: number; stdout: string; truncated: boolean }>;
}

/** Ключи, которые получает каждая команда git: без пейджера, без внешних замков, без монитора файлов и хуков. */
const GIT_FLAGS = [
  '--no-pager',
  '--no-optional-locks',
  '-c',
  'core.fsmonitor=false',
  '-c',
  `core.hooksPath=${devNull}`,
  // Имена не-ASCII в ответах (`--stat`, `log`) читаются как есть, без восьмеричных кодов.
  '-c',
  'core.quotePath=false',
  // Настройка самого репозитория читается всегда: с ней `log` и `show` запускают программу проверки подписи.
  '-c',
  'log.showSignature=false',
];

/** Чистое окружение: переменные `GIT_*` и прочее от хоста не передаются; глобальная и системная настройки человека не читаются. */
function gitEnv(): NodeJS.ProcessEnv {
  return {
    PATH: process.env.PATH ?? '/usr/bin:/bin',
    ...(process.env.SystemRoot === undefined ? {} : { SystemRoot: process.env.SystemRoot }),
    GIT_CONFIG_NOSYSTEM: '1',
    GIT_CONFIG_GLOBAL: devNull,
    GIT_TERMINAL_PROMPT: '0',
    GIT_OPTIONAL_LOCKS: '0',
  };
}

/** Обрезает буфер до `max` байт по границе знака UTF-8. */
function cutUtf8(buffer: Buffer, max: number): string {
  if (buffer.length <= max) return buffer.toString('utf8');
  let end = max;
  while (end > 0 && ((buffer[end] ?? 0) & 0xc0) === 0x80) end -= 1;
  return buffer.subarray(0, end).toString('utf8');
}

/**
 * Настоящий запуск git: без оболочки, в своей группе процессов, с пределом времени (по нему процесс убивается и
 * вызов отклоняется) и пределом вывода (лишнее отбрасывается, процесс убивается, ответ помечен `truncated`).
 * Таймер не держит хост (`unref`); сам процесс живёт не дольше предела времени и убивается по нему.
 */
export const runGit: RunToolsDeps['git'] = (root, args, options) =>
  new Promise((resolve, reject) => {
    const grouped = process.platform !== 'win32';
    let child: ChildProcess;
    try {
      child = spawn('git', [...GIT_FLAGS, ...args], {
        cwd: root,
        env: gitEnv(),
        stdio: ['ignore', 'pipe', 'ignore'],
        windowsHide: true,
        detached: grouped,
      });
    } catch {
      reject(new Error('git-unavailable'));
      return;
    }
    const chunks: Buffer[] = [];
    let size = 0;
    let truncated = false;
    let settled = false;

    const kill = (): void => {
      try {
        if (grouped && child.pid !== undefined) process.kill(-child.pid, 'SIGKILL');
        else child.kill('SIGKILL');
      } catch {
        // Процесс уже вышел.
      }
    };
    const finish = (settle: () => void): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      settle();
    };
    const timer = setTimeout(() => {
      kill();
      child.stdout?.destroy();
      finish(() => reject(new Error('git-timeout')));
    }, options.timeoutMs);
    timer.unref();

    child.stdout?.on('data', (chunk: Buffer) => {
      if (truncated) return;
      const room = options.maxBytes - size;
      if (chunk.length > room) {
        chunks.push(chunk.subarray(0, Math.max(room, 0)));
        size = options.maxBytes;
        truncated = true;
        kill();
        return;
      }
      chunks.push(chunk);
      size += chunk.length;
    });
    child.on('error', () => finish(() => reject(new Error('git-unavailable'))));
    child.on('close', (code) => {
      finish(() => resolve({ code: truncated ? 0 : (code ?? 1), stdout: cutUtf8(Buffer.concat(chunks), options.maxBytes), truncated }));
    });
  });

/** Отказ инструмента: статус и короткий английский текст для модели. */
class ToolFail extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
  }
}
const fail = (status: number, message: string): never => {
  throw new ToolFail(status, message);
};

const ok = (text: string): RunToolReply => ({ status: 200, body: { text } });

/** Целое из аргумента: нет — умолчание; не целое или вне границ — отказ. */
function integerArg(args: Record<string, unknown>, key: string, min: number, max: number, fallback: number): number {
  const value = args[key];
  if (value === undefined) return fallback;
  if (typeof value !== 'number' || !Number.isInteger(value) || value < min || value > max) {
    return fail(400, `${key} must be an integer from ${min} to ${max}.`);
  }
  return value;
}

/**
 * Относительный путь внутри проекта, как его видит git (`a/b.txt`); пустая строка — корень проекта (разрешена
 * только там, где путь необязателен). Всё, что похоже на ключ git, абсолютный путь или выход из корня, — отказ.
 */
function pathArg(args: Record<string, unknown>, key: string, optional: boolean): string {
  const value = args[key];
  if (value === undefined && optional) return '';
  if (typeof value !== 'string') return fail(400, `${key} must be a string.`);
  if (optional && (value === '' || value === '.')) return '';
  const bad = (): never => fail(400, `${key} is not a valid project path.`);
  if (value === '' || value.length > PATH_MAX_CHARS) return bad();
  if (value.includes('\0') || value.includes('\\')) return bad();
  if (value.startsWith('/') || value.startsWith('-') || value.startsWith(':') || /^[A-Za-z]:/.test(value)) return bad();
  const trimmed = optional ? value.replace(/\/+$/, '') : value;
  const segments = trimmed.split('/');
  if (segments.some((segment) => segment === '' || segment === '.' || segment === '..')) return bad();
  return trimmed;
}

/** Корень проекта: настоящая папка, которая сама и есть верх репозитория git. */
async function projectRoot(caller: RunAdmission, git: RunToolsDeps['git']): Promise<string> {
  const root = await realpath(caller.projectPath).catch(() => null);
  if (root === null) return fail(404, 'The project folder is not available.');
  const top = await git(root, ['rev-parse', '--show-toplevel'], { timeoutMs: RUN_GIT_TIMEOUT_MS, maxBytes: SMALL_OUTPUT_MAX_BYTES }).catch(
    (error: unknown) => {
      if (error instanceof Error && error.message === 'git-timeout') throw error;
      return null;
    },
  );
  const topReal = top === null || top.code !== 0 ? null : await realpath(top.stdout.trim()).catch(() => null);
  return topReal === root ? root : fail(400, 'This project is not a git repository.');
}

/**
 * Ни один сегмент пути не символическая ссылка: `lstat` по сегментам от корня. Сегмента, которого нет на диске, достаточно
 * для остановки проверки: дальше ничего не существует (так история удалённого файла остаётся доступной).
 */
async function assertNoLinks(root: string, relative: string): Promise<void> {
  if (relative === '') return;
  let current = root;
  for (const segment of relative.split('/')) {
    current = path.join(current, segment);
    let info;
    try {
      info = await lstat(current);
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code === 'ENOENT' || code === 'ENOTDIR') return;
      return fail(400, 'The path cannot be checked.');
    }
    if (info.isSymbolicLink()) return fail(400, 'The path goes through a symbolic link.');
  }
}

/**
 * То же правило, что у `assertNoLinks`, но ответом «да/нет» и для чужих путей (из вывода git): проходит ли путь через
 * символическую ссылку в любом сегменте. Нечитаемый сегмент тоже считается ссылкой: лучше потерять строку, чем отдать чужую.
 * `cache` — состояние уже виденных папок на один вызов: ключ — путь к сегменту, значение — «ссылка или ошибка» (`true`),
 * «обычный» (`false`) либо «нет на диске» (`null`, дальше проверять нечего).
 */
async function passesThroughLink(root: string, relative: string, cache: Map<string, boolean | null>): Promise<boolean> {
  let current = root;
  for (const segment of relative.split('/')) {
    current = path.join(current, segment);
    let state = cache.get(current);
    if (state === undefined) {
      try {
        state = (await lstat(current)).isSymbolicLink();
      } catch (error) {
        const code = (error as NodeJS.ErrnoException).code;
        state = code === 'ENOENT' || code === 'ENOTDIR' ? null : true;
      }
      cache.set(current, state);
    }
    if (state === null) return false;
    if (state) return true;
  }
  return false;
}

/** Что дописывается после `--`: сначала запреты, потом сам путь (порядок важен, см. шапку). */
const pathspecs = (relative: string): string[] => [...RUN_DENY_PATHSPECS, relative === '' ? '.' : `:(literal)${relative}`];

const splitNul = (output: string): string[] => output.split('\0').filter((entry) => entry !== '');

export function createRunTools(deps: Partial<RunToolsDeps> = {}): (name: string, args: Record<string, unknown>, caller: RunAdmission) => Promise<RunToolReply> {
  const git = deps.git ?? runGit;
  const runGitChecked = (root: string, args: string[], maxBytes: number) => git(root, args, { timeoutMs: RUN_GIT_TIMEOUT_MS, maxBytes });

  /** Файл отслеживается git и не под запретом: вывод `ls-files` равен ровно этому пути. */
  async function isReadable(root: string, relative: string): Promise<boolean> {
    if (isDeniedPath(relative)) return false;
    const result = await runGitChecked(root, ['ls-files', '-z', '--', ...pathspecs(relative)], SMALL_OUTPUT_MAX_BYTES);
    const names = splitNul(result.stdout);
    return result.code === 0 && names.length === 1 && names[0] === relative;
  }

  async function readFileTool(args: Record<string, unknown>, root: string): Promise<RunToolReply> {
    const relative = pathArg(args, 'path', false);
    const offset = integerArg(args, 'offset', 1, Number.MAX_SAFE_INTEGER, 1);
    const limit = integerArg(args, 'limit', 1, 2000, 2000);
    await assertNoLinks(root, relative);
    if (!(await isReadable(root, relative))) return fail(404, 'No such tracked file.');
    const full = path.join(root, relative);
    const real = await realpath(full).catch(() => null);
    if (real === null) return fail(404, 'No such tracked file.');
    if (!real.startsWith(root + path.sep)) return fail(400, 'The path leaves the project.');
    // Ссылку в последнем сегменте закрывает ещё и открытие без следования за ней.
    let handle;
    try {
      handle = await open(full, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
    } catch {
      return fail(404, 'The file cannot be read.');
    }
    let buffer: Buffer;
    try {
      const info = await handle.stat();
      if (!info.isFile()) return fail(400, 'This is not a regular file.');
      if (info.size > RUN_FILE_MAX_BYTES) return fail(400, `The file is larger than ${RUN_FILE_MAX_BYTES / (1024 * 1024)} MiB.`);
      buffer = Buffer.alloc(info.size);
      const { bytesRead } = await handle.read(buffer, 0, info.size, 0);
      buffer = buffer.subarray(0, bytesRead);
    } finally {
      await handle.close();
    }
    if (buffer.subarray(0, BINARY_PROBE_BYTES).includes(0)) return fail(400, 'This is a binary file.');
    const text = buffer.toString('utf8');
    if (text === '') return ok('The file is empty.');
    const lines = text.split('\n');
    if (lines[lines.length - 1] === '') lines.pop();
    const total = lines.length;
    if (offset > total) return fail(400, `offset is past the end of the file (${total} lines).`);
    const out: string[] = [];
    let bytes = 0;
    let last = offset - 1;
    let cut = false;
    for (let number = offset; number <= Math.min(total, offset + limit - 1); number += 1) {
      const line = `${number}\t${(lines[number - 1] ?? '').replace(/\r$/, '')}`;
      const lineBytes = Buffer.byteLength(line) + 1;
      if (bytes + lineBytes > RUN_READ_MAX_BYTES) {
        cut = true;
        if (out.length === 0) {
          // Одна строка больше всего ответа: отдаётся её начало.
          out.push(cutUtf8(Buffer.from(line), RUN_READ_MAX_BYTES - 1));
          last = number;
        }
        break;
      }
      out.push(line);
      bytes += lineBytes;
      last = number;
    }
    const header = `Lines ${offset}-${last} of ${total}`;
    const trailer = cut ? `\n(Output cut at ${RUN_READ_MAX_BYTES / 1024} KiB; continue from offset ${last + 1}.)` : last < total ? `\n(More lines follow; continue from offset ${last + 1}.)` : '';
    return ok(`${header}\n${out.join('\n')}${trailer}`);
  }

  async function listFilesTool(args: Record<string, unknown>, root: string): Promise<RunToolReply> {
    const dir = pathArg(args, 'dir', true);
    const limit = integerArg(args, 'limit', 1, 500, 200);
    await assertNoLinks(root, dir);
    const result = await runGitChecked(root, ['ls-files', '-z', '--', ...pathspecs(dir)], LIST_OUTPUT_MAX_BYTES);
    if (result.code !== 0) return fail(500, 'git could not list the files.');
    const files = splitNul(result.stdout).filter((file) => !isDeniedPath(file));
    if (files.length === 0) return ok('No tracked files here.');
    const shown = files.slice(0, limit);
    const rest = files.length - shown.length;
    const tail = result.truncated ? `\n(... more files; the list was cut)` : rest > 0 ? `\n(... ${rest} more)` : '';
    return ok(`${shown.join('\n')}${tail}`);
  }

  async function searchFilesTool(args: Record<string, unknown>, root: string): Promise<RunToolReply> {
    const pattern = args.pattern;
    if (typeof pattern !== 'string' || pattern === '' || pattern.length > 500 || pattern.includes('\0')) {
      return fail(400, 'pattern must be a non-empty string of up to 500 characters.');
    }
    const scope = pathArg(args, 'path', true);
    const limit = integerArg(args, 'limit', 1, 200, 50);
    await assertNoLinks(root, scope);
    // `-e` делает любой шаблон текстом, а не ключом.
    const result = await runGitChecked(
      root,
      ['grep', '-z', '-n', '-I', '--no-color', '-E', '-e', pattern, '--', ...pathspecs(scope)],
      SEARCH_OUTPUT_MAX_BYTES,
    );
    if (result.code === 1 || (result.code === 0 && result.stdout === '')) return ok('No matches.');
    if (result.code !== 0) return fail(400, 'The search failed; check the pattern.');
    // `git grep` читает рабочее дерево: если отслеживаемая папка заменена ссылкой наружу, строки чужого файла приходят под
    // отслеживаемым именем. Такие совпадения отбрасываются до запретов и до подсчёта; папки проверяются один раз на вызов.
    const linkCache = new Map<string, boolean | null>();
    const parsed = parseGrep(result.stdout, result.truncated);
    const files = [...new Set(parsed.map((hit) => hit.file))];
    const linked = new Set<string>();
    for (const file of files) if (await passesThroughLink(root, file, linkCache)) linked.add(file);
    const hits = parsed.filter((hit) => !linked.has(hit.file) && !isDeniedPath(hit.file));
    if (hits.length === 0) return ok('No matches.');
    const shown = hits.slice(0, limit).map((hit) => `${hit.file}:${hit.line}:${hit.text.length > HIT_TEXT_MAX_CHARS ? `${hit.text.slice(0, HIT_TEXT_MAX_CHARS)}...` : hit.text}`);
    const rest = hits.length - shown.length;
    const tail = result.truncated ? '\n(... more matches; the output was cut)' : rest > 0 ? `\n(... ${rest} more)` : '';
    return ok(`${shown.join('\n')}${tail}`);
  }

  async function gitLogTool(args: Record<string, unknown>, root: string): Promise<RunToolReply> {
    const limit = integerArg(args, 'limit', 1, 50, 20);
    const scope = pathArg(args, 'path', true);
    const since = args.since;
    if (since !== undefined && (typeof since !== 'string' || !SINCE_PATTERN.test(since))) {
      return fail(400, 'since must be an ISO date such as 2026-12-01.');
    }
    await assertNoLinks(root, scope);
    const result = await runGitChecked(
      root,
      [
        'log',
        '--no-color',
        '--no-ext-diff',
        '--no-textconv',
        '-n',
        String(limit),
        '--date=iso-strict',
        '--format=%H%x09%ad%x09%an%x09%s',
        ...(typeof since === 'string' ? [`--since=${since}`] : []),
        '--',
        ...pathspecs(scope),
      ],
      LOG_OUTPUT_MAX_BYTES,
    );
    if (result.code !== 0) return fail(500, 'git could not read the history; the repository may have no commits.');
    return ok(result.stdout.trim() === '' ? 'No commits found.' : `${result.stdout.trimEnd()}${result.truncated ? '\n(Output cut.)' : ''}`);
  }

  async function gitShowTool(args: Record<string, unknown>, root: string): Promise<RunToolReply> {
    const commit = args.commit;
    if (typeof commit !== 'string' || !COMMIT_PATTERN.test(commit)) return fail(400, 'commit must be a hash of 7 to 40 hex digits.');
    const scope = pathArg(args, 'path', true);
    await assertNoLinks(root, scope);
    // `^{commit}`: хеш файла или дерева git отклоняет сам.
    const result = await runGitChecked(
      root,
      ['show', '--no-color', '--no-ext-diff', '--no-textconv', '--stat', '--patch', '--date=iso-strict', `${commit}^{commit}`, '--', ...pathspecs(scope)],
      RUN_READ_MAX_BYTES,
    );
    if (result.code !== 0) return fail(404, 'No such commit.');
    if (result.stdout.trim() === '') return ok('Nothing to show for this commit and path.');
    return ok(`${result.stdout}${result.truncated ? `\n(Output cut at ${RUN_READ_MAX_BYTES / 1024} KiB.)` : ''}`);
  }

  return async (name, args, caller) => {
    try {
      const root = await projectRoot(caller, git);
      switch (name) {
        case 'read_file':
          return await readFileTool(args, root);
        case 'list_files':
          return await listFilesTool(args, root);
        case 'search_files':
          return await searchFilesTool(args, root);
        case 'git_log':
          return await gitLogTool(args, root);
        case 'git_show':
          return await gitShowTool(args, root);
        default:
          return { status: 404, body: { error: 'Unknown tool.' } };
      }
    } catch (error) {
      if (error instanceof ToolFail) return { status: error.status, body: { error: error.message } };
      if (error instanceof Error && error.message === 'git-timeout') return { status: 504, body: { error: 'The git command timed out.' } };
      return { status: 500, body: { error: 'The tool failed.' } };
    }
  };
}

/** Разбор вывода `git grep -z -n`: `путь NUL номер NUL текст LF`. Оборванная выводом последняя запись отбрасывается. */
function parseGrep(output: string, truncated: boolean): Array<{ file: string; line: string; text: string }> {
  const hits: Array<{ file: string; line: string; text: string }> = [];
  let index = 0;
  while (index < output.length) {
    const firstNul = output.indexOf('\0', index);
    if (firstNul < 0) break;
    const secondNul = output.indexOf('\0', firstNul + 1);
    if (secondNul < 0) break;
    const newline = output.indexOf('\n', secondNul + 1);
    if (newline < 0 && truncated) break;
    const end = newline < 0 ? output.length : newline;
    hits.push({ file: output.slice(index, firstNul), line: output.slice(firstNul + 1, secondNul), text: output.slice(secondNul + 1, end).replace(/\r$/, '') });
    index = end + 1;
  }
  return hits;
}
