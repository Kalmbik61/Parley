import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import * as fs from 'node:fs/promises';
import path from 'node:path';
import { promisify } from 'node:util';

import { hostText, type HostText } from '../host-text.js';

/**
 * Отдельная копия проекта для агента режима `own` (Р10 спеки agents v2, задача 11.1 плана).
 *
 * Раскладка: `<root>/agent-copies/<recordId>/engine.git` — голое хранилище хоста, `…/<recordId>/<attempt>/clone` —
 * рабочая копия агента. `.git` копии принадлежит агенту: после `checkout` хост не запускает git с ним как `GIT_DIR`;
 * захват идёт только через `--git-dir=<engine.git>` с `GIT_WORK_TREE=<clone>`.
 */

export const AGENT_COPIES_DIR = 'agent-copies';
/** Папки рантайма агентов, которые захват не берёт (только в корне копии, как `autonomous-engine.ts:62`), и `.git`. */
const CAPTURE_EXCLUDED = ['.git', '.omc', '.omx', '.claude', '.codex', '.agents', '.parley-tmp'] as const;
const TEMP_DIR = '.parley-tmp';
const RECORD_ID = /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/;
const OBJECT_ID = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;
// Автор захвата задан здесь, а не конфигурацией: sha зависит только от tree, base, message и date.
const AUTHOR = { name: 'Parley agent', email: 'agent@parley.local' };

export type OwnCopyErrorCode =
  | 'bad-input' | 'not-a-git-repository' | 'no-commit' | 'reserved-path' | 'copy-exists' | 'hardlink' | 'outside-copies' | 'secret' | 'copy-replaced';
export class OwnCopyError extends Error {
  /** Текст для человека; у внутренних сбоев его нет. */
  readonly display?: HostText;
  constructor(readonly code: OwnCopyErrorCode, message: string | HostText) {
    super(typeof message === 'string' ? message : message.english);
    if (typeof message !== 'string') this.display = message;
    this.name = 'OwnCopyError';
  }
}

/** Запуск git; подменяется в тестах. Окружение передаётся целиком, ничего не наследуется. */
export type GitRunner = (args: string[], env: NodeJS.ProcessEnv) => Promise<Buffer>;
const exec = promisify(execFile);
const runGit: GitRunner = async (args, env) =>
  (await exec('git', args, { env, encoding: 'buffer', maxBuffer: 64 * 1024 * 1024 })).stdout;

export interface OwnCopy { gitDir: string; clonePath: string; base: string }

/**
 * Папка состояния запуска общей песочницы рядом с клоном и дом CLI в ней (задача 12.4). Создаёт её только запуск под
 * общей песочницей (`prepareOwnSandboxRun`), не `makeCopy`: у пути этапа 11 её нет; удаляется вместе с попыткой.
 */
export const STATE_DIR = 'state';
export const STATE_HOME_DIR = 'home';
/**
 * Строки секретов запуска (Р12): хост пишет их в папку попытки — вне копии и `state`, агенту не на запись — до старта CLI,
 * по одной на строку, `0600`. Перед публикацией ветки они ищутся в собранном дереве (`publishBranch`).
 */
export const OWN_SECRETS_FILE = 'own-secrets';
export type PublishResult = { status: 'published' | 'branch-exists'; branch: string; ref: string; commit: string };

function copyPaths(root: string, recordId: string, attempt: number) {
  const record = path.join(root, AGENT_COPIES_DIR, recordId);
  const attemptDir = path.join(record, String(attempt));
  return { gitDir: path.join(record, 'engine.git'), attemptDir, clonePath: path.join(attemptDir, 'clone') };
}
function checkIds(recordId: string, attempt: number) {
  if (!RECORD_ID.test(recordId)) throw new OwnCopyError('bad-input', `Invalid record id: ${JSON.stringify(recordId)}`);
  if (!Number.isSafeInteger(attempt) || attempt < 1) throw new OwnCopyError('bad-input', `Invalid attempt: ${attempt}`);
}
function checkObjectId(value: string, name: string) {
  if (!OBJECT_ID.test(value)) throw new OwnCopyError('bad-input', `Invalid ${name}: ${JSON.stringify(value)}`);
}

/**
 * Git хоста: частный HOME, без глобальной и системной настройки, без хуков, fsmonitor, подписи и фонового обслуживания
 * (`autonomous-engine.ts:240-248`). Подмодули не опрашиваются и не обходятся, транспорт `file` — только по прямому
 * вызову хоста, не из подмодулей. Переменные git родителя не наследуются: окружение собрано с нуля.
 */
function hostGit(gitDir: string, run: GitRunner) {
  const home = path.join(path.dirname(gitDir), 'git-home');
  return (args: string[], extra: NodeJS.ProcessEnv = {}) => run([
    '-c', `core.hooksPath=${path.join(home, 'empty-hooks')}`, '-c', 'core.fsmonitor=false', '-c', 'commit.gpgsign=false',
    '-c', 'gc.auto=0', '-c', 'maintenance.auto=false',
    '-c', 'diff.ignoreSubmodules=all', '-c', 'submodule.recurse=false', '-c', 'protocol.file.allow=user', ...args,
  ], {
    PATH: process.env.PATH ?? '/usr/bin:/bin', HOME: home, LC_ALL: 'C',
    GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null', GIT_TERMINAL_PROMPT: '0',
    GIT_AUTHOR_NAME: AUTHOR.name, GIT_AUTHOR_EMAIL: AUTHOR.email, GIT_COMMITTER_NAME: AUTHOR.name, GIT_COMMITTER_EMAIL: AUTHOR.email,
    ...extra,
  });
}
type HostGit = ReturnType<typeof hostGit>;
const text = (output: Buffer) => output.toString('utf8').trim();
const errnoCode = (error: unknown) => (error as NodeJS.ErrnoException).code;

async function exists(file: string): Promise<boolean> {
  try { await fs.lstat(file); return true; } catch (error) { if (errnoCode(error) === 'ENOENT') return false; throw error; }
}
/** Корень хранилища git, а не папка внутри него: копия и ветка относятся ко всему проекту. */
async function isProjectRoot(git: HostGit, projectPath: string): Promise<boolean> {
  try {
    const top = text(await git(['-C', projectPath, 'rev-parse', '--show-toplevel']));
    return await fs.realpath(top) === await fs.realpath(projectPath);
  } catch { return false; }
}
async function requireProjectRoot(git: HostGit, projectPath: string) {
  if (!await isProjectRoot(git, projectPath)) {
    throw new OwnCopyError('not-a-git-repository', hostText('ownCopyNotGit', { project: projectPath }));
  }
}

/**
 * Песочница проверяет путь, а не inode: файл копии с другой жёсткой ссылкой снаружи дал бы запись мимо неё
 * (`docs/audits/2026-12-11/own-copy-hardlink.md`). Свежий клон `--no-hardlinks` таких файлов не содержит.
 */
async function assertNoHardlinks(dir: string, top = dir): Promise<void> {
  for (const entry of await fs.readdir(dir, { withFileTypes: true })) {
    const file = path.join(dir, entry.name);
    const stat = await fs.lstat(file);
    if (stat.isDirectory()) await assertNoHardlinks(file, top);
    else if (stat.nlink > 1) {
      throw new OwnCopyError('hardlink', hostText('ownCopyHardlink', { links: stat.nlink, file: path.relative(top, file) }));
    }
  }
}

/** Read-only preflight shared by guest availability and copy creation. */
export async function checkCopySource(input: { projectPath: string; root: string }, run: GitRunner = runGit): Promise<string> {
  return copyBase(hostGit(path.join(input.root, AGENT_COPIES_DIR, 'preflight', 'engine.git'), run), input.projectPath);
}
async function copyBase(git: HostGit, projectPath: string, baseOverride?: string): Promise<string> {
  await requireProjectRoot(git, projectPath);
  let base: string;
  if (baseOverride !== undefined) {
    // Resume (G26) bases a new round on the published result commit instead of the moving HEAD.
    checkObjectId(baseOverride, 'base');
    try { base = text(await git(['-C', projectPath, 'rev-parse', '--verify', '--end-of-options', `${baseOverride}^{commit}`])); }
    catch { throw new OwnCopyError('no-commit', hostText('ownCopyNoCommit', { project: projectPath })); }
  } else {
    try { base = text(await git(['-C', projectPath, 'rev-parse', '--verify', '--end-of-options', 'HEAD^{commit}'])); }
    catch { throw new OwnCopyError('no-commit', hostText('ownCopyNoCommit', { project: projectPath })); }
  }
  if ((await git(['-C', projectPath, 'ls-tree', base, '--', TEMP_DIR])).length) {
    throw new OwnCopyError('reserved-path', hostText('ownCopyReserved', { path: TEMP_DIR }));
  }
  return base;
}

/** Голое `engine.git` с коммитом HEAD проекта и клон из него без жёстких ссылок, отсоединённый на этом коммите.
 * `base` фиксирует другой коммит проекта (публикация прошлого раунда) вместо HEAD. */
export async function makeCopy(
  input: { projectPath: string; root: string; recordId: string; attempt: number; base?: string }, run: GitRunner = runGit,
): Promise<OwnCopy> {
  checkIds(input.recordId, input.attempt);
  const { gitDir, attemptDir, clonePath } = copyPaths(input.root, input.recordId, input.attempt);
  const git = hostGit(gitDir, run);
  const base = await copyBase(git, input.projectPath, input.base);
  if (await exists(attemptDir)) throw new OwnCopyError('copy-exists', `The copy already exists: ${attemptDir}`);
  await fs.mkdir(path.dirname(gitDir), { recursive: true });
  if (!await exists(gitDir)) {
    const format = text(await git(['-C', input.projectPath, 'rev-parse', '--show-object-format']));
    await git(['init', '--quiet', '--bare', '--template=', `--object-format=${format}`, gitDir]);
  }
  // Клон берёт только refs/heads/* — база попытки лежит там; захваченные коммиты в engine.git без ссылок агенту не видны.
  await git([`--git-dir=${gitDir}`, 'fetch', '--quiet', '--no-tags', '--no-write-fetch-head', '--', input.projectPath, `+${base}:refs/heads/base-${input.attempt}`]);
  try {
    await fs.mkdir(attemptDir);
    await git(['clone', '--quiet', '--no-hardlinks', '--no-checkout', '--', gitDir, clonePath]);
    await git(['-C', clonePath, 'checkout', '--quiet', '--detach', base]);
    await assertNoHardlinks(clonePath);
    await fs.mkdir(path.join(clonePath, TEMP_DIR));
  } catch (error) {
    await removeCopy({ root: input.root, path: attemptDir }).catch(() => {});
    throw error;
  }
  return { gitDir, clonePath, base };
}

/** Итог захвата: коммит или `null` без изменений и число вложенных репозиториев агента, которые в коммит не вошли. */
export interface CaptureResult { commit: string | null; skippedRepositories: number }

const GITLINK = '160000';
/** Записи временного индекса (`ls-files --stage -z`: `<mode> <oid> <stage>\t<path>`). */
async function indexEntries(bare: (args: string[]) => Promise<Buffer>): Promise<Array<{ mode: string; oid: string; name: string }>> {
  return (await bare(['ls-files', '--stage', '-z'])).toString('utf8').split('\0').flatMap((line) => {
    const tab = line.indexOf('\t');
    const [mode, oid] = line.slice(0, tab).split(' ');
    return tab > 0 && mode !== undefined && oid !== undefined ? [{ mode, oid, name: line.slice(tab + 1) }] : [];
  });
}
const gitlinks = async (bare: (args: string[]) => Promise<Buffer>) => (await indexEntries(bare)).filter(entry => entry.mode === GITLINK);
/** Папки, в которых `base` что-то отслеживает (все предки путей индекса, кроме gitlink). */
const trackedFolders = (entries: ReadonlyArray<{ mode: string; name: string }>): Set<string> => {
  const folders = new Set<string>();
  for (const entry of entries) {
    if (entry.mode === GITLINK) continue;
    for (let cut = entry.name.lastIndexOf('/'); cut > 0; cut = entry.name.lastIndexOf('/', cut - 1)) folders.add(entry.name.slice(0, cut));
  }
  return folders;
};

/**
 * Папки копии с `<папка>/.git` (папка, gitfile или ссылка) — вложенные репозитории агента, их `add` не берёт: на
 * репозитории без коммита он падал бы целиком. `.git` ищется `lstat` самой ОС, без перехода по ссылкам; внутрь найденного
 * обход не идёт. Пропускаются `.git` корня (по inode), папки исключений захвата в корне и пути подмодулей `base` — их `add`
 * и так не видит. Папка, в которой `base` что-то отслеживает (`tracked`), не исключается: `add` обходит её как обычную
 * (`.git` в ней он не трогает), и правки агента в её файлах не теряются. Защиты на этом нет: репозиторий, появившийся
 * после обхода, только уронит `add` или станет gitlink-ом.
 */
async function nestedRepositories(top: string, skip: ReadonlySet<string>, tracked: ReadonlySet<string>): Promise<string[]> {
  const rootGit = await fs.lstat(path.join(top, '.git')).catch((error: unknown) => {
    if (errnoCode(error) === 'ENOENT') return null;
    throw error;
  });
  const found: string[] = [];
  const walk = async (dir: string, rel: string): Promise<void> => {
    for (const entry of await fs.readdir(dir, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue;
      const child = path.join(dir, entry.name);
      const name = rel === '' ? entry.name : `${rel}/${entry.name}`;
      if (rel === '' && (CAPTURE_EXCLUDED as readonly string[]).includes(entry.name)) continue;
      if (rel === '' && rootGit !== null) {
        const stat = await fs.lstat(child);
        if (stat.ino === rootGit.ino && stat.dev === rootGit.dev) continue;
      }
      if (skip.has(name)) continue;
      if (!tracked.has(name) && await exists(path.join(child, '.git'))) found.push(name);
      else await walk(child, name);
    }
  };
  await walk(top, '');
  return found;
}

/**
 * Коммит из рабочего дерева копии поверх `base` или `null`, если дерево не изменилось. Только `engine.git` и временный
 * индекс: конфигурация, хуки и фильтры из `.git` копии не читаются. Символическая ссылка берётся как ссылка.
 * С одной и той же `date` тот же tree даёт тот же коммит — захват можно повторить после сбоя.
 *
 * Подмодули не опрашиваются (Б1 проверки этапа 11): на gitlink в индексе `git add` спросил бы состояние у git в папке
 * подмодуля — с конфигурацией, которую туда положил агент, и её `filter.*.clean` исполнил бы хост. Поэтому все gitlink
 * `base` уходят из индекса до `add`, их пути исключены из него, а после `add` возвращаются как были: указатель подмодуля
 * агент не меняет. Вложенные репозитории агента, найденные до `add` (`nestedRepositories`), исключены из него; появившийся
 * позже `add` вносит gitlink-ом, только прочтя его HEAD, — такие gitlink убираются. И те и другие считаются в
 * `skippedRepositories`. Защиту держит снятие gitlink, а не обход: процесс агента, переживший остановку, создал бы `.git`
 * после обхода.
 */
/**
 * Корень копии и `state` в папке попытки — настоящие папки на своём месте (находка №2 проверки этапа 12): агент под
 * общей песочницей может переименовать корень (`mv clone state/x`) и поставить на его место ссылку наружу; тогда захват
 * (`GIT_WORK_TREE`) собрал бы в ветку файлы, которых агент прочесть не может. Проверка — `lstat` (не ссылка, папка) и
 * `realpath` (тот же путь в настоящей папке попытки); `state` может не быть (запуск этапа 11). Возвращает номера inode,
 * чтобы сверить их после захвата. Агент жив во время захвата, поэтому это сужает окно, а не закрывает его: подмену
 * корня запрещает и профиль песочницы.
 */
async function attemptRoots(clonePath: string): Promise<string> {
  if (path.basename(clonePath) !== 'clone') throw new OwnCopyError('bad-input', `Not a copy root: ${clonePath}`);
  const attempt = path.dirname(clonePath);
  const realAttempt = await fs.realpath(attempt);
  const marks: string[] = [];
  for (const name of ['clone', STATE_DIR]) {
    const root = path.join(attempt, name);
    let stat;
    try { stat = await fs.lstat(root); } catch (error) {
      if (errnoCode(error) === 'ENOENT' && name === STATE_DIR) { marks.push(`${name}:none`); continue; }
      if (errnoCode(error) === 'ENOENT') throw new OwnCopyError('copy-replaced', hostText('ownCopyGone', { name }));
      throw error;
    }
    if (stat.isSymbolicLink() || !stat.isDirectory() || await fs.realpath(root) !== path.join(realAttempt, name)) {
      throw new OwnCopyError('copy-replaced', hostText('ownCopyReplaced', { name }));
    }
    marks.push(`${name}:${stat.dev}:${stat.ino}`);
  }
  return marks.join(' ');
}

export async function captureCopy(
  input: { gitDir: string; clonePath: string; base: string; message: string; date?: Date }, run: GitRunner = runGit,
): Promise<CaptureResult> {
  checkObjectId(input.base, 'base');
  if (!input.message.trim()) throw new OwnCopyError('bad-input', 'The capture message is empty.');
  const roots = await attemptRoots(input.clonePath);
  const git = hostGit(input.gitDir, run);
  const index = path.join(path.dirname(input.gitDir), `capture-${randomUUID()}.index`);
  const env = { GIT_INDEX_FILE: index, GIT_WORK_TREE: input.clonePath };
  const bare = (args: string[], extra: NodeJS.ProcessEnv = {}) => git([`--git-dir=${input.gitDir}`, ...args], { ...env, ...extra });
  try {
    await bare(['read-tree', input.base]);
    const entries = await indexEntries(bare);
    const submodules = entries.filter(entry => entry.mode === GITLINK);
    const planted = await nestedRepositories(input.clonePath, new Set(submodules.map(link => link.name)), trackedFolders(entries));
    if (submodules.length > 0) await bare(['update-index', '--force-remove', '--', ...submodules.map(link => link.name)]);
    await bare(['add', '-A', '--', '.',
      ...CAPTURE_EXCLUDED.map(name => `:(exclude,top)${name}`), ...[...submodules.map(link => link.name), ...planted].map(name => `:(exclude,top,literal)${name}`)]);
    await bare(['rm', '-r', '--cached', '--ignore-unmatch', '-q', '--', TEMP_DIR]);
    const nested = await gitlinks(bare);
    if (nested.length > 0) await bare(['update-index', '--force-remove', '--', ...nested.map(link => link.name)]);
    if (submodules.length > 0) {
      await bare(['update-index', '--add', '--replace', ...submodules.flatMap(link => ['--cacheinfo', `${GITLINK},${link.oid},${link.name}`])]);
    }
    const skippedRepositories = planted.length + nested.length;
    // Подмена во время захвата: корни те же, что в начале, — иначе собранное не берётся.
    if (await attemptRoots(input.clonePath) !== roots) {
      throw new OwnCopyError('copy-replaced', hostText('ownCopyChanged'));
    }
    const tree = text(await bare(['write-tree']));
    if (tree === text(await bare(['rev-parse', '--verify', `${input.base}^{tree}`]))) return { commit: null, skippedRepositories };
    const date = input.date === undefined ? {} : { GIT_AUTHOR_DATE: input.date.toISOString(), GIT_COMMITTER_DATE: input.date.toISOString() };
    return { commit: text(await bare(['commit-tree', tree, '-p', input.base, '-m', input.message], date)), skippedRepositories };
  } finally {
    await fs.rm(index, { force: true });
    await fs.rm(`${index}.lock`, { force: true });
  }
}

/** Число файлов, которые коммит захвата меняет относительно `base` (строка ветки на карточке, задача 11.4): только `engine.git`. */
export async function changedFiles(input: { gitDir: string; base: string; commit: string }, run: GitRunner = runGit): Promise<number> {
  checkObjectId(input.base, 'base');
  checkObjectId(input.commit, 'commit');
  const git = hostGit(input.gitDir, run);
  const out = await git([`--git-dir=${input.gitDir}`, 'diff-tree', '-r', '-z', '--no-commit-id', '--name-only', '--no-renames', input.base, input.commit]);
  return out.toString('utf8').split('\0').filter(Boolean).length;
}

/**
 * Изменённые захватом файлы (base..commit), в которых есть хоть одна строка из файла секретов: в содержимом (`git grep -F
 * -f`, двоичные файлы — тоже), в имени и в цели символической ссылки. Файлы проекта, которых агент не менял, не ищутся:
 * секрет в них положил не этот запуск. Строки идут файлом, а не аргументами: в списке процессов их не видно. Файла нет или он пуст —
 * искать нечего. Файл секретов — только обычный файл без ссылок: его пишет хост в папку попытки, куда агенту писать нельзя.
 */
async function secretFiles(git: HostGit, gitDir: string, commit: string, secretsFile: string | undefined, required = false): Promise<string[]> {
  if (secretsFile === undefined) {
    if (required) throw new OwnCopyError('bad-input', 'The secrets file of this run is required.');
    return [];
  }
  let stat;
  try { stat = await fs.lstat(secretsFile); } catch (error) {
    if (errnoCode(error) === 'ENOENT') {
      if (required) throw new OwnCopyError('bad-input', 'The secrets file of this run is missing.');
      return [];
    }
    throw error;
  }
  if (!stat.isFile() || stat.nlink !== 1) throw new OwnCopyError('bad-input', 'The secrets file of this run is not a regular file.');
  const secrets = (await fs.readFile(secretsFile, 'utf8')).split('\n').filter(Boolean);
  if (secrets.length === 0) return [];
  // Изменения захвата относительно base (у коммита захвата один родитель): `:<mode> <mode> <sha> <sha> <status>\0<path>\0`.
  const raw = (await git([`--git-dir=${gitDir}`, 'diff-tree', '-r', '-z', '--no-renames', '--no-commit-id', '--diff-filter=d', `${commit}^`, commit]))
    .toString('utf8').split('\0');
  const hits = new Set<string>();
  const files: string[] = [];
  for (let i = 0; i + 1 < raw.length; i += 2) {
    const [, mode, , sha] = raw[i]!.slice(1).split(' ');
    const name = raw[i + 1]!;
    if (secrets.some(secret => name.includes(secret))) hits.add(name);
    if (mode === '120000') {
      // Цель символической ссылки — содержимое её объекта.
      const target = (await git([`--git-dir=${gitDir}`, 'cat-file', 'blob', sha!])).toString('utf8');
      if (secrets.some(secret => target.includes(secret))) hits.add(name);
    } else if (mode !== GITLINK) files.push(name);
  }
  // Содержимое изменённых файлов — `git grep` по коммиту, пачками путей (`:(literal)`, без разбора масок).
  for (let at = 0; at < files.length; at += SECRET_GREP_BATCH) {
    let out: Buffer;
    try {
      out = await git([`--git-dir=${gitDir}`, 'grep', '-l', '-z', '-F', '--no-textconv', '-f', secretsFile, commit, '--',
        ...files.slice(at, at + SECRET_GREP_BATCH).map(name => `:(literal)${name}`)]);
    } catch (error) {
      // Код 1 у `git grep` — совпадений нет.
      if ((error as { code?: unknown }).code === 1) continue;
      throw error;
    }
    const prefix = `${commit}:`;
    for (const name of out.toString('utf8').split('\0').filter(Boolean)) hits.add(name.startsWith(prefix) ? name.slice(prefix.length) : name);
  }
  // Путь идёт в причину на карточке: секрет из имени в нём не показывается.
  return [...hits].map(name => secrets.reduce((shown, secret) => shown.split(secret).join('<secret>'), name));
}

/**
 * Коммит приходит в проект под `refs/parley/agent-copies/<recordId>-<attempt>`, затем ветка создаётся только если её
 * нет (`update-ref` с нулевым старым значением). Без checkout: рабочее дерево и HEAD проекта не меняются. Ветка уже
 * есть и указывает на другой коммит — `branch-exists`, коммит остаётся под `refs/parley/…`.
 *
 * Перед этим — поиск секретов запуска (`secretsFile`, Р12): находка — отказ `secret` с путями файлов (без самих строк), и
 * коммит в проект не попадает. Это защита от случайной утечки, а не граница: закодированный или разрезанный токен её
 * пройдёт.
 */
/** Сколько путей идёт в один `git grep` поиска секретов: предел длины командной строки. */
const SECRET_GREP_BATCH = 200;

export async function publishBranch(
  input: { projectPath: string; gitDir: string; commit: string; branch: string; recordId: string; attempt: number; secretsFile?: string; requireSecretsFile?: boolean },
  run: GitRunner = runGit,
): Promise<PublishResult> {
  checkIds(input.recordId, input.attempt);
  checkObjectId(input.commit, 'commit');
  const git = hostGit(input.gitDir, run);
  const branchRef = `refs/heads/${input.branch}`;
  try {
    if (input.branch.startsWith('-')) throw new Error('leading dash');
    await git(['check-ref-format', branchRef]);
  } catch { throw new OwnCopyError('bad-input', `Invalid branch name: ${JSON.stringify(input.branch)}`); }
  await requireProjectRoot(git, input.projectPath);
  const leaked = await secretFiles(git, input.gitDir, input.commit, input.secretsFile, input.requireSecretsFile);
  if (leaked.length > 0) {
    const files = leaked.slice(0, 3).join(', ');
    throw new OwnCopyError('secret', leaked.length > 3 ? hostText('ownCopySecretMore', { files, more: leaked.length - 3 }) : hostText('ownCopySecret', { files }));
  }
  const ref = `refs/parley/agent-copies/${input.recordId}-${input.attempt}`;
  const project = (args: string[]) => git(['-C', input.projectPath, ...args]);
  await project(['fetch', '--quiet', '--no-tags', '--no-write-fetch-head', '--no-prune', '--no-recurse-submodules', '--', input.gitDir, `+${input.commit}:${ref}`]);
  const result = (status: PublishResult['status']): PublishResult => ({ status, branch: input.branch, ref, commit: input.commit });
  try {
    await project(['update-ref', branchRef, input.commit, '0'.repeat(input.commit.length)]);
    return result('published');
  } catch (error) {
    let current: string;
    try { current = text(await project(['rev-parse', '--verify', '--quiet', '--end-of-options', branchRef])); } catch { throw error; }
    return result(current === input.commit ? 'published' : 'branch-exists');
  }
}

/**
 * Удаляет копию или её часть строго внутри `<root>/agent-copies/`. Ни одна папка пути от `agent-copies` вниз не может
 * быть символической ссылкой; сам путь-ссылка удаляется как ссылка, внутренние ссылки `fs.rm` не обходит.
 */
export async function removeCopy(input: { root: string; path: string }): Promise<void> {
  const copies = path.resolve(input.root, AGENT_COPIES_DIR);
  const relative = path.relative(copies, path.resolve(input.path));
  const parts = relative.split(path.sep);
  if (!relative || path.isAbsolute(relative) || parts.includes('..')) {
    throw new OwnCopyError('outside-copies', `Refusing to remove ${input.path}: it is not inside ${copies}.`);
  }
  let current = copies;
  for (const part of ['', ...parts.slice(0, -1)]) {
    current = path.join(current, part);
    let stat;
    try { stat = await fs.lstat(current); } catch (error) { if (errnoCode(error) === 'ENOENT') return; throw error; }
    if (!stat.isDirectory()) throw new OwnCopyError('outside-copies', `Refusing to remove ${input.path}: ${current} is not a directory.`);
  }
  await fs.rm(path.join(current, parts.at(-1)!), { recursive: true, force: true });
}
