import { constants } from 'node:fs';
import { execFile } from 'node:child_process';
import {
  lstat,
  mkdir,
  open,
  readdir,
  readlink,
  realpath,
  symlink,
  writeFile,
} from 'node:fs/promises';
import path from 'node:path';
import { promisify } from 'node:util';
import type { GuestPreviewStatus } from '@parley/protocol';

export class PreviewFailure extends Error {
  constructor(
    readonly reason:
      | 'invalid_project'
      | 'no_dev_script'
      | 'dependencies_missing'
      | 'dependencies_unsafe'
      | 'unavailable'
      | 'port_in_use'
      | 'startup_failed'
      | 'cleanup_incomplete',
    readonly detail?: GuestPreviewStatus['detail'],
  ) {
    super(reason);
  }
}

const inside = (root: string, target: string) =>
  target === root || target.startsWith(`${root}${path.sep}`);
const exec = promisify(execFile);

/** Homebrew Node links to libraries outside its own formula. Allow those files, not all installed tools. */
export async function previewRuntimeFiles(node: string): Promise<string[]> {
  const found = new Set<string>();
  const aliases = new Set<string>();
  const inspect = async (file: string): Promise<void> => {
    const { stdout } = await exec('/usr/bin/otool', ['-L', file], {
      env: {},
      timeout: 5000,
      maxBuffer: 64 * 1024,
    });
    for (const line of stdout.split('\n').slice(1)) {
      const raw = /^\s+([^\n]+?) \(compatibility version/.exec(line)?.[1];
      if (!raw || raw.startsWith('/usr/lib/') || raw.startsWith('/System/Library/')) continue;
      let name = raw.startsWith('@loader_path/')
        ? path.join(path.dirname(file), raw.slice(13))
        : raw.startsWith('@executable_path/')
          ? path.join(path.dirname(node), raw.slice(17))
          : raw.startsWith('@rpath/')
            ? path.join(path.dirname(path.dirname(node)), 'lib', raw.slice(7))
            : raw;
      if (raw.startsWith('@rpath/')) {
        const nearby = path.join(path.dirname(file), raw.slice(7));
        if (await lstat(nearby).catch(() => null)) name = nearby;
      }
      if (!path.isAbsolute(name)) throw new PreviewFailure('unavailable');
      const resolved = await realpath(name);
      const alias = path.join(await realpath(path.dirname(name)), path.basename(name));
      if (
        ![
          '/opt/homebrew/Cellar',
          '/usr/local/Cellar',
          '/usr/local/lib',
          path.dirname(path.dirname(node)),
        ].some((root) => inside(root, resolved))
      )
        throw new PreviewFailure('unavailable');
      if (alias !== resolved) aliases.add(alias);
      if (found.has(resolved) || resolved === node) continue;
      if (found.size >= 128) throw new PreviewFailure('unavailable');
      found.add(resolved);
      await inspect(resolved);
    }
  };
  await inspect(node);
  return [...found, ...aliases];
}

/** Host only, after the owner's explicit choice. Rebase internal links; never expose the source tree. */
export async function copyPreviewDependencies(
  source: string,
  destination: string,
  current: () => void,
): Promise<void> {
  const sourceRoot = await realpath(source).catch(() => {
    throw new PreviewFailure('dependencies_missing', 'source_missing');
  });
  if (sourceRoot !== source || !(await lstat(source)).isDirectory())
    throw new PreviewFailure('dependencies_unsafe', 'external_link');
  let bytes = 0;
  let entries = 0;
  const copy = async (relative: string): Promise<void> => {
    current();
    if (++entries > 100_000) throw new PreviewFailure('dependencies_unsafe', 'size_limit');
    const from = path.join(sourceRoot, relative);
    const to = path.join(destination, relative);
    if (!inside(sourceRoot, await realpath(from)))
      throw new PreviewFailure('dependencies_unsafe', 'external_link');
    const stat = await lstat(from);
    if (stat.isFile() && stat.nlink !== 1)
      throw new PreviewFailure('dependencies_unsafe', 'hard_link');
    if (stat.isFile() && stat.size > 64 * 1024 * 1024)
      throw new PreviewFailure('dependencies_unsafe', 'size_limit');
    if (stat.isSymbolicLink()) {
      const target = await realpath(from);
      if (!inside(sourceRoot, target))
        throw new PreviewFailure('dependencies_unsafe', 'external_link');
      await symlink(
        path.relative(path.dirname(to), path.join(destination, path.relative(sourceRoot, target))),
        to,
      );
    } else if (stat.isDirectory()) {
      if (relative === path.join('puppeteer', '.local-chromium')) return;
      await mkdir(to, { mode: 0o700 });
      for (const name of await readdir(from)) {
        if (/^(?:\.env(?:\..*)?|\.npmrc|\.netrc|\.git|\.git-credentials)$/.test(name))
          throw new PreviewFailure('dependencies_unsafe', 'secret_configuration');
        await copy(path.join(relative, name));
      }
    } else if (stat.isFile() && stat.nlink === 1 && stat.size <= 64 * 1024 * 1024) {
      bytes += stat.size;
      if (bytes > 2 * 1024 * 1024 * 1024)
        throw new PreviewFailure('dependencies_unsafe', 'size_limit');
      const handle = await open(from, constants.O_RDONLY | constants.O_NOFOLLOW);
      try {
        const opened = await handle.stat();
        if (
          !opened.isFile() ||
          opened.ino !== stat.ino ||
          opened.dev !== stat.dev ||
          opened.nlink !== 1 ||
          opened.size !== stat.size
        )
          throw new PreviewFailure('dependencies_unsafe', 'changed');
        const data = await handle.readFile();
        const after = await handle.stat();
        current();
        if (
          data.length !== stat.size ||
          after.size !== opened.size ||
          after.mtimeMs !== opened.mtimeMs ||
          after.ctimeMs !== opened.ctimeMs
        )
          throw new PreviewFailure('dependencies_unsafe', 'changed');
        await writeFile(to, data, { flag: 'wx', mode: stat.mode & 0o777 });
      } finally {
        await handle.close();
      }
    } else throw new PreviewFailure('dependencies_unsafe', 'unreadable');
  };
  try {
    await copy('');
  } catch (error) {
    if (error instanceof PreviewFailure) throw error;
    throw new PreviewFailure('dependencies_unsafe', 'unreadable');
  }
}

export async function readPreviewPackage(
  clone: string,
): Promise<{ script: string; needsDependencies: boolean }> {
  const file = await open(
    path.join(clone, 'package.json'),
    constants.O_RDONLY | constants.O_NOFOLLOW,
  ).catch(() => {
    throw new PreviewFailure('invalid_project');
  });
  try {
    const stat = await file.stat();
    if (!stat.isFile() || stat.nlink !== 1 || stat.size > 1024 * 1024)
      throw new PreviewFailure('invalid_project');
    const pkg = JSON.parse(await file.readFile('utf8')) as {
      scripts?: { dev?: unknown };
      dependencies?: object;
      devDependencies?: object;
      optionalDependencies?: object;
    };
    if (typeof pkg.scripts?.dev !== 'string' || !pkg.scripts.dev.trim())
      throw new PreviewFailure('no_dev_script');
    return {
      script: pkg.scripts.dev,
      needsDependencies: [pkg.dependencies, pkg.devDependencies, pkg.optionalDependencies].some(
        (value) => value && Object.keys(value).length > 0,
      ),
    };
  } catch (error) {
    if (error instanceof PreviewFailure) throw error;
    throw new PreviewFailure('invalid_project');
  } finally {
    await file.close();
  }
}

export async function isPreviewDependencyLink(link: string, target: string): Promise<boolean> {
  const stat = await lstat(link).catch((error) => {
    if (error.code !== 'ENOENT') throw error;
    return null;
  });
  return (
    stat === null ||
    (stat.isSymbolicLink() && path.resolve(path.dirname(link), await readlink(link)) === target)
  );
}
