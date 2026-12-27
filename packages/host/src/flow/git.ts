/**
 * Git флоу (спецификация движка 2026-12-25, §5.3; задача 7.3в): снимок копии, внутренняя голова, выданная ветка, артефакты и
 * уборка. Здесь только операции. Каждую можно повторить после обрыва: она сверяет то, что уже сделано, и доводит до конца.
 * Намерения, квитанции и переходы ведёт движок (7.3г). Процесс агента к этому времени завершён.
 *
 * Ссылки одного запуска лежат в `refs/parley/flow/<запуск>/`: `head` — внутренняя голова; `<попытка>/<номер>` — снимок,
 * `<попытка>/<номер>-head` и `-index` — коммиты и индекс, какими их оставил исполнитель, `-tree` — все его файлы, вместе с
 * правками файлов Parley, которых в снимке нет, и SHA самого снимка. Папку проекта, её HEAD и индекс ни одна операция не
 * меняет.
 *
 * Засчитываем и удаляем только то, что опознали как своё. Любое сомнение — копия остаётся с причиной.
 */
import { execFile } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { createReadStream, existsSync, lstatSync, readFileSync, statSync } from 'node:fs';
import { copyFile, lstat, mkdir, mkdtemp, readFile, readdir, readlink, realpath, rename, rm, stat, utimes, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { pipeline } from 'node:stream/promises';
import { BRANCH_PREFIX, STATE_DIRS, checkoutGitDir, isBuiltinSkillPath, type WorktreeInfo } from '@parley/core';
import { MAX_FILE_BYTES } from '../backlog/task-attachments.js';

export type FlowGitErrorCode = 'bad-input' | 'copy-replaced' | 'ref-taken';
export class FlowGitError extends Error {
  constructor(readonly code: FlowGitErrorCode, message: string) {
    super(message);
    this.name = 'FlowGitError';
  }
}

const OBJECT_ID = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;
const REF_PART = /^[A-Za-z0-9][A-Za-z0-9-]*$/;
const GITLINK = '160000';
const MAX_BUFFER = 256 * 1024 * 1024;
/** Программы из конфигурации репозитория, которым в работе хоста делать нечего. Фильтры остаются: без них LFS записал бы файлы. */
const FLAGS = [
  '-c', 'core.hooksPath=/dev/null', '-c', 'core.fsmonitor=false', '-c', 'commit.gpgsign=false',
  '-c', 'submodule.recurse=false', '-c', 'gc.auto=0', '-c', 'maintenance.auto=false',
];
/**
 * Сюда пишут хуки плагинов и MCP-серверы человека, и не только в корне, а там, где работает агент. `.claude`, `.codex` и `.agents` сюда
 * не входят: в них задача может создать настоящий файл.
 */
const HOOK_DIRS = ['.omc', '.omx', '.nx/workspace-data'];
/**
 * Служебные каталоги на любой глубине в результат не входят. Неотслеживаемое в них — шум; то, что исполнитель добавил в git или
 * изменил в отслеживаемом, снимок называет.
 */
const SERVICE_DIRS = [...STATE_DIRS, ...HOOK_DIRS];
/** Вместо папки может стоять ссылка: маска берёт и само имя. */
const masksOf = (dirs: readonly string[], magic: string): string[] => dirs.flatMap((dir) => [`:(${magic})**/${dir}`, `:(${magic})**/${dir}/**`]);
const SERVICE_EXCLUDES = masksOf(SERVICE_DIRS, 'exclude,glob');
/** Зависимости и кэши: игнорируемое, которое появляется само, где бы ни лежало. */
const CACHE_DIRS = new Set([
  'node_modules', 'bower_components', '.venv', 'venv', '.nyc_output', '.next', '.nuxt', '.svelte-kit', '.turbo', '.nx', '.cache', '.parcel-cache', '.vite', '.gradle',
  '__pycache__', '.pytest_cache', '.mypy_cache', '.ruff_cache', '.tox',
]);
const CACHE_FILE = /\.(?:pyc|tsbuildinfo)$|(?:^|\/)(?:\.DS_Store|\.eslintcache)$/;
const isCache = (name: string): boolean => name.split('/').some((part) => CACHE_DIRS.has(part)) || CACHE_FILE.test(name);
/** Сборка и журналы — только когда так названо само правило `.gitignore`: под `data/` или `*.csv` такое же имя носят и данные. */
const OUTPUT_DIRS = new Set(['dist', 'obj', 'out-tsc', 'coverage', 'test-results', 'playwright-report', 'logs', 'tmp']);
/** Так называют и папку исходников: под `src` она не обычная. */
const BUILD_DIRS = new Set(['build', 'bin', 'out', 'target', 'vendor']);
const isOutput = (name: string): boolean => name.endsWith('.log')
  || name.split('/').some((part, i, parts) => OUTPUT_DIRS.has(part) || (BUILD_DIRS.has(part) && !parts.slice(0, i).includes('src')));
/** Правило называет сборку или журналы: `out/`, `/dist/*`, `[Bb]in/`, `npm-debug.log*`. */
const namesOutput = (rule: string): boolean => isOutput(rule.replace(/\*+$/, '').replace(/\[([a-z])[a-z]\]/gi, (_, letter: string) => letter.toLowerCase()));
/** То, что пишет себе Claude Code. */
const CLAUDE_FILE = /^\.claude\/(?:settings\.local\.json|scheduled_tasks\.(?:lock|json)|agent-registry\.json|assistant-daemon-state\.json|first-run|routines|worktrees|checkpoints|mailbox|agent-memory-local)(?:\/|$)/;

interface GitOptions { env?: NodeJS.ProcessEnv; input?: string }

function git(cwd: string, args: readonly string[], { env, input }: GitOptions = {}): Promise<Buffer> {
  // Чужие `GIT_DIR` и `GIT_INDEX_FILE` из окружения хоста увели бы команду в другой репозиторий.
  const clean = Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith('GIT_')));
  return new Promise((resolve, reject) => {
    const child = execFile('git', [...FLAGS, '-C', cwd, ...args], {
      env: { ...clean, GIT_TERMINAL_PROMPT: '0', GIT_OPTIONAL_LOCKS: '0', GIT_NO_LAZY_FETCH: '1', ...env }, encoding: 'buffer', maxBuffer: MAX_BUFFER, windowsHide: true,
    }, (error, stdout) => { if (error) reject(Object.assign(error, { stdout })); else resolve(stdout); });
    child.stdin?.on('error', () => {});
    child.stdin?.end(input);
  });
}
const isInside = (dirs: readonly string[]) => (name: string): boolean => dirs.some((dir) => `/${name}/`.includes(`/${dir}/`));
const isServiceFile = isInside(SERVICE_DIRS);
const isHookFile = isInside(HOOK_DIRS);
const text = async (output: Promise<Buffer>): Promise<string> => (await output).toString('utf8').trim();
const fields = (output: Buffer): string[] => output.toString('utf8').split('\0').filter((field) => field !== '');
const isMissing = (error: unknown): boolean => ['ENOENT', 'ENOTDIR'].includes(String((error as NodeJS.ErrnoException).code));
/** Код 1 у проверяющих команд — ответ «нет», остальное — сбой. */
async function holds(command: Promise<unknown>): Promise<boolean> {
  try {
    await command;
    return true;
  } catch (error) {
    if ((error as { code?: unknown }).code === 1) return false;
    throw error;
  }
}

function assertObjectId(value: string, name: string): void {
  if (!OBJECT_ID.test(value)) throw new FlowGitError('bad-input', `Invalid ${name}: ${JSON.stringify(value)}`);
}

/** Коммит по ссылке или другому имени; `null` — такого нет. */
export async function readCommit(projectPath: string, name: string): Promise<string | null> {
  try {
    return await text(git(projectPath, ['rev-parse', '--verify', '--quiet', '--end-of-options', `${name}^{commit}`]));
  } catch (error) {
    if ((error as { code?: unknown }).code === 1) return null;
    throw error;
  }
}
/** Ветки сессий Parley в проекте. */
export const sessionBranches = async (projectPath: string): Promise<Set<string>> =>
  new Set((await text(git(projectPath, ['for-each-ref', '--format=%(refname:short)', `refs/heads/${BRANCH_PREFIX}`]))).split('\n'));
/** От чего пойдёт работа команды: HEAD и число файлов, которых в копии не будет. Строкой — почему нельзя. */
export async function readProjectHead(projectPath: string): Promise<{ head: string; uncommitted: number } | 'no-git' | 'subfolder' | 'no-commit'> {
  const top = await text(git(projectPath, ['rev-parse', '--show-toplevel'])).catch(() => null);
  if (top === null || top === '') return 'no-git';
  if (await realpath(top) !== await realpath(projectPath)) return 'subfolder';
  const head = await readCommit(projectPath, 'HEAD');
  if (head === null) return 'no-commit';
  return { head, uncommitted: fields(await git(projectPath, ['status', '--porcelain', '-z', '--no-renames', '--', '.', ...SERVICE_EXCLUDES])).length };
}
const treeOf = (projectPath: string, commit: string): Promise<string> => text(git(projectPath, ['rev-parse', '--verify', '--end-of-options', `${commit}^{tree}`]));

/** Создаёт ссылку, если её нет, и возвращает то, на что она указывает. */
async function keepRef(projectPath: string, ref: string, sha: string): Promise<string> {
  try {
    await git(projectPath, ['update-ref', ref, sha, '0'.repeat(sha.length)]);
    return sha;
  } catch (error) {
    const current = await readCommit(projectPath, ref);
    if (current === null) throw error;
    return current;
  }
}

function flowRef(runId: string, ...rest: string[]): string {
  if (![runId, ...rest].every((part) => REF_PART.test(part))) throw new FlowGitError('bad-input', `Invalid flow ref: ${[runId, ...rest].join('/')}`);
  return ['refs/parley/flow', runId, ...rest].join('/');
}

// --- Копия ---

interface CopyAt { dir: string; gitDir: string; pin: string[] }

/**
 * Метка своей копии в её git-каталоге: путь и ветка могут повториться у копии человека, а метка уходит вместе с нашей
 * регистрацией. Внутри — ветка, она у каждой сессии своя.
 */
const COPY_MARK = 'parley-flow';

/** Копия с проверенным и закреплённым git-каталогом: файл `.git` внутри неё после этого не читается. */
async function openCopy(projectPath: string, copy: WorktreeInfo, claimed = true): Promise<CopyAt> {
  const dir = path.resolve(projectPath, copy.path);
  const common = await realpath(path.resolve(projectPath, await text(git(projectPath, ['rev-parse', '--git-common-dir']))));
  // Ссылка на месте корня увела бы и чтение, и сверку в чужую папку.
  const gitDir = (await lstat(dir)).isDirectory() ? await checkoutGitDir(common, dir) : null;
  if (gitDir === null || gitDir === common) throw new FlowGitError('copy-replaced', `${dir} is not a linked worktree of ${projectPath}`);
  if (claimed && await readFile(path.join(gitDir, COPY_MARK), 'utf8').catch(() => null) !== copy.branch) {
    throw new FlowGitError('copy-replaced', `${dir} is not the copy Parley created`);
  }
  return { dir, gitDir, pin: ['--git-dir', gitDir, '--work-tree', dir] };
}

/**
 * Помечает только что созданную копию своей: она стоит на своей ветке и ровно на базе. Без метки её не снимают, не читают и
 * не убирают. Повтор до первого старта ничего не меняет.
 */
export async function claimCopy(projectPath: string, copy: WorktreeInfo): Promise<void> {
  assertObjectId(copy.base, 'copy base');
  const at = await openCopy(projectPath, copy, false);
  const head = await readFile(path.join(at.gitDir, 'HEAD'), 'utf8');
  if (head.trim() !== `ref: refs/heads/${copy.branch}` || await readCommit(projectPath, `refs/heads/${copy.branch}`) !== copy.base) {
    throw new FlowGitError('copy-replaced', `${at.dir} is not a fresh copy on ${copy.branch}`);
  }
  await writeFile(path.join(at.gitDir, COPY_MARK), copy.branch);
}

export type FlowCopyState =
  | { state: 'missing' }
  | { state: 'replaced' }
  /** `ownBranch` — HEAD на ветке копии, `fromBase` — происходит от её базы. */
  | { state: 'present'; head: string; ownBranch: boolean; fromBase: boolean };

/**
 * Закрепляет папку копии: возвращает сверку, которую зовут вплотную к созданию процесса. Она синхронная, чтобы между ней и
 * запуском ничего не успело случиться, и смотрит на ту папку, в которой процесс действительно начнёт работу.
 */
export async function pinCopy(projectPath: string, copy: WorktreeInfo): Promise<(cwd: string) => boolean> {
  const { dir, gitDir } = await openCopy(projectPath, copy);
  const identity = (): string => JSON.stringify([dir, gitDir].map((at) => { const { dev, ino } = lstatSync(at, { bigint: true }); return `${dev}:${ino}`; }).concat(readFileSync(path.join(dir, '.git'), 'utf8')));
  const pinned = identity();
  return (cwd) => {
    try {
      const [own, actual] = [lstatSync(dir, { bigint: true }), statSync(cwd, { bigint: true })];
      return own.isDirectory() && own.dev === actual.dev && own.ino === actual.ino && identity() === pinned;
    } catch {
      return false;
    }
  };
}

/** Что лежит на месте копии. Сразу после создания `head` обязан совпасть с базой: это сверяет вызывающий. */
export async function inspectCopy(projectPath: string, copy: WorktreeInfo): Promise<FlowCopyState> {
  assertObjectId(copy.base, 'copy base');
  try {
    await lstat(path.resolve(projectPath, copy.path));
  } catch (error) {
    if (isMissing(error)) return { state: 'missing' };
    throw error;
  }
  let at: CopyAt;
  try {
    at = await openCopy(projectPath, copy);
  } catch (error) {
    if (error instanceof FlowGitError) return { state: 'replaced' };
    throw error;
  }
  const head = await text(git(at.dir, [...at.pin, 'rev-parse', '--verify', 'HEAD^{commit}']));
  const ownBranch = (await readFile(path.join(at.gitDir, 'HEAD'), 'utf8')).trim() === `ref: refs/heads/${copy.branch}`;
  const fromBase = await holds(git(projectPath, ['merge-base', '--is-ancestor', copy.base, head]));
  return { state: 'present', head, ownBranch, fromBase };
}

// --- Снимок ---

/** Что в снимок молча не берём. Решает человек. */
export interface Contested {
  /**
   * `branch` — исполнитель ушёл с ветки копии; `history` — его HEAD не происходит от базы; `changed` — копия изменилась между
   * повторами одного снимка (`before` и `after` — обе версии); `index` — индекс не читается; `index-only` — содержимое есть
   * только в индексе; `submodule` — изменён подмодуль; `repository` — вложенный репозиторий.
   */
  kind: 'branch' | 'history' | 'changed' | 'index' | 'index-only' | 'submodule' | 'repository';
  path: string | null;
  before?: string;
  after?: string;
}

export interface SnapshotInput {
  projectPath: string;
  /** `base` — точный SHA, от которого создали копию. */
  copy: WorktreeInfo;
  runId: string;
  attemptId: string;
  /** Повтор того же снимка берёт прежний номер; новый снимок, в том числе после решения человека, — следующий. */
  number: number;
  /** HEAD исполнителя, записанный до снимка (`inspectCopy`). */
  head: string;
  author: { name: string; email: string };
  /** ISO-время: с тем же временем и текстом то же дерево даёт тот же коммит. */
  date: string;
  message: string;
  /** Спорное, с которым человек согласился: остаётся как есть и в снимок не входит, подмодуль — как в индексе. */
  accepted?: readonly Pick<Contested, 'kind' | 'path'>[];
}

/**
 * `sha` без изменений — сама база: проверки всё равно идут. `excluded` — служебные файлы, которые исполнитель добавил
 * в git или изменил: в снимке они как в базе, правки лежат в ссылке `-tree`, а копию уборка оставляет до решения человека.
 */
export type SnapshotResult = { status: 'taken'; sha: string; changed: boolean; excluded: string[] } | { status: 'contested'; items: Contested[] };

interface IndexEntry { mode: string; oid: string; stage: string; name: string }
type IndexGit = (args: readonly string[], input?: string) => Promise<Buffer>;
const indexGit = (at: CopyAt, file: string): IndexGit => (args, input) =>
  git(at.dir, [...at.pin, ...args], { env: { GIT_INDEX_FILE: file }, ...(input === undefined ? {} : { input }) });

/** Строки `ls-files --stage` и `ls-tree -r`: поля, табуляция, путь. */
const stagedEntries = (output: Buffer): IndexEntry[] => fields(output).map((line) => {
  const tab = line.indexOf('\t');
  const [mode = '', oid = '', stage = ''] = line.slice(0, tab).split(' ');
  return { mode, oid, stage, name: line.slice(tab + 1) };
});
const treeEntries = async (projectPath: string, commit: string): Promise<IndexEntry[]> =>
  fields(await git(projectPath, ['ls-tree', '-r', '-z', '--full-tree', commit])).map((line) => {
    const tab = line.indexOf('\t');
    const [mode = '', , oid = ''] = line.slice(0, tab).split(' ');
    return { mode, oid, stage: '0', name: line.slice(tab + 1) };
  });
const linksOf = (entries: readonly IndexEntry[]): Map<string, string> => new Map(entries.filter((entry) => entry.mode === GITLINK).map((entry) => [entry.name, entry.oid]));

/**
 * Временная копия индекса исполнителя и дерево из неё. Конфликтные записи дерева не дают и уходят из копии: их содержимое
 * есть в коммитах. `null` — индекса нет или он не читается.
 */
async function copyIndex(at: CopyAt, file: string): Promise<{ entries: IndexEntry[]; tree: string } | null> {
  const run = indexGit(at, file);
  const source = path.join(at.gitDir, 'index');
  try {
    const { mtimeMs } = await stat(source);
    await copyFile(source, file);
    // Git сравнивает содержимое файла, изменённого в один миг с индексом: копия не должна казаться новее оригинала.
    await utimes(file, Math.floor(mtimeMs / 1000), Math.floor(mtimeMs / 1000));
    const entries = stagedEntries(await run(['ls-files', '--stage', '-z']));
    const unmerged = [...new Set(entries.filter((entry) => entry.stage !== '0').map((entry) => entry.name))];
    if (unmerged.length > 0) await run(['update-index', '--force-remove', '-z', '--stdin'], unmerged.join('\0'));
    return { entries: entries.filter((entry) => entry.stage === '0'), tree: await text(run(['write-tree'])) };
  } catch {
    return null;
  }
}

/** Папка подмодуля не тронута: пуста либо её HEAD, индекс и файлы совпадают с `oid`, а своих коммитов и stash в ней нет. */
async function submoduleClean(at: CopyAt, run: IndexGit, name: string, oid: string, temp: string): Promise<boolean> {
  const dir = path.join(at.dir, name);
  try {
    if (!(await lstat(dir)).isDirectory()) return false;
    if ((await readdir(dir)).length === 0) return true;
  } catch (error) {
    return isMissing(error);
  }
  try {
    // Сдвиг коммита git читает сам, без дочернего процесса в папке подмодуля.
    if ((await run(['diff-files', '--raw', '--ignore-submodules=dirty', '--', `:(top,literal)${name}`])).length > 0) return false;
    const marker = path.join(dir, '.git');
    const own = (await lstat(marker)).isDirectory() ? marker : path.resolve(dir, (await readFile(marker, 'utf8')).replace(/^gitdir: /, '').trim());
    // Файлы сверяет git-каталог хоста: конфигурацию подмодуля мог написать агент, а она запускает программы.
    const gitDir = path.join(temp, `${randomUUID()}.git`);
    const format = oid.length === 64 ? 'sha256' : 'sha1';
    await git(temp, ['init', '--quiet', '--bare', '--template=', `--object-format=${format}`, gitDir]);
    const inside = (args: string[]): Promise<Buffer> => git(dir, ['--git-dir', gitDir, '--work-tree', dir, ...args], { env: { GIT_ALTERNATE_OBJECT_DIRECTORIES: path.join(own, 'objects') } });
    await copyFile(path.join(own, 'index'), path.join(gitDir, 'index'));
    if (await text(inside(['write-tree'])) !== await text(inside(['rev-parse', `${oid}^{tree}`]))) return false;
    if ((await git(temp, ['--git-dir', own, 'rev-list', '--max-count=1', '--branches', '--glob=refs/stas[h]', '--not', '--remotes', oid])).length > 0) return false;
    await rm(path.join(gitDir, 'index'));
    await inside(['read-tree', oid]);
    for (const inner of linksOf(stagedEntries(await inside(['ls-files', '--stage', '-z']))).keys()) {
      if (await lstat(path.join(dir, inner, '.git')).then(() => true, () => false)) return false;
    }
    // Свежий индекс без сведений о файлах: содержимое сверяет `--refresh`, он же отвечает кодом 1 на правку.
    if (!(await holds(inside(['update-index', '--ignore-submodules', '--refresh'])))) return false;
    return (await inside(['ls-files', '--others', '--exclude-standard', '-z'])).length === 0;
  } catch {
    return false;
  }
}

interface BuiltTree {
  /** Дерево снимка: служебные файлы в нём как в базе. */
  tree: string;
  /** То же дерево с добавленными и изменёнными служебными файлами и его записи. */
  full: string;
  entries: IndexEntry[];
  contested: Contested[];
}

/**
 * Дерево из файлов копии поверх индекса `file`. Подмодули и вложенные репозитории `add` не трогает: на них он запустил бы
 * git с конфигурацией агента.
 */
async function buildTree(at: CopyAt, file: string, base: readonly IndexEntry[], temp: string): Promise<BuiltTree> {
  const run = indexGit(at, file);
  const baseLinks = linksOf(base);
  // `assume-unchanged` спрятал бы правку, `skip-worktree` — файл, который на диске есть.
  const hidden: string[] = [];
  for (const line of fields(await run(['ls-files', '-v', '-z']))) {
    const [flag, name] = [line[0]!, line.slice(2)];
    if (flag.toLowerCase() === flag && flag !== '?') hidden.push(name);
    else if (flag === 'S' && await lstat(path.join(at.dir, name)).then(() => true, () => false)) hidden.push(name);
  }
  if (hidden.length > 0) {
    await run(['update-index', '--no-assume-unchanged', '-z', '--stdin'], hidden.join('\0'));
    await run(['update-index', '--no-skip-worktree', '-z', '--stdin'], hidden.join('\0'));
  }

  const links = linksOf(stagedEntries(await run(['ls-files', '--stage', '-z'])));
  const contested: Contested[] = [];
  for (const name of new Set([...baseLinks.keys(), ...links.keys()])) {
    const oid = links.get(name);
    if (oid !== undefined && !baseLinks.has(name)) contested.push({ kind: 'repository', path: name });
    else if (oid === undefined || oid !== baseLinks.get(name) || !(await submoduleClean(at, run, name, oid, temp))) contested.push({ kind: 'submodule', path: name });
  }
  const repositories = fields(await run(['ls-files', '--others', '--exclude-standard', '-z', '--', '.', ...SERVICE_EXCLUDES]))
    .filter((name) => name.endsWith('/')).map((name) => name.slice(0, -1));
  contested.push(...repositories.map((name): Contested => ({ kind: 'repository', path: name })));

  const excluded = [...links.keys(), ...repositories].map((name) => `:(exclude,top,literal)${name}`);
  await run(['add', '-A', '--pathspec-from-file=-', '--pathspec-file-nul'], ['.', ...SERVICE_EXCLUDES, ...excluded].join('\0'));
  const serviceFiles = async (): Promise<string[]> => stagedEntries(await run(['ls-files', '--stage', '-z'])).map((entry) => entry.name).filter(isServiceFile);
  const tracked = await serviceFiles();
  if (tracked.length > 0) await run(['update-index', '--remove', '-z', '--stdin'], tracked.join('\0'));
  const [full, entries] = [await text(run(['write-tree'])), stagedEntries(await run(['ls-files', '--stage', '-z']))];
  const reset = [
    ...(await serviceFiles()).map((name) => `0 ${'0'.repeat(full.length)}\t${name}`),
    ...base.filter((entry) => isServiceFile(entry.name)).map((entry) => `${entry.mode} ${entry.oid}\t${entry.name}`),
  ];
  if (reset.length > 0) await run(['update-index', '-z', '--index-info'], `${reset.join('\0')}\0`);
  return { tree: await text(run(['write-tree'])), full, entries, contested };
}

const snapshotRecord = (sha: string): string => `Files of snapshot ${sha}`;

/** Снимок, записанный этой попыткой; `null` — ссылки на него ещё нет. Чужой коммит под нашей ссылкой — ошибка. */
async function readSnapshot(projectPath: string, ref: string): Promise<{ sha: string; full: string; head: string } | null> {
  const [sha, full, head] = [await readCommit(projectPath, ref), await readCommit(projectPath, `${ref}-tree`), await readCommit(projectPath, `${ref}-head`)];
  if (sha === null) return null;
  if (full === null || head === null || await text(git(projectPath, ['log', '-1', '--format=%s', full])) !== snapshotRecord(sha)) {
    throw new FlowGitError('ref-taken', `${ref} does not belong to this snapshot`);
  }
  return { sha, full, head };
}

/** Коммит снимка; `null` — снимок не взяли. */
export const readSnapshotCommit = async (projectPath: string, { runId, attemptId, number }: Pick<SnapshotInput, 'runId' | 'attemptId' | 'number'>): Promise<string | null> =>
  (await readSnapshot(projectPath, flowRef(runId, attemptId, String(number))))?.sha ?? null;

/**
 * Снимок копии одним коммитом поверх базы. Ссылка на него уже есть — берём её и копию не читаем. Сначала сохраняются HEAD и
 * индекс исполнителя, затем все его файлы, и только потом ссылка на снимок; копия и её индекс не меняются. После обрыва
 * файлы копии сверяются с сохранёнными. Сбой фильтра — ошибка git, ссылки на снимок тогда нет.
 */
export async function takeSnapshot(input: SnapshotInput): Promise<SnapshotResult> {
  const { projectPath, copy, runId, attemptId, number, head, author, date, message, accepted = [] } = input;
  assertObjectId(copy.base, 'copy base');
  assertObjectId(head, 'recorded head');
  if (!Number.isSafeInteger(number) || number < 1 || message.trim() === '') throw new FlowGitError('bad-input', 'A snapshot needs a number and a message');
  const ref = flowRef(runId, attemptId, String(number));
  const taken = async (sha: string): Promise<SnapshotResult> => ({ status: 'taken', sha, changed: sha !== copy.base, excluded: await excludedFiles(projectPath, ref, sha) });
  const known = await readSnapshot(projectPath, ref);
  if (known !== null) {
    if (known.head !== head) throw new FlowGitError('ref-taken', `${ref} was taken from another head`);
    return taken(known.sha);
  }

  const at = await openCopy(projectPath, copy);
  const state = await inspectCopy(projectPath, copy);
  if (state.state !== 'present') throw new FlowGitError('copy-replaced', `${at.dir} changed while it was being read`);
  const changed = (before: string, after: string): SnapshotResult => ({ status: 'contested', items: [{ kind: 'changed', path: null, before, after }] });
  if (state.head !== head) {
    await keepRef(projectPath, `${ref}-head`, head);
    return changed(head, state.head);
  }
  const keptHead = await keepRef(projectPath, `${ref}-head`, head);
  if (keptHead !== head) return changed(keptHead, head);

  const identity = { GIT_AUTHOR_NAME: author.name, GIT_AUTHOR_EMAIL: author.email, GIT_COMMITTER_NAME: author.name, GIT_COMMITTER_EMAIL: author.email,
    GIT_AUTHOR_DATE: date, GIT_COMMITTER_DATE: date };
  const commit = (tree: string, parent: string, body: string): Promise<string> => text(git(projectPath, ['commit-tree', tree, '-p', parent, '-F', '-'], { env: identity, input: body }));
  const isAccepted = ({ kind, path: where }: Contested): boolean => accepted.some((item) => item.kind === kind && item.path === where);

  const temp = await mkdtemp(path.join(tmpdir(), 'parley-flow-'));
  try {
    const file = path.join(temp, 'index');
    const items: Contested[] = [];
    if (!state.ownBranch) items.push({ kind: 'branch', path: null });
    if (!state.fromBase) items.push({ kind: 'history', path: null });

    const index = await copyIndex(at, file);
    if (index === null) {
      const unreadable: Contested = { kind: 'index', path: null };
      if (!isAccepted(unreadable)) return { status: 'contested', items: [...items.filter((item) => !isAccepted(item)), unreadable] };
      await rm(file, { force: true });
      await indexGit(at, file)(['read-tree', head]);
    } else {
      const staged = await commit(index.tree, head, `Index of ${attemptId}`);
      const keptIndex = await keepRef(projectPath, `${ref}-index`, staged);
      if (keptIndex !== staged) return changed(keptIndex, staged);
    }

    const { tree, full, entries, contested } = await buildTree(at, file, await treeEntries(projectPath, copy.base), temp);
    items.push(...contested);
    // Содержимое, которого после снимка не осталось бы нигде, кроме ссылки на индекс. Свои файлы хуки стирают и сами.
    const [names, contents] = [new Set(entries.map((entry) => entry.name)), new Set([...entries, ...await treeEntries(projectPath, head)].map((entry) => entry.oid))];
    items.push(...(index?.entries ?? []).filter((entry) => !names.has(entry.name) && !isHookFile(entry.name) && !contents.has(entry.oid))
      .map((entry): Contested => ({ kind: 'index-only', path: entry.name })));

    const open = items.filter((item) => !isAccepted(item));
    if (open.length > 0) return { status: 'contested', items: open };
    const sha = tree === await treeOf(projectPath, copy.base) ? copy.base : await commit(tree, copy.base, message);
    const files = await commit(full, copy.base, snapshotRecord(sha));
    const keptFiles = await keepRef(projectPath, `${ref}-tree`, files);
    if (keptFiles !== files) return changed(keptFiles, files);
    const kept = await keepRef(projectPath, ref, sha);
    if (kept !== sha) throw new FlowGitError('ref-taken', `${ref} was created by someone else`);
    return taken(sha);
  } finally {
    await rm(temp, { recursive: true, force: true });
  }
}

/** Правки служебных файлов, которых нет в снимке `sha`. */
async function excludedFiles(projectPath: string, ref: string, sha: string): Promise<string[]> {
  return fields(await git(projectPath, ['diff-tree', '-r', '-z', '--name-only', '--no-renames', sha, `${ref}-tree`]));
}

/** Из них — о чём решает человек. Файл хука, который проект отслеживает, хук меняет сам: правка сохранена в `-tree`, копию она не держит. */
async function unsettledFiles(projectPath: string, ref: string, base: string): Promise<string[]> {
  const files = await excludedFiles(projectPath, ref, ref);
  if (!files.some(isHookFile)) return files;
  const known = new Set((await treeEntries(projectPath, base)).map((entry) => entry.name));
  return files.filter((name) => !isHookFile(name) || !known.has(name));
}

// --- Внутренняя голова и выданная ветка ---

export const readFlowHead = (projectPath: string, runId: string): Promise<string | null> => readCommit(projectPath, flowRef(runId, 'head'));

/** Сдвигает голову с `from` на `to`; `from: null` — первый раз. Уже на `to` — готово. `conflict` — третье значение. */
export async function moveFlowHead(projectPath: string, runId: string, from: string | null, to: string): Promise<{ status: 'moved' } | { status: 'conflict'; current: string | null }> {
  assertObjectId(to, 'flow head');
  if (from !== null) assertObjectId(from, 'previous flow head');
  const ref = flowRef(runId, 'head');
  const current = await readCommit(projectPath, ref);
  if (current === to) return { status: 'moved' };
  if (current !== from) return { status: 'conflict', current };
  try {
    await git(projectPath, ['update-ref', ref, to, from ?? '0'.repeat(to.length)]);
    return { status: 'moved' };
  } catch (error) {
    const now = await readCommit(projectPath, ref);
    if (now === to) return { status: 'moved' };
    if (now === from) throw error;
    return { status: 'conflict', current: now };
  }
}

/** Есть ли `ancestor` в истории `commit`. */
export const isAncestor = (projectPath: string, ancestor: string, commit: string): Promise<boolean> =>
  holds(git(projectPath, ['merge-base', '--is-ancestor', ancestor, commit]));

/**
 * Сливает снимок части `sha` с головой `head` одним коммитом, без рабочей папки: оборвать его на полпути нельзя, а с тем же
 * временем и текстом повтор даёт тот же коммит. `conflicts` — файлы, в которых они разошлись; коммита тогда нет.
 */
export async function mergePart(projectPath: string, { head, sha, author, date, message }: { head: string; sha: string } & Pick<SnapshotInput, 'author' | 'date' | 'message'>): Promise<{ sha: string } | { conflicts: string[] }> {
  assertObjectId(head, 'flow head');
  assertObjectId(sha, 'part snapshot');
  if (await isAncestor(projectPath, sha, head)) return { sha: head };
  if (await isAncestor(projectPath, head, sha)) return { sha };
  const [{ oid: tree, files }, clean] = await git(projectPath, ['merge-tree', '--write-tree', '--name-only', '--no-messages', '-z', head, sha])
    .then((output) => [mergedTree(output), true] as const, (error: { code?: unknown; stdout?: Buffer }) => {
      if (error.code !== 1 || error.stdout === undefined) throw error;
      return [mergedTree(error.stdout), false] as const;
    });
  if (!OBJECT_ID.test(tree)) throw new Error(`git merge-tree ${head} ${sha} gave no tree`);
  if (!clean) return { conflicts: files };
  const identity = { GIT_AUTHOR_NAME: author.name, GIT_AUTHOR_EMAIL: author.email, GIT_COMMITTER_NAME: author.name, GIT_COMMITTER_EMAIL: author.email,
    GIT_AUTHOR_DATE: date, GIT_COMMITTER_DATE: date };
  return { sha: await text(git(projectPath, ['commit-tree', tree, '-p', head, '-p', sha, '-F', '-'], { env: identity, input: message })) };
}
const mergedTree = (output: Buffer): { oid: string; files: string[] } => {
  const [oid = '', ...files] = fields(output);
  return { oid, files: [...new Set(files)] };
};

/**
 * Выдаёт человеку новую ветку `flow/<номер>` на проверенном SHA: занятое имя пропускается (`-2`, `-3`), прежние ветки не
 * двигаются. Ветка с нашим SHA уже есть — это она: повтор после обрыва или круг без изменений. Ветка `flow` не даёт git
 * создать `flow/…`: тогда имя `flow-<номер>`.
 */
export async function issueBranch(projectPath: string, taskNumber: string, sha: string): Promise<string> {
  assertObjectId(sha, 'result');
  if (!/^b-\d{3,}$/.test(taskNumber)) throw new FlowGitError('bad-input', `Invalid task number: ${JSON.stringify(taskNumber)}`);
  const separator = await readCommit(projectPath, 'refs/heads/flow') === null ? '/' : '-';
  const taken = (await text(git(projectPath, ['for-each-ref', '--format=%(refname)', 'refs/heads/']))).split('\n');
  for (let n = 1; ; n += 1) {
    const branch = `flow${separator}${taskNumber}${n === 1 ? '' : `-${n}`}`;
    const ref = `refs/heads/${branch}`;
    // Ветка `flow/b-001/…` занимает и имя `flow/b-001`.
    if (taken.some((name) => name.startsWith(`${ref}/`))) continue;
    if (await keepRef(projectPath, ref, sha) === sha) return branch;
  }
}

// --- Проверочная копия ---

/**
 * Отслеживаемые файлы копии, которые не совпадают с её базой: проверка шла бы по коду, которого нет в коммите. Новые файлы
 * сборки не в счёт. Индекс берём свой: в индексе проверяющего правку можно спрятать.
 */
export async function trackedChanges(projectPath: string, copy: WorktreeInfo): Promise<string[]> {
  const at = await openCopy(projectPath, copy);
  const temp = await mkdtemp(path.join(tmpdir(), 'parley-flow-'));
  try {
    const run = indexGit(at, path.join(temp, 'index'));
    await run(['read-tree', copy.base]);
    // Код 1 — есть отличия: какие, скажет `diff-files`. В папке подмодуля git не запускаем: его настройки мог написать агент.
    await holds(run(['update-index', '-q', '--ignore-submodules', '--refresh']));
    const changed = fields(await run(['diff-files', '--name-only', '-z', '--ignore-submodules=dirty', '--', '.', ...SERVICE_EXCLUDES]));
    if (changed.length === 0) return [];
    // Файлов вне частичного чекаута на диске и не было.
    const sparse = new Set(fields(await git(at.dir, [...at.pin, 'ls-files', '-t', '-z'])).filter((line) => line.startsWith('S ')).map((line) => line.slice(2)));
    const present = await Promise.all(changed.map(async (name) => !sparse.has(name) || await lstat(path.join(at.dir, name)).then(() => true, () => false)));
    return changed.filter((_name, i) => present[i]);
  } finally {
    await rm(temp, { recursive: true, force: true });
  }
}

// --- Артефакты ---

export interface ArtifactsResult {
  /** `file` — имя в папке артефактов. */
  stored: { path: string; sha256: string; file: string }[];
  failed: { path: string; reason: 'outside' | 'missing' | 'large' }[];
}

const hashFile = async (file: string): Promise<string> => {
  const hash = createHash('sha256');
  await pipeline(createReadStream(file), hash);
  return hash.digest('hex');
};

/**
 * Копирует артефакты сдачи из копии в `directory`. Хэш считается по скопированному, он же имя файла. Корень копии сверяется
 * перед чтением: на его месте могла оказаться ссылка наружу.
 */
export async function saveArtifacts(projectPath: string, copy: WorktreeInfo, directory: string, names: readonly string[]): Promise<ArtifactsResult> {
  const result: ArtifactsResult = { stored: [], failed: [] };
  await mkdir(directory, { recursive: true, mode: 0o700 });
  for (const name of names) {
    const fail = (reason: ArtifactsResult['failed'][number]['reason']): void => { result.failed.push({ path: name, reason }); };
    let source: string;
    try {
      const root = await realpath((await openCopy(projectPath, copy)).dir);
      source = await realpath(path.resolve(root, name));
      const inside = path.relative(root, source);
      if (inside === '' || inside.split(path.sep)[0] === '..' || path.isAbsolute(inside) || inside.split(path.sep).includes('.git')) { fail('outside'); continue; }
      const info = await stat(source);
      if (!info.isFile()) { fail('missing'); continue; }
      if (info.size > MAX_FILE_BYTES) { fail('large'); continue; }
    } catch (error) {
      if (!isMissing(error)) throw error;
      fail('missing');
      continue;
    }
    const partial = path.join(directory, `${randomUUID()}.part`);
    try {
      await copyFile(source, partial);
      const sha256 = await hashFile(partial);
      await rename(partial, path.join(directory, sha256));
      result.stored.push({ path: name, sha256, file: sha256 });
    } finally {
      await rm(partial, { force: true });
    }
  }
  return result;
}

// --- Уборка ---

export type RemoveFlowCopyResult =
  /** `branchDeleted: false` — папки уже нет, а ветка сдвинута или открыта в другой рабочей копии, поэтому осталась. */
  | { removed: true; branchDeleted: boolean }
  /** На месте копии не она: другая регистрация или другая ветка. */
  | { removed: false; reason: 'replaced' }
  /** Ветка копии открыта ещё в одной рабочей копии: чья какая, решает человек. */
  | { removed: false; reason: 'branch-in-use' }
  /** Папки нет, а git её помнит: диск мог быть отключён. */
  | { removed: false; reason: 'missing' }
  | { removed: false; reason: 'changed'; changed: ('head' | 'index' | 'files')[] }
  /** Этого нет в снимке: новые файлы хуков, добавленные в git, правки файлов Parley и новые игнорируемые. Решает человек. */
  | { removed: false; reason: 'excluded'; files: string[] }
  /** Снимка нет, а исполнитель что-то изменил: в копии единственный экземпляр работы. */
  | { removed: false; reason: 'unsaved' }
  | { removed: false; reason: 'refused'; detail: string };

/** Рабочие копии проекта, которые помнит git: их папки и ветки. */
async function listCopies(projectPath: string): Promise<{ path: string; branchRef: string | null }[]> {
  const out = (await git(projectPath, ['worktree', 'list', '--porcelain', '-z'])).toString('utf8');
  return out.split('\0\0').filter((entry) => entry !== '').map((entry) => {
    const value = (name: string): string | null => entry.split('\0').find((line) => line.startsWith(`${name} `))?.slice(name.length + 1) ?? null;
    return { path: value('worktree')!, branchRef: value('branch') };
  });
}

/**
 * Убирает копию с её веткой. Копию разработки (`snapshot` — последний снимок) — только если HEAD, индекс и файлы те же, что
 * в снимке: незакоммиченное тогда уже сохранено. Её ветка и индекс встают на снимок, и папку git убирает без `--force`:
 * осталось что-то ещё — он откажет сам. `'none'` — снимка нет: уходит только копия, в которой ничего не меняли.
 * `discardExcluded` — человек решил, что исключённое из снимка не нужно. `null` — одноразовая
 * проверочная копия: незакоммиченное в ней не нужно, но стоять она обязана на своей базе. Папку уже убрали — доубирает ветку.
 */
export async function removeFlowCopy(
  projectPath: string, copy: WorktreeInfo,
  snapshot: (Pick<SnapshotInput, 'runId' | 'attemptId' | 'number'> & { discardExcluded?: boolean }) | 'none' | null,
): Promise<RemoveFlowCopyResult> {
  assertObjectId(copy.base, 'copy base');
  const taken = snapshot === 'none' ? null : snapshot;
  const ref = taken && flowRef(taken.runId, taken.attemptId, String(taken.number));
  const saved = ref === null ? null : await readSnapshot(projectPath, ref);
  const state = await inspectCopy(projectPath, copy);
  // Уборку могли оборвать, когда ветка уже встала на снимок.
  const settled = saved !== null && state.state === 'present' && state.head === saved.full;
  const tip = ref === null ? copy.base : settled ? saved.full : saved?.head;
  if (state.state === 'replaced' || (state.state === 'present' && !state.ownBranch)) return { removed: false, reason: 'replaced' };
  const branchRef = `refs/heads/${copy.branch}`;
  if (state.state === 'present') {
    if ((await listCopies(projectPath)).filter((one) => one.branchRef === branchRef).length > 1) return { removed: false, reason: 'branch-in-use' };
    // Снимка ещё нет: в копии единственный экземпляр работы.
    if (ref !== null && saved === null) return { removed: false, reason: 'changed', changed: ['files'] };
    const changed: ('head' | 'index' | 'files')[] = state.head === tip ? [] : ['head'];
    if (snapshot === 'none' && changed.length > 0) return { removed: false, reason: 'unsaved' };
    if (ref !== null && saved !== null) changed.push(...await changedSince(projectPath, copy, settled ? saved.full : `${ref}-index`, saved.full));
    if (changed.length > 0) return { removed: false, reason: 'changed', changed };
    const excluded = snapshot === null ? [] : [...(ref === null ? [] : await unsettledFiles(projectPath, ref, copy.base)), ...await ignoredFiles(projectPath, copy)];
    if (excluded.length > 0 && taken?.discardExcluded !== true) return { removed: false, reason: 'excluded', files: excluded };
    try {
      const at = await openCopy(projectPath, copy);
      if (saved !== null) await git(at.dir, [...at.pin, 'reset', '--mixed', '--quiet', saved.full]);
      // Служебный шум: снимок его и не берёт.
      await git(at.dir, [...at.pin, 'clean', '-fdxq', '--', ...masksOf(saved === null ? HOOK_DIRS : SERVICE_DIRS, 'glob')]);
      await git(projectPath, ['worktree', 'remove', ...(snapshot === null ? ['--force'] : []), '--', copy.path]);
    } catch (error) {
      if (snapshot === 'none') return { removed: false, reason: 'unsaved' };
      return { removed: false, reason: 'refused', detail: String((error as { stderr?: unknown }).stderr ?? error).trim() };
    }
  }
  const copies = await listCopies(projectPath);
  const dir = path.resolve(projectPath, copy.path);
  // Git хранит путь без ссылок, а самой папки уже нет: разбираем её родителя.
  const real = path.join(await realpath(path.dirname(dir)).catch(() => path.dirname(dir)), path.basename(dir));
  if (copies.some((one) => one.path === dir || one.path === real)) return { removed: false, reason: 'missing' };
  const current = await readCommit(projectPath, branchRef);
  if (current === null) return { removed: true, branchDeleted: true };
  if ((current !== tip && current !== saved?.full) || copies.some((one) => one.branchRef === branchRef)) return { removed: true, branchDeleted: false };
  await git(projectPath, ['update-ref', '-d', branchRef, current]);
  return { removed: true, branchDeleted: true };
}

/** Дерево индекса копии: по нему видно, что в индексе сменилась версия файла. `null` — индекс не читается. */
export async function readIndexTree(projectPath: string, copy: WorktreeInfo): Promise<string | null> {
  const at = await openCopy(projectPath, copy);
  const temp = await mkdtemp(path.join(tmpdir(), 'parley-flow-'));
  try {
    return (await copyIndex(at, path.join(temp, 'index')))?.tree ?? null;
  } finally {
    await rm(temp, { recursive: true, force: true });
  }
}

/** Файлы копии, которых нет в результате: сверяет саму копию со снимком, а без снимка — с базой. Шум хуков и обычное игнорируемое не в счёт. */
export async function copyLeftovers(projectPath: string, copy: WorktreeInfo, snapshot: Pick<SnapshotInput, 'runId' | 'attemptId' | 'number'> | null): Promise<string[]> {
  const ref = snapshot === null ? null : flowRef(snapshot.runId, snapshot.attemptId, String(snapshot.number));
  const saved = ref === null ? null : await readSnapshot(projectPath, ref);
  const at = await openCopy(projectPath, copy);
  const temp = await mkdtemp(path.join(tmpdir(), 'parley-flow-'));
  try {
    const file = path.join(temp, 'index');
    const index = await copyIndex(at, file);
    if (index === null) {
      await rm(file, { force: true });
      await indexGit(at, file)(['read-tree', copy.base]);
    }
    const base = await treeEntries(projectPath, copy.base);
    const { full, entries, contested } = await buildTree(at, file, base, temp);
    const [names, contents] = [new Set(entries.map((entry) => entry.name)), new Set([...entries, ...base].map((entry) => entry.oid))];
    // Версии из индекса, которые переживут копию: коммиты исполнителя и индекс, сохранённый со снимком.
    const kept = new Set<string>();
    for (const commit of [await text(git(at.dir, [...at.pin, 'rev-parse', '--verify', 'HEAD^{commit}'])), ref === null ? null : await readCommit(projectPath, `${ref}-index`)]) {
      if (commit) for (const { oid } of await treeEntries(projectPath, commit)) kept.add(oid);
    }
    const inner: string[] = [];
    for (const { path: name } of contested) {
      if (name !== null) inner.push(name, ...existsSync(path.join(at.dir, name)) ? await ownFiles(at.dir, path.resolve(projectPath), name) : []);
    }
    return [...new Set([
      ...fields(await git(projectPath, ['diff-tree', '-r', '-z', '--name-only', '--no-renames', saved?.sha ?? copy.base, full])),
      ...inner,
      ...(index?.entries ?? []).filter((entry) => !isHookFile(entry.name) && !contents.has(entry.oid) && !(names.has(entry.name) && kept.has(entry.oid))).map((entry) => entry.name),
      ...await ignoredFiles(projectPath, copy),
    ])].sort();
  } finally {
    await rm(temp, { recursive: true, force: true });
  }
}

/** Убирает оставленную копию вместе с файлами: человек видел их список и согласился. Коммиты исполнителя остаются в ссылке `left`. */
export async function discardFlowCopy(projectPath: string, copy: WorktreeInfo, owner: Pick<SnapshotInput, 'runId' | 'attemptId'>): Promise<void> {
  const at = await openCopy(projectPath, copy);
  const head = await text(git(at.dir, [...at.pin, 'rev-parse', '--verify', 'HEAD^{commit}']));
  if (head !== copy.base && await keepRef(projectPath, flowRef(owner.runId, owner.attemptId, 'left'), head) !== head) {
    throw new FlowGitError('ref-taken', `The commits of ${owner.attemptId} could not be kept`);
  }
  await git(projectPath, ['worktree', 'remove', '--force', '--', copy.path]);
  const branchRef = `refs/heads/${copy.branch}`;
  const tip = await readCommit(projectPath, branchRef);
  if (tip !== null && (tip === head || tip === copy.base) && !(await listCopies(projectPath)).some((one) => one.branchRef === branchRef)) {
    await git(projectPath, ['update-ref', '-d', branchRef, tip]);
  }
}

/**
 * Убирает копию, которую создали и не успели пометить: на своём месте и ветке, ровно на базе и без единой правки, даже в
 * игнорируемых файлах. Агент в ней не работал. Всё остальное не трогает; `--force` не нужен.
 */
export async function removeUnclaimedCopy(projectPath: string, copy: WorktreeInfo): Promise<boolean> {
  assertObjectId(copy.base, 'copy base');
  const branchRef = `refs/heads/${copy.branch}`;
  try {
    const at = await openCopy(projectPath, copy, false);
    if (existsSync(path.join(at.gitDir, COPY_MARK)) || (await readFile(path.join(at.gitDir, 'HEAD'), 'utf8')).trim() !== `ref: ${branchRef}`) return false;
    if (await readCommit(projectPath, branchRef) !== copy.base || (await git(at.dir, [...at.pin, 'status', '--porcelain', '--ignored', '-z'])).length > 0) return false;
    await git(projectPath, ['worktree', 'remove', '--', copy.path]);
  } catch {
    return false;
  }
  if (!(await listCopies(projectPath)).some((one) => one.branchRef === branchRef)) await git(projectPath, ['update-ref', '-d', branchRef, copy.base]);
  return true;
}

/**
 * Новое под `.gitignore`, кроме обычного: снимок такое не берёт, `git status` не показывает, а копия — единственное место, где оно
 * есть. Папку, закрытую целиком, git называет одной строкой, а мы — по файлам: человек соглашается на то, что видит.
 * Такое же, как в папке проекта, не в счёт: его принёс `.worktreeinclude`.
 */
async function ignoredFiles(projectPath: string, copy: WorktreeInfo): Promise<string[]> {
  const at = await openCopy(projectPath, copy);
  const status = fields(await git(at.dir, [...at.pin, 'status', '--porcelain', '-z', '--no-renames', '--ignored=matching', '--untracked-files=all', '--ignore-submodules=all']));
  const names = status.filter((line) => line.startsWith('!! ')).map((line) => line.slice(3));
  // Четвёрками: файл правил, строка, правило, путь.
  const asked = names.filter(isOutput);
  const rules = asked.length === 0 ? [] : fields(await git(at.dir, [...at.pin, 'check-ignore', '--verbose', '-z', '--stdin'], { input: asked.join('\0') }));
  const output = new Set(rules.filter((_, i) => i % 4 === 3 && namesOutput(rules[i - 1]!)));
  const own: string[] = [];
  for (const name of names) if (!output.has(name)) own.push(...await ownFiles(at.dir, path.resolve(projectPath), name));
  return own;
}

/** Файлы `name` и всего внутри, кроме кэшей и таких же, как в `project`. Каталог `.git` вложенного репозитория и папка, которую не прочесть, — одной строкой. */
async function ownFiles(dir: string, project: string, name: string): Promise<string[]> {
  if (isServiceFile(name) || isCache(name) || CLAUDE_FILE.test(name) || isBuiltinSkillPath(name)) return [];
  const [mine, theirs] = [path.join(dir, name), path.join(project, name)];
  const [here, there] = [await lstat(mine).catch(() => null), await lstat(theirs).catch(() => null)];
  if (here === null) return [name];
  if (here.isDirectory() && path.basename(name) !== '.git') {
    const inside: string[] = [];
    const entries = await readdir(mine).catch(() => null);
    if (entries === null) return [name];
    for (const entry of entries) inside.push(...await ownFiles(dir, project, path.posix.join(name, entry)));
    return inside;
  }
  const same = here.isSymbolicLink() ? there?.isSymbolicLink() === true && await readlink(mine) === await readlink(theirs)
    : here.isFile() && there?.isFile() === true && here.size === there.size && await Promise.all([hashFile(mine), hashFile(theirs)]).then(([a, b]) => a === b, () => false);
  return same ? [] : [name];
}

/** Что изменилось в индексе и файлах копии после снимка; `saved` — коммит `-tree`. */
async function changedSince(projectPath: string, copy: WorktreeInfo, index: string, saved: string): Promise<('index' | 'files')[]> {
  const changed: ('index' | 'files')[] = [];
  const savedIndex = await readCommit(projectPath, index);
  const at = await openCopy(projectPath, copy);
  const temp = await mkdtemp(path.join(tmpdir(), 'parley-flow-'));
  try {
    const now = await copyIndex(at, path.join(temp, 'index'));
    if (now === null || savedIndex === null || now.tree !== await treeOf(projectPath, savedIndex)) changed.push('index');
    // Чистый индекс из снимка: пометки агента на файлах сюда не попадают.
    const file = path.join(temp, 'snapshot');
    await indexGit(at, file)(['read-tree', saved]);
    const { full, contested } = await buildTree(at, file, await treeEntries(projectPath, copy.base), temp);
    if (contested.length > 0 || full !== await treeOf(projectPath, saved)) changed.push('files');
    return changed;
  } finally {
    await rm(temp, { recursive: true, force: true });
  }
}
