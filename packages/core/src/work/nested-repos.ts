/**
 * Вложенные git-копии в папке проекта, которая сама не репозиторий (план 2026-12-05, §4.1).
 *
 * Поиск — только чтение файловой системы, git не запускается: репозиторий внутри такой папки пишет
 * агент, и его конфигурация исполнила бы свои программы ещё до проверок (C1, спека 10.8).
 */

import type { Dirent } from 'node:fs';
import { lstat, readdir, readFile, realpath, stat } from 'node:fs/promises';
import path from 'node:path';
import { checkoutGitDir } from './worktree.js';

export interface NestedCheckout {
  /** Путь от папки проекта, разделитель `/`, без `/` в конце. */
  path: string;
  /** realpath каталога копии. */
  absPath: string;
  kind: 'repo' | 'worktree';
  /** Для worktree — `path` его основной копии, если она тоже внутри проекта; иначе null. */
  worktreeOf: string | null;
  /** realpath gitdir: у основной копии — её `.git`, у worktree — `<common>/worktrees/<имя>`. */
  gitDir: string;
  /** realpath общего `.git`. */
  commonDir: string;
}

export interface NestedDiscovery {
  checkouts: NestedCheckout[];
  /** `path` основной копии → сколько её worktree лежит вне папки проекта. */
  outside: Record<string, number>;
  /** Поиск остановлен пределом каталогов или копий. */
  truncated: boolean;
}

/** Копии ищутся в `проект/репо` и `проект/группа/репо`. */
export const NESTED_SCAN_DEPTH = 2;
export const NESTED_MAX_DIRS = 2000;
export const NESTED_MAX_CHECKOUTS = 64;

/** Поиск дошёл до предела каталогов или копий. */
class ScanLimit extends Error {}

const byPath = (a: NestedCheckout, b: NestedCheckout): number => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0);

/** Путь от `root` через `/`; `null` — сам `root` или вне него. */
function insideOf(root: string, dir: string): string | null {
  const relative = path.relative(root, dir);
  if (relative === '' || relative === '..' || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative)) {
    return null;
  }
  return relative.split(path.sep).join('/');
}

async function isFile(file: string): Promise<boolean> {
  return stat(file).then(
    (info) => info.isFile(),
    () => false,
  );
}

/** Копия в каталоге `absPath` (realpath) с записью `.git` вида `dotGit`; `null` — не копия. */
async function inspect(
  absPath: string,
  relative: string,
  dotGit: 'directory' | 'file',
): Promise<NestedCheckout | null> {
  const checkout = (kind: NestedCheckout['kind'], gitDir: string, commonDir: string): NestedCheckout => ({
    path: relative,
    absPath,
    kind,
    worktreeOf: null,
    gitDir,
    commonDir,
  });
  try {
    const entry = path.join(absPath, '.git');
    if (dotGit === 'directory') {
      const gitDir = await realpath(entry);
      return (await isFile(path.join(gitDir, 'HEAD'))) ? checkout('repo', gitDir, gitDir) : null;
    }
    const match = /^gitdir: ([^\r\n]+)\r?\n?$/.exec(await readFile(entry, 'utf8'));
    if (match?.[1] === undefined) return null;
    const gitDir = await realpath(path.resolve(absPath, match[1]));
    const common = await readFile(path.join(gitDir, 'commondir'), 'utf8').catch((error: NodeJS.ErrnoException) => {
      if (error.code === 'ENOENT') return null;
      throw error;
    });
    // Без `commondir` — репозиторий с вынесенным gitdir.
    if (common === null) {
      return (await isFile(path.join(gitDir, 'HEAD'))) ? checkout('repo', gitDir, gitDir) : null;
    }
    const commonDir = await realpath(path.resolve(gitDir, common.trim()));
    return (await checkoutGitDir(commonDir, absPath)) === gitDir ? checkout('worktree', gitDir, commonDir) : null;
  } catch {
    return null;
  }
}

/** Вид записи `.git` в каталоге; `null` — её нет или это не каталог и не файл. */
async function dotGitKind(dir: string): Promise<'directory' | 'file' | null> {
  try {
    const info = await lstat(path.join(dir, '.git'));
    return info.isDirectory() ? 'directory' : info.isFile() ? 'file' : null;
  } catch {
    return null;
  }
}

export async function discoverNestedCheckouts(projectPath: string): Promise<NestedDiscovery> {
  const root = await realpath(projectPath);
  /** По realpath каталога копии: найденное и обходом, и через `worktrees/*` входит один раз. */
  const found = new Map<string, NestedCheckout>();
  /** Общий `.git` основной копии → её `path`. */
  const mains = new Map<string, string>();
  const outside: Record<string, number> = {};
  let dirsRead = 0;
  let truncated = false;

  const list = async (dir: string): Promise<Dirent[]> => {
    if (dirsRead >= NESTED_MAX_DIRS) throw new ScanLimit();
    dirsRead += 1;
    return readdir(dir, { withFileTypes: true });
  };

  const add = (checkout: NestedCheckout): void => {
    if (found.has(checkout.absPath)) return;
    if (found.size >= NESTED_MAX_CHECKOUTS) throw new ScanLimit();
    found.set(checkout.absPath, checkout);
  };

  /** Связанные worktree основной копии — по `<commonDir>/worktrees/<имя>/gitdir`, как `git worktree list`, но без git. */
  const addLinked = async (main: NestedCheckout): Promise<void> => {
    if (mains.has(main.commonDir)) return;
    mains.set(main.commonDir, main.path);
    const registry = path.join(main.commonDir, 'worktrees');
    const entries = await list(registry).catch((error: unknown) => {
      if (error instanceof ScanLimit) throw error;
      return [];
    });
    for (const entry of entries.map((item) => item.name).sort()) {
      let absPath: string;
      try {
        const link = (await readFile(path.join(registry, entry, 'gitdir'), 'utf8')).trim();
        // Каталога нет («prunable») — realpath откажет.
        absPath = await realpath(path.dirname(path.resolve(registry, entry, link)));
      } catch {
        continue;
      }
      const relative = insideOf(root, absPath);
      if (relative === null) {
        if (absPath !== root) outside[main.path] = (outside[main.path] ?? 0) + 1;
        continue;
      }
      const gitDir = await checkoutGitDir(main.commonDir, absPath);
      // `gitDir === commonDir` — запись ведёт в саму основную копию, а не в worktree.
      if (gitDir === null || gitDir === main.commonDir) continue;
      add({ path: relative, absPath, kind: 'worktree', worktreeOf: null, gitDir, commonDir: main.commonDir });
    }
  };

  const walk = async (dir: string, prefix: string, depth: number): Promise<void> => {
    let entries: Dirent[];
    try {
      entries = await list(dir);
    } catch (error) {
      // Нечитаемый подкаталог пропускается; нечитаемый корень — отказ поиска.
      if (error instanceof ScanLimit || depth === 1) throw error;
      return;
    }
    const names = entries
      // `isDirectory` у символьной ссылки — false: поиск не уходит за пределы проекта.
      .filter((entry) => entry.isDirectory() && entry.name !== 'node_modules' && !entry.name.startsWith('.'))
      .map((entry) => entry.name)
      .sort();
    for (const name of names) {
      const child = path.join(dir, name);
      const relative = `${prefix}${name}`;
      const dotGit = await dotGitKind(child);
      // Внутрь кандидата поиск не идёт, даже если копией он не оказался.
      if (dotGit === null) {
        if (depth < NESTED_SCAN_DEPTH) await walk(child, `${relative}/`, depth + 1);
        continue;
      }
      const checkout = await inspect(child, relative, dotGit);
      if (checkout === null) continue;
      add(checkout);
      if (checkout.kind === 'repo') await addLinked(checkout);
    }
  };

  try {
    await walk(root, '', 1);
  } catch (error) {
    if (!(error instanceof ScanLimit)) throw error;
    truncated = true;
  }

  const all = [...found.values()]
    .map((checkout) => ({
      ...checkout,
      worktreeOf: checkout.kind === 'worktree' ? (mains.get(checkout.commonDir) ?? null) : null,
    }))
    .sort(byPath);
  // Основные копии по `path`, за каждой — её worktree; в конце worktree без основной копии в проекте.
  const checkouts = all
    .filter((checkout) => checkout.kind === 'repo')
    .flatMap((main) => [main, ...all.filter((checkout) => checkout.worktreeOf === main.path)]);
  checkouts.push(...all.filter((checkout) => checkout.kind === 'worktree' && checkout.worktreeOf === null));

  return { checkouts, outside, truncated };
}

/**
 * Одна копия по пути от проекта; не копия — null. Правила — буквально те же, что у поиска: путь
 * ищется среди найденного им, поэтому `..`, ссылки и каталоги глубже поиска копиями не станут.
 */
export async function resolveNestedCheckout(projectPath: string, relDir: string): Promise<NestedCheckout | null> {
  const { checkouts } = await discoverNestedCheckouts(projectPath);
  return checkouts.find((checkout) => checkout.path === relDir) ?? null;
}
