import { execFileSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, realpath, rename, rm, symlink, unlink, utimes, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { Worker } from 'node:worker_threads';
import { STATE_DIRS } from '@parley/core';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { FileRoot, GrepQuery } from '../../shared/files-types.js';
import { rootKey, workKey } from '../../shared/work-keys.js';
import { createRootsRegistry } from '../roots.js';
import {
  createGitApi,
  createGitRunner,
  createGrepParser,
  gitCommitFiles,
  gitRootOf,
  GREP_LINE_BYTES,
  GREP_TOTAL_BYTES,
  isProjectWorktree,
  isSafeRev,
  NESTED_GIT_ENV,
  parseGitStatus,
  parseLsFiles,
  probePcre,
  runGrepWorker,
  walkFiles,
  type GitRunner,
} from './git-api.js';

/** Воркер из исходника: Node 22 снимает типы сам, в сборке его создаёт `?nodeWorker`. */
const spawnWorker = (): Worker => new Worker(new URL('./grep-worker.ts', import.meta.url));

const ROOT: FileRoot = { workKey: '/p w-1', spec: { kind: 'project' } };
const Q = (text: string, extra: Partial<GrepQuery> = {}): GrepQuery => ({
  text,
  caseSensitive: true,
  wholeWord: false,
  regex: false,
  ...extra,
});

let dir = '';

beforeEach(async () => {
  dir = await realpath(await mkdtemp(path.join(tmpdir(), 'parley-gitapi-')));
});

afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

function git(cwd: string, ...args: string[]): string {
  return execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
}

async function initRepo(repo: string): Promise<void> {
  await mkdir(repo, { recursive: true });
  git(repo, 'init', '-q', '-b', 'main');
  git(repo, 'config', 'user.email', 't@example.com');
  git(repo, 'config', 'user.name', 't');
  git(repo, 'config', 'commit.gpgsign', 'false');
}

function commitAll(repo: string, message = 'c'): string {
  git(repo, 'add', '-A');
  git(repo, 'commit', '-q', '-m', message);
  return git(repo, 'rev-parse', 'HEAD').trim();
}

function api(rootPath: string, runner: GitRunner = createGitRunner(process.env), extra: Partial<Parameters<typeof createGitApi>[0]> = {}) {
  const roots = { rootPath: async () => rootPath, resolve: async (_root: FileRoot, rel: string) => path.join(rootPath, rel) };
  return createGitApi({ git: runner, roots, spawnWorker, ...extra });
}

async function codeOf(promise: Promise<unknown>): Promise<string> {
  try {
    await promise;
  } catch (error) {
    const code = (error as { code?: unknown }).code;
    return typeof code === 'string' ? code : 'failed';
  }
  return 'resolved';
}

describe('isSafeRev', () => {
  it('HEAD и 7–40 hex с ^ на конце; прочее — нет', () => {
    for (const rev of ['HEAD', 'abcdef0', 'abcdef0^', 'a'.repeat(40), `${'0'.repeat(40)}^`]) expect(isSafeRev(rev)).toBe(true);
    for (const rev of ['', 'head', 'abcdef', 'a'.repeat(41), '--output=/tmp/x', 'HEAD;rm', 'ABCDEF0', 'main', 'HEAD~1', 'abcdef0^^'])
      expect(isSafeRev(rev)).toBe(false);
  });
});

describe('gitRootOf', () => {
  it('корень репозитория — prefix пустой, подкаталог — sub/, не git — null; кэш на корень', async () => {
    await initRepo(dir);
    await mkdir(path.join(dir, 'sub'));
    const runner = createGitRunner(process.env);
    const spy = vi.spyOn(runner, 'run');
    expect(await gitRootOf(runner, dir)).toEqual({ prefix: '' });
    expect(await gitRootOf(runner, path.join(dir, 'sub'))).toEqual({ prefix: 'sub/' });
    await mkdir(path.join(dir, 'папка й'));
    expect(await gitRootOf(runner, path.join(dir, 'папка й'))).toEqual({ prefix: 'папка й/' });
    expect(await gitRootOf(runner, dir)).toEqual({ prefix: '' });
    expect(spy).toHaveBeenCalledTimes(3);
    const plain = await realpath(await mkdtemp(path.join(tmpdir(), 'parley-plain-')));
    try {
      expect(await gitRootOf(runner, plain)).toBeNull();
    } finally {
      await rm(plain, { recursive: true, force: true });
    }
  });
});

describe('lsFiles и parseLsFiles (тест 2)', () => {
  it('отслеживаемый и новый неигнорируемый есть; игнорируемого и каталога состояния (.parley/, прежний .harnas/) нет', async () => {
    await initRepo(dir);
    await writeFile(path.join(dir, '.gitignore'), '*.log\n');
    await writeFile(path.join(dir, 'tracked.ts'), 'x');
    commitAll(dir);
    await writeFile(path.join(dir, 'new.ts'), 'y');
    await writeFile(path.join(dir, 'debug.log'), 'z');
    for (const stateName of STATE_DIRS) {
      await mkdir(path.join(dir, stateName, 'works', 'w'), { recursive: true });
      await writeFile(path.join(dir, stateName, 'works', 'w', 'map.json'), '{}');
    }
    const files = await api(dir).lsFiles(ROOT);
    expect(files.paths.sort()).toEqual(['.gitignore', 'new.ts', 'tracked.ts']);
    expect(files.truncated).toBe(false);
  });

  it('parseLsFiles: -z, кириллица и пробелы как есть', () => {
    expect(parseLsFiles(Buffer.from('a b.ts\0папка/файл.md\0'))).toEqual(['a b.ts', 'папка/файл.md']);
    expect(parseLsFiles(Buffer.alloc(0))).toEqual([]);
  });

  it('не-git корень — обход без node_modules и каталога состояния (.parley, .harnas)', async () => {
    await mkdir(path.join(dir, 'node_modules', 'x'), { recursive: true });
    await writeFile(path.join(dir, 'node_modules', 'x', 'i.js'), '');
    for (const stateName of STATE_DIRS) {
      await mkdir(path.join(dir, stateName), { recursive: true });
      await writeFile(path.join(dir, stateName, 'log'), '');
    }
    await mkdir(path.join(dir, 'src'));
    await writeFile(path.join(dir, 'src', 'a.ts'), '');
    await writeFile(path.join(dir, 'b.md'), '');
    expect(await api(dir).lsFiles(ROOT)).toEqual({ paths: expect.arrayContaining(['b.md', 'src/a.ts']), truncated: false });
    expect((await api(dir).lsFiles(ROOT)).paths).toHaveLength(2);
  });
});

describe('grep (тесты 3 и 4)', () => {
  beforeEach(async () => {
    await initRepo(dir);
    await writeFile(path.join(dir, 'a.txt'), 'Foo bar\nfoo\nfoobar baz\n');
    await writeFile(path.join(dir, 'b.txt'), 'nothing here\n');
    commitAll(dir);
  });

  it('регистр, слово, регулярка; ranges стоят на совпадениях', async () => {
    const a = api(dir);
    const exact = await a.grep(ROOT, Q('foo'), 's1');
    expect(exact.truncated).toBe(false);
    expect(exact.files).toEqual([
      {
        path: 'a.txt',
        hits: [
          { line: 2, column: 1, text: 'foo', ranges: [[0, 3]] },
          { line: 3, column: 1, text: 'foobar baz', ranges: [[0, 3]] },
        ],
      },
    ]);
    const nocase = await a.grep(ROOT, Q('foo', { caseSensitive: false }), 's2');
    expect(nocase.files[0]?.hits.map((h) => h.line)).toEqual([1, 2, 3]);
    expect(nocase.files[0]?.hits[0]?.ranges).toEqual([[0, 3]]);
    const word = await a.grep(ROOT, Q('foo', { wholeWord: true }), 's3');
    expect(word.files[0]?.hits.map((h) => h.line)).toEqual([2]);
    const regex = await a.grep(ROOT, Q('ba[rz]', { regex: true }), 's4');
    expect(regex.files[0]?.hits).toEqual([
      { line: 1, column: 5, text: 'Foo bar', ranges: [[4, 7]] },
      { line: 3, column: 4, text: 'foobar baz', ranges: [[3, 6], [7, 10]] },
    ]);
  });

  it('3000 совпадений → 2000 и truncated', async () => {
    await writeFile(path.join(dir, 'many.txt'), 'hit\n'.repeat(3000));
    const result = await api(dir).grep(ROOT, Q('hit'), 's');
    expect(result.truncated).toBe(true);
    expect(result.files.reduce((n, f) => n + f.hits.length, 0)).toBe(2000);
  });

  it('новый неотслеживаемый файл находится (--untracked); каталог состояния (.parley/, .harnas/) — нет', async () => {
    await writeFile(path.join(dir, 'fresh.txt'), 'needle\n');
    for (const stateName of STATE_DIRS) {
      await mkdir(path.join(dir, stateName));
      await writeFile(path.join(dir, stateName, 'log'), 'needle\n');
    }
    const result = await api(dir).grep(ROOT, Q('needle'), 's');
    expect(result.files.map((f) => f.path)).toEqual(['fresh.txt']);
  });

  it('-f/etc/hosts и --open-files-in-pager=x ищутся как текст (тест 4)', async () => {
    await writeFile(path.join(dir, 'c.txt'), 'use -f/etc/hosts here\nlocalhost\nopt --open-files-in-pager=x\n');
    const runner = createGitRunner(process.env);
    const spy = vi.spyOn(runner, 'run');
    const a = api(dir, runner);
    const f = await a.grep(ROOT, Q('-f/etc/hosts'), 's1');
    expect(f.files).toEqual([{ path: 'c.txt', hits: [{ line: 1, column: 5, text: 'use -f/etc/hosts here', ranges: [[4, 16]] }] }]);
    const pager = await a.grep(ROOT, Q('--open-files-in-pager=x'), 's2');
    expect(pager.files).toEqual([
      { path: 'c.txt', hits: [{ line: 3, column: 5, text: 'opt --open-files-in-pager=x', ranges: [[4, 27]] }] },
    ]);
    // Запрос — только сразу после -e.
    for (const [args] of spy.mock.calls.filter(([args]) => args.includes('grep'))) {
      const at = args.indexOf('-e');
      expect(at).toBeGreaterThan(0);
      expect(['-f/etc/hosts', '--open-files-in-pager=x']).toContain(args[at + 1]);
      expect(args.filter((arg) => arg === '-f/etc/hosts' || arg === '--open-files-in-pager=x')).toHaveLength(1);
    }
  });

  it('чтения git — с --no-optional-locks и -c diff.autoRefreshIndex=false', async () => {
    const runner = createGitRunner(process.env);
    const spy = vi.spyOn(runner, 'run');
    const a = api(dir, runner);
    await a.grep(ROOT, Q('foo'), 's');
    await a.gitStatus(ROOT);
    await a.lsFiles(ROOT);
    // rev-parse и список фильтров (`filterOverrides`, fix-final-a) — не чтения файлов.
    const calls = spy.mock.calls.map(([args]) => args).filter((args) => !args.includes('rev-parse') && !args.includes('config'));
    expect(calls).toHaveLength(3);
    for (const args of calls) expect(args.slice(0, 3)).toEqual(['--no-optional-locks', '-c', 'diff.autoRefreshIndex=false']);
  });
});

describe('createGrepParser', () => {
  it('кусками, с разрывом записи посреди; ranges пустые', () => {
    const parser = createGrepParser({ hits: 2000, files: 200 });
    const out = Buffer.from('a.ts\x001\x001\x00one\nпапка/б.ts\x0012\x002\x00two\n');
    expect(parser.push(out.subarray(0, 7))).toBe(true);
    expect(parser.push(out.subarray(7))).toBe(true);
    expect(parser.result()).toEqual({
      files: [
        { path: 'a.ts', hits: [{ line: 1, column: 1, text: 'one', ranges: [], at: 0 }] },
        { path: 'папка/б.ts', hits: [{ line: 12, column: 2, text: 'two', ranges: [], at: 1 }] },
      ],
      truncated: false,
    });
  });

  // Ревью fix-7.4, Minor 3 (fix-lane-post, п. 5): кусок stdout может кончиться где угодно — внутри
  // заголовка из трёх NUL, внутри многобайтового символа пути или текста, на самом \n.
  it('разрез записи в любой точке (один и два разреза) — тот же ответ, что целиком', () => {
    const out = Buffer.from('пап/😀.ts\x003\x0013\x00ab😀вгдNеё😀жз\nб.ts\x0012\x001\x00Ж\n');
    for (const lineBytes of [undefined, 11]) {
      const make = () => createGrepParser({ hits: 2000, files: 200, ...(lineBytes === undefined ? {} : { lineBytes }) });
      const whole = make();
      whole.push(out);
      const expected = whole.result();
      expect(expected.files.map((f) => f.path)).toEqual(['пап/😀.ts', 'б.ts']);
      // Совпадение «N» — байт 13 строки (git, с 1): до него 7 единиц UTF-16 — колонка 8.
      expect(expected.files[0]?.hits[0]?.column).toBe(8);
      expect(expected.files[0]?.hits[0]?.text.slice(expected.files[0]?.hits[0]?.at)).toMatch(/^N/);
      for (let a = 1; a < out.length; a++) {
        for (let b = a; b < out.length; b++) {
          const parser = make();
          parser.push(out.subarray(0, a));
          parser.push(out.subarray(a, b));
          parser.push(out.subarray(b));
          expect(parser.result(), `lineBytes ${lineBytes}, разрезы ${a} и ${b}`).toEqual(expected);
        }
      }
    }
  });

  it('предел файлов: 201-й файл — false и truncated', () => {
    const parser = createGrepParser({ hits: 2000, files: 200 });
    const lines = Array.from({ length: 201 }, (_, i) => `f${i}\x001\x001\x00x\n`).join('');
    expect(parser.push(Buffer.from(lines))).toBe(false);
    expect(parser.result().files).toHaveLength(200);
    expect(parser.result().truncated).toBe(true);
  });

  it('строка 5 МБ кусками по 64 КБ → текст попадания ровно 64 КБ, следующая запись цела', () => {
    expect(GREP_LINE_BYTES).toBe(64 * 1024);
    const parser = createGrepParser({ hits: 2000, files: 200 });
    const out = Buffer.concat([
      Buffer.from('min.js\x002\x001\x00'),
      Buffer.alloc(5 * 1024 * 1024, 'x'),
      Buffer.from('\nb.ts\x007\x001\x00y\n'),
    ]);
    for (let at = 0; at < out.length; at += 64 * 1024) expect(parser.push(out.subarray(at, at + 64 * 1024))).toBe(true);
    const { files, truncated } = parser.result();
    expect(truncated).toBe(false);
    expect(files.map((f) => f.path)).toEqual(['min.js', 'b.ts']);
    expect(files[0]?.hits[0]?.line).toBe(2);
    expect(Buffer.byteLength(files[0]?.hits[0]?.text ?? '')).toBe(GREP_LINE_BYTES);
    expect(files[1]?.hits[0]?.text).toBe('y');
  });

  it('--column: строка 5 МБ кусками по 64 КБ, совпадение на 3 МБ → окно 64 КБ вокруг него, at и колонка (раунд fix-7.4, п. 2)', () => {
    const parser = createGrepParser({ hits: 2000, files: 200 });
    const m = 3 * 1024 * 1024;
    const out = Buffer.concat([
      Buffer.from(`min.js\x002\x00${m + 1}\x00`),
      Buffer.alloc(m, 'x'),
      Buffer.from('NEEDLE'),
      Buffer.alloc(2 * 1024 * 1024, 'y'),
      Buffer.from('\nb.ts\x007\x001\x00y\n'),
    ]);
    for (let at = 0; at < out.length; at += 64 * 1024) expect(parser.push(out.subarray(at, at + 64 * 1024))).toBe(true);
    const [first, second] = parser.result().files;
    const hit = first?.hits[0];
    expect(Buffer.byteLength(hit?.text ?? '')).toBe(GREP_LINE_BYTES);
    expect(hit?.text.slice(hit.at, hit.at + 6)).toBe('NEEDLE');
    expect(hit?.column).toBe(m + 1);
    expect(second?.hits[0]).toEqual({ line: 7, column: 1, text: 'y', ranges: [], at: 0 });
  });

  it('--column: окно не режет символ UTF-8, колонка и at — в UTF-16 (раунд fix-7.4, п. 2)', () => {
    // «😀» — 4 байта; совпадение «N» на байте 40, окно 11 байт: края 35 и 46 — посреди эмодзи.
    const parser = createGrepParser({ hits: 2000, files: 200, lineBytes: 11 });
    parser.push(Buffer.from(`a\x001\x0041\x00${'😀'.repeat(10)}N${'😀'.repeat(10)}\n`));
    expect(parser.result().files[0]?.hits[0]).toEqual({ line: 1, column: 21, text: '😀N😀', ranges: [], at: 2 });
  });

  it('--column: короткая строка — вся, даже если совпадение дальше половины окна (раунд fix-7.4, п. 2)', () => {
    const parser = createGrepParser({ hits: 2000, files: 200, lineBytes: 10 });
    parser.push(Buffer.from('a\x001\x009\x00abcdefghXY\n'));
    expect(parser.result().files[0]?.hits[0]).toEqual({ line: 1, column: 9, text: 'abcdefghXY', ranges: [], at: 8 });
  });

  it('много длинных строк → остановка по 32 МБ сырого текста и truncated', () => {
    expect(GREP_TOTAL_BYTES).toBe(32 * 1024 * 1024);
    const parser = createGrepParser({ hits: 2000, files: 200 });
    const line = Buffer.alloc(1024 * 1024, 'x');
    let pushed = 0;
    let stoppedAt = -1;
    for (let i = 0; i < 40; i++) {
      const record = Buffer.concat([Buffer.from(`f${i}\x001\x001\x00`), line, Buffer.from('\n')]);
      pushed += record.length;
      if (!parser.push(record)) {
        stoppedAt = pushed;
        break;
      }
    }
    expect(stoppedAt).toBeGreaterThan(GREP_TOTAL_BYTES);
    expect(stoppedAt).toBeLessThan(GREP_TOTAL_BYTES + 2 * 1024 * 1024);
    expect(parser.push(Buffer.from('late\x001\x001\x00x\n'))).toBe(false);
    const { files, truncated } = parser.result();
    expect(truncated).toBe(true);
    // Целиком в 32 МБ вошла 31 запись по 1 МБ с заголовком; начатая 32-я отброшена.
    expect(files).toHaveLength(31);
    for (const file of files) expect(Buffer.byteLength(file.hits[0]?.text ?? '')).toBe(GREP_LINE_BYTES);
  });
});

describe('поиск без git (тест 5)', () => {
  it('(a+)+$ по 100 000 a с b: cancel → ответ меньше секунды, таймер вызова вовремя', async () => {
    await writeFile(path.join(dir, 'evil.txt'), `${'a'.repeat(100_000)}b\n`);
    const a = api(dir);
    const started = Date.now();
    const pending = a.grep(ROOT, Q('(a+)+$', { regex: true }), 'evil');
    // Таймер потока вызова срабатывает вовремя: регулярка не в нём.
    const lag = await new Promise<number>((resolve) => {
      const planned = Date.now();
      setTimeout(() => resolve(Date.now() - planned), 200);
    });
    expect(lag).toBeLessThan(400);
    await a.cancel('evil');
    const result = await pending;
    expect(Date.now() - started).toBeLessThan(1000 + 200);
    expect(result.truncated).toBe(true);
  });

  it('без cancel — ответ по пределу времени с truncated', async () => {
    await writeFile(path.join(dir, 'ok.txt'), 'aaa\n');
    await writeFile(path.join(dir, 'zz-evil.txt'), `${'a'.repeat(100_000)}b\n`);
    const started = Date.now();
    const result = await api(dir, createGitRunner(process.env), { grepTimeoutMs: 500 }).grep(ROOT, Q('(a+)+$', { regex: true }), 's');
    expect(Date.now() - started).toBeLessThan(2000);
    expect(result.truncated).toBe(true);
  });

  it('runGrepWorker: walk — только совпадения, двоичные и большие пропущены', async () => {
    await writeFile(path.join(dir, 'a.txt'), 'x needle y needle\nno\n');
    await writeFile(path.join(dir, 'bin.dat'), Buffer.from([110, 101, 101, 100, 108, 101, 0, 1]));
    const result = await runGrepWorker(
      { kind: 'walk', query: Q('needle'), rootPath: dir, paths: ['a.txt', 'bin.dat', 'missing.txt'] },
      { signal: new AbortController().signal, timeoutMs: 10_000, spawn: spawnWorker },
    );
    expect(result).toEqual({
      files: [{ path: 'a.txt', hits: [{ line: 1, column: 3, text: 'x needle y needle', ranges: [[2, 8], [11, 17]] }] }],
      truncated: false,
    });
  });
});

describe('gitShow (тесты 6 и 12)', () => {
  let head = '';
  let rootCommit = '';

  beforeEach(async () => {
    await initRepo(dir);
    await mkdir(path.join(dir, 'sub'));
    await writeFile(path.join(dir, 'a.ts'), 'top\n');
    await writeFile(path.join(dir, 'sub', 'a.ts'), 'in sub\n');
    rootCommit = commitAll(dir, 'first');
    await writeFile(path.join(dir, 'gone.ts'), 'was here\n');
    head = commitAll(dir, 'second');
  });

  it('файла нет в ревизии → null; блоб больше maxBytes → files:too-large', async () => {
    const a = api(dir, createGitRunner(process.env), { showMaxBytes: 5 });
    expect(await a.gitShow(ROOT, 'HEAD', 'nope.ts')).toBeNull();
    expect(await codeOf(a.gitShow(ROOT, 'HEAD', 'gone.ts'))).toBe('files:too-large');
    expect(await a.gitShow(ROOT, 'HEAD', 'a.ts')).toMatchObject({ text: 'top\n', binary: false, utf8: true, readOnlyReason: null });
  });

  it('D: файла на диске нет — текст из ревизии', async () => {
    await unlink(path.join(dir, 'gone.ts'));
    expect((await api(dir).gitShow(ROOT, head.slice(0, 7), 'gone.ts'))?.text).toBe('was here\n');
  });

  it('rev --output=/tmp/x и HEAD;rm → bad_request, файл не создан', async () => {
    const out = path.join(dir, 'x-out');
    const runner = createGitRunner(process.env);
    const spy = vi.spyOn(runner, 'run');
    const a = api(dir, runner);
    expect(await codeOf(a.gitShow(ROOT, `--output=${out}`, 'a.ts'))).toBe('bad_request');
    expect(await codeOf(a.gitShow(ROOT, 'HEAD;rm', 'a.ts'))).toBe('bad_request');
    expect(existsSync(out)).toBe(false);
    expect(spy).not.toHaveBeenCalled();
  });

  it('путь лексически: абсолютный, .., NUL → bad_request', async () => {
    const a = api(dir);
    for (const p of ['/etc/hosts', '../x', 'a/../../x', 'a\0b', '']) expect(await codeOf(a.gitShow(ROOT, 'HEAD', p))).toBe('bad_request');
  });

  it('<корневой коммит>^ → null', async () => {
    expect(await api(dir).gitShow(ROOT, `${rootCommit}^`, 'a.ts')).toBeNull();
  });

  it('папка проекта — подкаталог: HEAD и a.ts дают файл этой папки', async () => {
    expect((await api(path.join(dir, 'sub')).gitShow(ROOT, 'HEAD', 'a.ts'))?.text).toBe('in sub\n');
  });
});

describe('gitStatus (тесты 7 и 8)', () => {
  it('M, U у файла в новой папке, D, R на новом пути, конфликт UU → M', async () => {
    await initRepo(dir);
    await writeFile(path.join(dir, 'mod.ts'), '1\n');
    await writeFile(path.join(dir, 'del.ts'), 'd\n');
    await writeFile(path.join(dir, 'old.ts'), 'rename me please, long enough\n');
    await writeFile(path.join(dir, 'conf.ts'), 'base\n');
    commitAll(dir);
    git(dir, 'checkout', '-q', '-b', 'other');
    await writeFile(path.join(dir, 'conf.ts'), 'other\n');
    commitAll(dir);
    git(dir, 'checkout', '-q', 'main');
    await writeFile(path.join(dir, 'conf.ts'), 'mine\n');
    commitAll(dir);
    try {
      git(dir, 'merge', '-q', 'other');
    } catch {
      // Конфликт и нужен.
    }
    await writeFile(path.join(dir, 'mod.ts'), '2\n');
    await unlink(path.join(dir, 'del.ts'));
    git(dir, 'mv', 'old.ts', 'new.ts');
    await mkdir(path.join(dir, 'fresh'));
    await writeFile(path.join(dir, 'fresh', 'n.ts'), 'n\n');
    expect(await api(dir).gitStatus(ROOT)).toEqual({ 'mod.ts': 'M', 'del.ts': 'D', 'new.ts': 'R', 'conf.ts': 'M', 'fresh/n.ts': 'U' });
  });

  it('корень — подкаталог sub/: пути от sub, top.txt вне корня нет', async () => {
    await initRepo(dir);
    await mkdir(path.join(dir, 'sub'));
    await writeFile(path.join(dir, 'top.txt'), '1\n');
    await writeFile(path.join(dir, 'sub', 'a.txt'), '1\n');
    commitAll(dir);
    await writeFile(path.join(dir, 'top.txt'), '2\n');
    await writeFile(path.join(dir, 'sub', 'a.txt'), '2\n');
    for (const stateName of STATE_DIRS) {
      await mkdir(path.join(dir, 'sub', stateName));
      await writeFile(path.join(dir, 'sub', stateName, 'log'), 'x');
    }
    expect(await api(path.join(dir, 'sub')).gitStatus(ROOT)).toEqual({ 'a.txt': 'M' });
  });

  it('parseGitStatus: таблица XY, старый путь R и C пропускается, вне prefix — нет', () => {
    const out = Buffer.from(
      ['?? sub/u.ts', 'AA sub/c1.ts', 'DU sub/c2.ts', 'R  sub/new.ts', 'sub/old.ts', 'C  sub/copy.ts', 'sub/src.ts', ' D sub/d.ts', 'A  sub/a.ts', ' T sub/t.ts', 'MM sub/m.ts', ' M top.ts', 'R  sub/moved.ts', 'top-old.ts', ''].join('\0'),
    );
    expect(parseGitStatus(out, 'sub/')).toEqual({
      'u.ts': 'U',
      'c1.ts': 'M',
      'c2.ts': 'M',
      'new.ts': 'R',
      'copy.ts': 'A',
      'd.ts': 'D',
      'a.ts': 'A',
      't.ts': 'M',
      'm.ts': 'M',
      'moved.ts': 'R',
    });
  });

  it('имя __proto__ — собственное поле, прототип не тронут', () => {
    const status = parseGitStatus(Buffer.from('?? __proto__\0'), '');
    expect(Object.keys(status)).toEqual(['__proto__']);
    expect(Object.getPrototypeOf(status)).toBe(Object.prototype);
  });
});

describe('не git (тест 9)', () => {
  const enoent: GitRunner = {
    run: async () => {
      throw Object.assign(new Error('spawn git ENOENT'), { code: 'ENOENT' });
    },
  };

  for (const [name, runner] of [
    ['git нет в PATH (ENOENT)', enoent],
    ['папка без git (выход 128)', createGitRunner(process.env)],
  ] as const) {
    it(`${name}: gitStatus {}, checkIgnored пусто, lsFiles и grep обходом`, async () => {
      await writeFile(path.join(dir, 'a.txt'), 'needle\n');
      const a = api(dir, runner);
      expect(await a.gitStatus(ROOT)).toEqual({});
      expect(await a.checkIgnored(ROOT, '', ['a.txt'])).toEqual(new Set());
      expect(await a.lsFiles(ROOT)).toEqual({ paths: ['a.txt'], truncated: false });
      expect((await a.grep(ROOT, Q('needle'), 's')).files).toEqual([
        { path: 'a.txt', hits: [{ line: 1, column: 1, text: 'needle', ranges: [[0, 6]] }] },
      ]);
    });
  }

  it('createGitRunner: git нет в PATH — отказ с code ENOENT', async () => {
    const runner = createGitRunner({ ...process.env, PATH: dir });
    await expect(runner.run(['--version'], dir)).rejects.toMatchObject({ code: 'ENOENT' });
  });
});

describe('checkIgnored', () => {
  it('игнорируемые — в наборе; выход 1 — пустой набор без ошибки', async () => {
    await initRepo(dir);
    await writeFile(path.join(dir, '.gitignore'), 'node_modules/\n*.log\n');
    await mkdir(path.join(dir, 'node_modules'));
    await mkdir(path.join(dir, 'src'));
    const a = api(dir);
    expect(await a.checkIgnored(ROOT, '', ['node_modules', 'a.log', 'src', 'b.ts'])).toEqual(new Set(['node_modules', 'a.log']));
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    expect(await a.checkIgnored(ROOT, 'src', ['x.ts'])).toEqual(new Set());
    expect(warn).not.toHaveBeenCalled();
    warn.mockRestore();
  });

  it('папка за каталогом-ссылкой (git выходит с 128): предупреждение один раз на папку, ignored пусто (раунд fix-7.1b, п.4)', async () => {
    await initRepo(dir);
    await mkdir(path.join(dir, 'sub'));
    await mkdir(path.join(dir, 'other'));
    await symlink(path.join(dir, 'sub'), path.join(dir, 'lnk'));
    await symlink(path.join(dir, 'other'), path.join(dir, 'lnk2'));
    const a = api(dir);
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      for (let i = 0; i < 3; i++) expect(await a.checkIgnored(ROOT, 'lnk', ['x.ts'])).toEqual(new Set());
      expect(warn).toHaveBeenCalledTimes(1);
      expect(await a.checkIgnored(ROOT, 'lnk2', ['y.ts'])).toEqual(new Set());
      expect(warn).toHaveBeenCalledTimes(2);
    } finally {
      warn.mockRestore();
    }
  });
});

describe('walkFiles и поиск без git (тест 11)', () => {
  it('каталог-ссылка наружу не обходится; файл-ссылка наружу — нет, внутри — да; FIFO — нет, поиск не виснет', async () => {
    const outside = await realpath(await mkdtemp(path.join(tmpdir(), 'parley-outside-')));
    try {
      await writeFile(path.join(outside, 'secret.txt'), 'needle secret\n');
      await mkdir(path.join(dir, 'docs'));
      await symlink(outside, path.join(dir, 'docs', 'home'));
      await symlink(path.join(outside, 'secret.txt'), path.join(dir, 'out-link.txt'));
      await writeFile(path.join(dir, 'real.txt'), 'needle real\n');
      await symlink(path.join(dir, 'real.txt'), path.join(dir, 'in-link.txt'));
      for (const stateName of STATE_DIRS) {
        await mkdir(path.join(dir, stateName));
        await writeFile(path.join(dir, stateName, 'map.json'), 'needle map\n');
        await symlink(path.join(dir, stateName, 'map.json'), path.join(dir, `map-link${stateName}.txt`));
      }
      execFileSync('mkfifo', [path.join(dir, 'pipe')]);
      expect((await walkFiles(dir, 50_000)).paths.sort()).toEqual(['in-link.txt', 'real.txt']);
      const enoent: GitRunner = {
        run: async () => {
          throw Object.assign(new Error('spawn git ENOENT'), { code: 'ENOENT' });
        },
      };
      const result = await api(dir, enoent).grep(ROOT, Q('needle'), 's');
      expect(result.files.map((f) => f.path).sort()).toEqual(['in-link.txt', 'real.txt']);
      expect(JSON.stringify(result)).not.toContain('secret');
    } finally {
      await rm(outside, { recursive: true, force: true });
    }
  });

  it('предел обхода', async () => {
    for (let i = 0; i < 5; i++) await writeFile(path.join(dir, `f${i}`), '');
    expect(await walkFiles(dir, 3)).toEqual({ paths: expect.any(Array), truncated: true });
    expect((await walkFiles(dir, 3)).paths).toHaveLength(3);
    expect(await walkFiles(dir, 5)).toEqual({ paths: expect.any(Array), truncated: false });
  });
});

describe('обход: отмена и бюджет времени (раунд fix-7.1b, п.1)', () => {
  /** 40 каталогов по 2 файла и файл в корне. */
  async function tree(): Promise<void> {
    await writeFile(path.join(dir, 'top.txt'), 'needle\n');
    for (let i = 0; i < 40; i++) {
      await mkdir(path.join(dir, `d${i}`));
      await writeFile(path.join(dir, `d${i}`, 'a.txt'), 'needle\n');
      await writeFile(path.join(dir, `d${i}`, 'b.txt'), 'needle\n');
    }
  }

  it('отмена посреди обхода: найденное к этому моменту и truncated', async () => {
    await tree();
    const controller = new AbortController();
    let dirs = 0;
    // Часы спрашиваются на каждом каталоге: третий каталог отменяет обход.
    const now = (): number => {
      dirs += 1;
      if (dirs === 3) controller.abort();
      return 0;
    };
    const result = await walkFiles(dir, 50_000, { signal: controller.signal, budgetMs: 10_000, now });
    expect(result.truncated).toBe(true);
    expect(result.paths).toContain('top.txt');
    expect(result.paths.length).toBeLessThan(81);
  });

  it('бюджет времени: обход останавливается с truncated', async () => {
    await tree();
    let clock = 0;
    const result = await walkFiles(dir, 50_000, { budgetMs: 5, now: () => clock++ });
    expect(result.truncated).toBe(true);
    expect(result.paths).toContain('top.txt');
    expect(result.paths.length).toBeLessThan(81);
  });

  it('без отмены и бюджета — всё дерево, truncated false', async () => {
    await tree();
    const result = await walkFiles(dir, 50_000);
    expect(result).toEqual({ paths: expect.any(Array), truncated: false });
    expect(result.paths).toHaveLength(81);
  });

  it('grep без git: бюджет обхода исчерпан — найденное в корне и truncated', async () => {
    await tree();
    const result = await api(dir, createGitRunner(process.env), { walkBudgetMs: 0 }).grep(ROOT, Q('needle'), 's');
    expect(result.truncated).toBe(true);
    expect(result.files.map((f) => f.path)).toEqual(['top.txt']);
  });

  it('lsFiles без git: частичный список по бюджету не кэшируется', async () => {
    await tree();
    // Тот же объект настроек: бюджет читается на каждом вызове.
    const options = { git: createGitRunner(process.env), roots: { rootPath: () => dir }, spawnWorker, walkBudgetMs: 0, isTreeWatched: () => true };
    const a = createGitApi(options);
    expect(await a.lsFiles(ROOT)).toEqual({ paths: ['top.txt'], truncated: true });
    options.walkBudgetMs = 10_000;
    const full = await a.lsFiles(ROOT);
    expect(full.paths).toHaveLength(81);
    expect(full.truncated).toBe(false);
  });
});

describe('кэш lsFiles (тест 14)', () => {
  it('корень без слежения не кэшируется; под слежением — до invalidate', async () => {
    await writeFile(path.join(dir, 'a.txt'), '');
    let watched = false;
    const a = api(dir, createGitRunner(process.env), { isTreeWatched: () => watched });
    expect(await a.lsFiles(ROOT)).toEqual({ paths: ['a.txt'], truncated: false });
    await writeFile(path.join(dir, 'b.txt'), '');
    expect((await a.lsFiles(ROOT)).paths.sort()).toEqual(['a.txt', 'b.txt']);
    watched = true;
    expect((await a.lsFiles(ROOT)).paths.sort()).toEqual(['a.txt', 'b.txt']);
    await writeFile(path.join(dir, 'c.txt'), '');
    expect((await a.lsFiles(ROOT)).paths.sort()).toEqual(['a.txt', 'b.txt']);
    a.invalidate(rootKey(ROOT));
    expect((await a.lsFiles(ROOT)).paths.sort()).toEqual(['a.txt', 'b.txt', 'c.txt']);
  });
});

describe('длинная строка попадания (раунд fix-7.1b, п.2)', () => {
  const half = 'x'.repeat(2_500_000);
  const body = `head\n${half}NEEDLE${half}\ntail\n`;

  it('не git: строка 5 МБ → text ≤ 1000, ranges на совпадении', async () => {
    await writeFile(path.join(dir, 'min.js'), body);
    const result = await api(dir).grep(ROOT, Q('NEEDLE'), 's');
    const hit = result.files[0]?.hits[0];
    expect(hit?.line).toBe(2);
    expect(hit?.text.length).toBeLessThanOrEqual(1000);
    const [start, end] = hit?.ranges[0] ?? [0, 0];
    expect(hit?.text.slice(start, end)).toBe('NEEDLE');
  });

  it('git: строка 5 МБ → попадание есть, text ≤ 1000; окно 64 КБ — вокруг совпадения, подсветка есть (раунд fix-7.4, п. 2)', async () => {
    await initRepo(dir);
    await writeFile(path.join(dir, 'min.js'), body);
    const result = await api(dir).grep(ROOT, Q('NEEDLE'), 's');
    const hit = result.files[0]?.hits[0];
    expect(result.truncated).toBe(false);
    expect(hit?.line).toBe(2);
    expect(hit?.text.length).toBeLessThanOrEqual(1000);
    const [start, end] = hit?.ranges[0] ?? [0, 0];
    expect(hit?.text.slice(start, end)).toBe('NEEDLE');
    expect(hit?.column).toBe(half.length + 1);
  });

  it('git: строка 5 МБ, совпадение на ~3 МБ после кириллицы и эмодзи → подсветка и колонка в UTF-16 (раунд fix-7.4, п. 2)', async () => {
    await initRepo(dir);
    // Колонка git — в байтах: «я» — 2 байта и 1 единица UTF-16, «😀» — 4 байта и 2 единицы.
    const prefix = `${'я'.repeat(1000)}😀${'x'.repeat(3_000_000)}`;
    await writeFile(path.join(dir, 'min.js'), `${prefix}NEEDLE${'y'.repeat(2_000_000)}\n`);
    const result = await api(dir).grep(ROOT, Q('NEEDLE'), 's');
    const hit = result.files[0]?.hits[0];
    expect(hit?.column).toBe(prefix.length + 1);
    const [start, end] = hit?.ranges[0] ?? [0, 0];
    expect(hit?.text.slice(start, end)).toBe('NEEDLE');
    expect(hit?.text).not.toContain('\uFFFD');
  });

  it('git: короткая строка с кириллицей — колонка в символах, не в байтах (раунд fix-7.4, п. 2)', async () => {
    await initRepo(dir);
    await writeFile(path.join(dir, 'a.txt'), 'абв😀 foo\n');
    const hit = (await api(dir).grep(ROOT, Q('foo'), 's')).files[0]?.hits[0];
    expect(hit).toEqual({ line: 1, column: 7, text: 'абв😀 foo', ranges: [[6, 9]] });
  });

  it('не git: колонка — начало первого совпадения в UTF-16 (раунд fix-7.4, п. 2)', async () => {
    await writeFile(path.join(dir, 'a.txt'), 'абв😀 foo foo\n');
    const hit = (await api(dir).grep(ROOT, Q('foo'), 's')).files[0]?.hits[0];
    expect(hit).toEqual({ line: 1, column: 7, text: 'абв😀 foo foo', ranges: [[6, 9], [10, 13]] });
  });

  it('runGrepWorker ranges: отменён до подсветки — неподсвеченные тоже окном', async () => {
    const controller = new AbortController();
    controller.abort();
    const result = await runGrepWorker(
      { kind: 'ranges', query: Q('NEEDLE'), files: [{ path: 'min.js', hits: [{ line: 2, column: half.length + 1, text: `${half}NEEDLE${half}`, ranges: [], at: half.length }] }] },
      { signal: controller.signal, timeoutMs: 10_000, spawn: spawnWorker },
    );
    expect(result.truncated).toBe(true);
    expect(result.files[0]?.hits[0]?.text.length).toBeLessThanOrEqual(1000);
  });
});

describe('неверная регулярка (раунд fix-7.1b, п.3)', () => {
  for (const kind of ['git', 'не git'] as const) {
    it(`${kind}: неверная для RegExp → bad_request до запуска git и воркера`, async () => {
      if (kind === 'git') await initRepo(dir);
      await writeFile(path.join(dir, 'a.txt'), 'a(b\n');
      const runner = createGitRunner(process.env);
      const a = api(dir, runner);
      const spy = vi.spyOn(runner, 'run');
      let spawned = 0;
      const counted = api(dir, runner, {
        spawnWorker: () => {
          spawned += 1;
          return spawnWorker();
        },
      });
      expect(await codeOf(counted.grep(ROOT, Q('a(', { regex: true }), 's'))).toBe('bad_request');
      expect(spy.mock.calls.filter(([args]) => args.includes('grep'))).toHaveLength(0);
      expect(spawned).toBe(0);
      // Без режима регулярки тот же текст — просто текст.
      expect((await a.grep(ROOT, Q('a('), 's')).files.map((f) => f.path)).toEqual(['a.txt']);
    });
  }

  it('git: верная для RegExp, но не для ERE — прочий код git → failed', async () => {
    await initRepo(dir);
    await writeFile(path.join(dir, 'a.txt'), 'x\n');
    // ERE — у git без PCRE (раунд fix-7.4, п. 3); с PCRE `(?:x)` верна и находит.
    expect(await codeOf(api(dir, createGitRunner(process.env), { probePcre: async () => false }).grep(ROOT, Q('(?:x)', { regex: true }), 's'))).toBe('failed');
  });
});

describe.each(STATE_DIRS)('lsFiles: ссылки в .git и %s (раунд fix-7.1b, п.6)', (stateName) => {
  async function links(): Promise<void> {
    await mkdir(path.join(dir, stateName, 'works', 'w'), { recursive: true });
    await writeFile(path.join(dir, stateName, 'works', 'w', 'map.json'), '{}');
    await writeFile(path.join(dir, 'real.txt'), 'x');
    await symlink('real.txt', path.join(dir, 'in-link.txt'));
    await symlink(`${stateName}/works/w/map.json`, path.join(dir, 'link.json'));
    await symlink(stateName, path.join(dir, 'parley-dir'));
  }

  it('git: отслеживаемая и новая ссылка в каталоге состояния/.git не отдаются; обычная ссылка — да', async () => {
    await initRepo(dir);
    await links();
    commitAll(dir);
    await symlink('.git/config', path.join(dir, 'git-config'));
    await symlink(`${stateName}/works/w/map.json`, path.join(dir, 'fresh-link.json'));
    expect((await api(dir).lsFiles(ROOT)).paths.sort()).toEqual(['in-link.txt', 'real.txt']);
  });

  it('не git: то же обходом', async () => {
    await links();
    await mkdir(path.join(dir, '.git'));
    await writeFile(path.join(dir, '.git', 'config'), '');
    await symlink('.git/config', path.join(dir, 'git-config'));
    const enoent: GitRunner = {
      run: async () => {
        throw Object.assign(new Error('spawn git ENOENT'), { code: 'ENOENT' });
      },
    };
    expect((await api(dir, enoent).lsFiles(ROOT)).paths.sort()).toEqual(['in-link.txt', 'real.txt']);
  });
});

describe('gitCommitFiles (кусок 8.3, тест 5)', () => {
  beforeEach(async () => {
    await initRepo(dir);
  });

  it('коммит с переименованием → R, oldPath и числа; файл.txt — путь как есть', async () => {
    await writeFile(path.join(dir, 'old.ts'), 'one\ntwo\nthree\nfour\nfive\n');
    await writeFile(path.join(dir, 'keep.ts'), 'a\n');
    commitAll(dir, 'first');
    git(dir, 'mv', 'old.ts', 'new.ts');
    await writeFile(path.join(dir, 'new.ts'), 'one\ntwo\nthree\nfour\nfive\nsix\n');
    await writeFile(path.join(dir, 'файл.txt'), 'привет\n');
    await writeFile(path.join(dir, 'keep.ts'), 'b\n');
    const hash = commitAll(dir, 'second');
    const files = await gitCommitFiles(createGitRunner(process.env), dir, hash);
    expect([...files].sort((x, y) => x.path.localeCompare(y.path))).toEqual([
      { path: 'keep.ts', status: 'M', oldPath: null, additions: 1, deletions: 1 },
      { path: 'new.ts', status: 'R', oldPath: 'old.ts', additions: 1, deletions: 0 },
      { path: 'файл.txt', status: 'A', oldPath: null, additions: 1, deletions: 0 },
    ]);
  });

  it('корневой коммит → все A', async () => {
    await writeFile(path.join(dir, 'a.ts'), 'a\n');
    await mkdir(path.join(dir, 'sub'));
    await writeFile(path.join(dir, 'sub', 'b.ts'), 'b\nb\n');
    const hash = commitAll(dir, 'root');
    const files = await gitCommitFiles(createGitRunner(process.env), dir, hash);
    expect([...files].sort((x, y) => x.path.localeCompare(y.path))).toEqual([
      { path: 'a.ts', status: 'A', oldPath: null, additions: 1, deletions: 0 },
      { path: 'sub/b.ts', status: 'A', oldPath: null, additions: 2, deletions: 0 },
    ]);
  });

  it('merge-коммит → файлы от первого родителя, список не пуст', async () => {
    await writeFile(path.join(dir, 'a.ts'), 'a\n');
    commitAll(dir, 'base');
    git(dir, 'checkout', '-q', '-b', 'side');
    await writeFile(path.join(dir, 'side.ts'), 's\n');
    commitAll(dir, 'side');
    git(dir, 'checkout', '-q', 'main');
    await writeFile(path.join(dir, 'main.ts'), 'm\n');
    commitAll(dir, 'main');
    git(dir, 'merge', '-q', '--no-ff', '--no-edit', 'side');
    const merge = git(dir, 'rev-parse', 'HEAD').trim();
    const files = await gitCommitFiles(createGitRunner(process.env), dir, merge);
    expect(files).toEqual([{ path: 'side.ts', status: 'A', oldPath: null, additions: 1, deletions: 0 }]);
  });

  it('папка проекта — подкаталог: пути от неё, изменения вне её не видны', async () => {
    await mkdir(path.join(dir, 'sub'));
    await writeFile(path.join(dir, 'sub', 'a.ts'), 'a\n');
    await writeFile(path.join(dir, 'top.ts'), 't\n');
    commitAll(dir, 'first');
    await writeFile(path.join(dir, 'sub', 'a.ts'), 'a2\n');
    await writeFile(path.join(dir, 'top.ts'), 't2\n');
    const hash = commitAll(dir, 'second');
    expect(await gitCommitFiles(createGitRunner(process.env), path.join(dir, 'sub'), hash)).toEqual([
      { path: 'a.ts', status: 'M', oldPath: null, additions: 1, deletions: 1 },
    ]);
  });

  it('hash --output=x → bad_request, git не зовётся; чтение — с --no-optional-locks и без обновления индекса', async () => {
    await writeFile(path.join(dir, 'a.ts'), 'a\n');
    commitAll(dir, 'first');
    await writeFile(path.join(dir, 'a.ts'), 'b\n');
    const hash = commitAll(dir, 'second');
    const runner = createGitRunner(process.env);
    const spy = vi.spyOn(runner, 'run');
    const out = path.join(dir, 'x');
    expect(await codeOf(gitCommitFiles(runner, dir, `--output=${out}`))).toBe('bad_request');
    expect(spy).not.toHaveBeenCalled();
    expect(existsSync(out)).toBe(false);
    await gitCommitFiles(runner, dir, hash);
    expect(spy).toHaveBeenCalled();
    for (const [args] of spy.mock.calls) {
      expect(args.slice(0, 3)).toEqual(['--no-optional-locks', '-c', 'diff.autoRefreshIndex=false']);
      expect(args).toContain('--end-of-options');
    }
  });

  it('нет такого коммита → not_found', async () => {
    await writeFile(path.join(dir, 'a.ts'), 'a\n');
    commitAll(dir, 'first');
    expect(await codeOf(gitCommitFiles(createGitRunner(process.env), dir, 'f'.repeat(40)))).toBe('not_found');
  });

  it('через createGitApi: корень по rootPath', async () => {
    await writeFile(path.join(dir, 'a.ts'), 'a\n');
    const hash = commitAll(dir, 'first');
    expect(await api(dir).gitCommitFiles(ROOT, hash)).toEqual([{ path: 'a.ts', status: 'A', oldPath: null, additions: 1, deletions: 0 }]);
  });
});

// Раунд fix-7.4, п. 3 (ревью 7.4-B, Minor 2): ERE не знает `\d`, `\w`, `\s` — git с PCRE ищет
// регулярку через -P, как её понимает человек и RegExp не-git корня; без PCRE — -E и подсказка.
describe('диалект регулярки git: проба -P (раунд fix-7.4, п. 3)', () => {
  beforeEach(async () => {
    await initRepo(dir);
    await writeFile(path.join(dir, 'a.txt'), '// TODO(123) fix\n// TODO(x) no\n');
  });

  const grepArgs = (spy: ReturnType<typeof vi.spyOn>): string[][] =>
    (spy.mock.calls as [string[]][]).map(([args]) => args).filter((args) => args.includes('grep') && !args.includes('--no-index'));

  it('проба «есть» → -P, \\d+ находит; posixRegex нет; проба одна на api', async () => {
    const runner = createGitRunner(process.env);
    const spy = vi.spyOn(runner, 'run');
    let probes = 0;
    const a = api(dir, runner, {
      probePcre: async () => {
        probes += 1;
        return true;
      },
    });
    const result = await a.grep(ROOT, Q('TODO\\(\\d+\\)', { regex: true }), 's1');
    expect(result.files[0]?.hits.map((hit) => hit.line)).toEqual([1]);
    expect(result.posixRegex).toBeUndefined();
    await a.grep(ROOT, Q('\\w+', { regex: true }), 's2');
    expect(probes).toBe(1);
    for (const args of grepArgs(spy)) {
      expect(args).toContain('-P');
      expect(args).not.toContain('-E');
    }
  });

  it('проба «нет» → -E и posixRegex: true; без режима «.*» — -F, пробы нет', async () => {
    const runner = createGitRunner(process.env);
    const spy = vi.spyOn(runner, 'run');
    let probes = 0;
    const a = api(dir, runner, {
      probePcre: async () => {
        probes += 1;
        return false;
      },
    });
    const plain = await a.grep(ROOT, Q('TODO'), 's0');
    expect(probes).toBe(0);
    expect(plain.posixRegex).toBeUndefined();
    const result = await a.grep(ROOT, Q('TODO\\([0-9]+\\)', { regex: true }), 's1');
    expect(result.files[0]?.hits.map((hit) => hit.line)).toEqual([1]);
    expect(result.posixRegex).toBe(true);
    const [first, second] = grepArgs(spy);
    expect(first).toContain('-F');
    expect(second).toContain('-E');
    expect(second).not.toContain('-P');
  });

  it('не-git корень пробу не зовёт и posixRegex не ставит', async () => {
    await rm(path.join(dir, '.git'), { recursive: true, force: true });
    let probes = 0;
    const a = api(dir, createGitRunner(process.env), {
      probePcre: async () => {
        probes += 1;
        return false;
      },
    });
    const result = await a.grep(ROOT, Q('TODO\\(\\d+\\)', { regex: true }), 's');
    expect(result.files[0]?.hits.map((hit) => hit.line)).toEqual([1]);
    expect(result.posixRegex).toBeUndefined();
    expect(probes).toBe(0);
  });

  it('probePcre: git grep --no-index -P во временной папке, не в корне; 0/1 — есть, 128 и ENOENT — нет; папка удалена', async () => {
    const seen: Array<{ args: string[]; cwd: string }> = [];
    const answer = (code: number | null): GitRunner => ({
      run: async (args, cwd) => {
        seen.push({ args, cwd });
        expect(existsSync(cwd)).toBe(true);
        return { code, stdout: Buffer.alloc(0), stderr: '', truncated: false };
      },
    });
    expect(await probePcre(answer(1))).toBe(true);
    expect(await probePcre(answer(0))).toBe(true);
    expect(await probePcre(answer(128))).toBe(false);
    const enoent: GitRunner = {
      run: async () => {
        throw Object.assign(new Error('spawn git ENOENT'), { code: 'ENOENT' });
      },
    };
    expect(await probePcre(enoent)).toBe(false);
    for (const { args, cwd } of seen) {
      expect(args).toEqual(['grep', '--no-index', '-P', '-e', 'x']);
      expect(cwd.startsWith(tmpdir()) || cwd.startsWith(await realpath(tmpdir()))).toBe(true);
      expect(existsSync(cwd)).toBe(false);
    }
    // Настоящий git этой машины (2.53, с PCRE).
    expect(await probePcre(createGitRunner(process.env))).toBe(true);
  });
});

describe('исполняемые ключи конфигурации и подложенный .git (раунд fix-final-a, C1)', () => {
  /** Маркеры — безвредная запись файла-признака во временном каталоге теста. */
  const fsmonMarker = (): string => path.join(dir, 'fsmonitor-ran');
  const filterMarker = (): string => path.join(dir, 'filter-ran');

  /** core.fsmonitor и обязательный clean-фильтр в конфигурации gitdir; после них тест git не зовёт. */
  async function armConfig(gitDirArgs: string[]): Promise<void> {
    const fsmon = path.join(dir, 'fsmon.sh');
    const filter = path.join(dir, 'filter.sh');
    await writeFile(fsmon, `#!/bin/sh\necho "$@" >> '${fsmonMarker()}'\nexit 1\n`, { mode: 0o755 });
    await writeFile(filter, `#!/bin/sh\necho clean >> '${filterMarker()}'\nexec cat\n`, { mode: 0o755 });
    git(dir, ...gitDirArgs, 'config', 'core.fsmonitor', fsmon);
    git(dir, ...gitDirArgs, 'config', 'filter.m.clean', filter);
    git(dir, ...gitDirArgs, 'config', 'filter.m.required', 'true');
  }

  /** Атрибут фильтра на всё, новый файл и сдвинутый mtime отслеживаемого: status перечитал бы его. */
  async function arm(root: string): Promise<void> {
    await writeFile(path.join(root, '.gitattributes'), '* filter=m\n');
    await writeFile(path.join(root, 'new.md'), 'новое\n');
    const past = new Date('2020-01-01T00:00:00Z');
    await utimes(path.join(root, 'README.md'), past, past);
  }

  async function markersAbsent(): Promise<void> {
    expect(existsSync(fsmonMarker())).toBe(false);
    expect(existsSync(filterMarker())).toBe(false);
  }

  it('gitStatus, lsFiles, checkIgnored, grep, gitShow, gitCommitFiles не исполняют core.fsmonitor и filter.clean репозитория', async () => {
    const repo = path.join(dir, 'repo');
    await initRepo(repo);
    await writeFile(path.join(repo, 'README.md'), 'старт\n');
    const head = commitAll(repo);
    await arm(repo);
    await armConfig(['-C', repo]);
    const a = api(repo);

    expect(await a.gitStatus(ROOT)).toEqual({ '.gitattributes': 'U', 'new.md': 'U' });
    expect((await a.lsFiles(ROOT)).paths.sort()).toEqual(['.gitattributes', 'README.md', 'new.md']);
    expect(await a.checkIgnored(ROOT, '', ['README.md', 'new.md'])).toEqual(new Set());
    expect((await a.grep(ROOT, Q('старт'), 's')).files.map((file) => file.path)).toEqual(['README.md']);
    expect((await a.gitShow(ROOT, 'HEAD', 'README.md'))?.text).toBe('старт\n');
    expect((await a.gitCommitFiles(ROOT, head)).map((file) => file.path)).toEqual(['README.md']);
    await markersAbsent();
  });

  it('worktree с подложенным .git — корень не-git: git в нём не запущен; настоящий worktree — как прежде', async () => {
    const project = path.join(dir, 'project');
    const worktree = path.join(dir, 'wt');
    await initRepo(project);
    await writeFile(path.join(project, 'README.md'), 'старт\n');
    const head = commitAll(project);
    git(project, 'worktree', 'add', '-q', '-b', 'harnas/w-1/s-01', worktree);
    const WT: FileRoot = { workKey: ROOT.workKey, spec: { kind: 'worktree', sessionId: 's-01' } };
    const a = createGitApi({
      git: createGitRunner(process.env),
      roots: {
        rootPath: async (root) => (root.spec.kind === 'project' ? project : worktree),
        resolve: async () => {
          throw new Error('вложенные копии у worktree не ищутся');
        },
      },
      spawnWorker,
    });

    await writeFile(path.join(worktree, 'draft.md'), 'черновик\n');
    expect(await a.gitStatus(WT)).toEqual({ 'draft.md': 'U' });

    // Агент пишет только в свою копию: gitdir с исполняемыми ключами — внутри неё.
    const planted = path.join(worktree, 'evil');
    await initRepo(planted);
    await armConfig(['-C', planted]);
    await arm(worktree);
    await writeFile(path.join(worktree, '.git'), `gitdir: ${path.join(planted, '.git')}\n`);

    expect(await a.gitStatus(WT)).toEqual({});
    expect((await a.lsFiles(WT)).paths).toContain('draft.md');
    expect((await a.lsFiles(WT)).paths).not.toContain('.git');
    expect(await a.checkIgnored(WT, '', ['draft.md'])).toEqual(new Set());
    expect((await a.grep(WT, Q('черновик'), 's')).files.map((file) => file.path)).toEqual(['draft.md']);
    expect(await a.gitShow(WT, 'HEAD', 'README.md')).toBeNull();
    expect(await codeOf(a.gitCommitFiles(WT, head))).toBe('not_found');
    await markersAbsent();
  });
});

describe('isProjectWorktree (раунд fix-final-a, M6)', () => {
  it('зарегистрированный worktree проекта — да; основная копия, чужой каталог и подложенный .git — нет', async () => {
    const project = path.join(dir, 'project');
    const worktree = path.join(dir, 'wt');
    const other = path.join(dir, 'other');
    await initRepo(project);
    await writeFile(path.join(project, 'README.md'), 'старт\n');
    commitAll(project);
    git(project, 'worktree', 'add', '-q', '-b', 'harnas/w-1/s-01', worktree);
    await initRepo(other);
    const runner = createGitRunner(process.env);

    expect(await isProjectWorktree(runner, project, worktree)).toBe(true);
    expect(await isProjectWorktree(runner, project, project)).toBe(false);
    expect(await isProjectWorktree(runner, project, other)).toBe(false);
    expect(await isProjectWorktree(runner, path.join(dir, 'нет'), worktree)).toBe(false);
    await writeFile(path.join(worktree, '.git'), `gitdir: ${path.join(other, '.git')}\n`);
    expect(await isProjectWorktree(runner, project, worktree)).toBe(false);
  });
});

describe('вложенные копии не-git проекта (план 2026-12-05, §4.4)', () => {
  let project = '';
  let a = '';
  let b = '';
  let w = '';
  let head = '';
  let NESTED: FileRoot;

  beforeEach(async () => {
    project = path.join(dir, 'project');
    a = path.join(project, 'a');
    b = path.join(project, 'g', 'b');
    w = path.join(a, '.worktrees', 'w');
    NESTED = { workKey: workKey(project, 'w-1'), spec: { kind: 'project' } };
    await initRepo(a);
    await writeFile(path.join(a, 'x.ts'), 'x из HEAD\n');
    await writeFile(path.join(a, 'y.ts'), 'y из HEAD\n');
    head = commitAll(a);
    git(a, 'worktree', 'add', '-q', '-b', 'fix', w);
    await initRepo(b);
    await writeFile(path.join(b, 'z.ts'), 'z\n');
    commitAll(b);
    await writeFile(path.join(a, 'x.ts'), 'правка\n');
    await writeFile(path.join(b, 'new.ts'), 'новое\n');
    await writeFile(path.join(w, 'y.ts'), 'правка в копии\n');
    await writeFile(path.join(project, 'notes.txt'), 'вне копий\n');
  });

  /** Настоящий реестр корней: проверка копии — его `resolve`. */
  function nestedApi(nestedGit: GitRunner = createGitRunner({ ...process.env, ...NESTED_GIT_ENV })) {
    const snapshot = { entries: [{ projectPath: project, map: { work: { id: 'w-1' }, sessions: [] } }], branches: {} };
    const roots = createRootsRegistry({
      list: async () => snapshot as never,
      onChange: () => () => undefined,
      onConnected: () => () => undefined,
    });
    return createGitApi({ git: createGitRunner(process.env), nestedGit, roots, spawnWorker });
  }

  function spied(): { runner: GitRunner; spy: ReturnType<typeof vi.spyOn<GitRunner, 'run'>> } {
    const runner = createGitRunner({ ...process.env, ...NESTED_GIT_ENV });
    return { runner, spy: vi.spyOn(runner, 'run') };
  }

  /** Маркерная программа: пишет файл-признак и отдаёт вход как есть. */
  async function markerScript(name: string, body = 'exec cat'): Promise<{ script: string; marker: string }> {
    const script = path.join(dir, `${name}.sh`);
    const marker = path.join(dir, `${name}-ran`);
    await writeFile(script, `#!/bin/sh\necho ran >> '${marker}'\n${body}\n`, { mode: 0o755 });
    return { script, marker };
  }

  it('gitStatus: буквы всех копий с путями от корня; каталог вложенного worktree не файл', async () => {
    expect(await nestedApi().gitStatus(NESTED)).toEqual({ 'a/x.ts': 'M', 'g/b/new.ts': 'U', 'a/.worktrees/w/y.ts': 'M' });
  });

  it('gitStatus: сбой копии пропускает её с одним предупреждением, остальные отвечают', async () => {
    await writeFile(path.join(b, '.git', 'HEAD'), 'мусор\n');
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      const nested = nestedApi();
      for (let i = 0; i < 2; i++) expect(await nested.gitStatus(NESTED)).toEqual({ 'a/x.ts': 'M', 'a/.worktrees/w/y.ts': 'M' });
      expect(warn).toHaveBeenCalledTimes(1);
      expect(String(warn.mock.calls[0]?.[0])).toContain(b);
    } finally {
      warn.mockRestore();
    }
  });

  it('список копий живёт в кэше и сбрасывается invalidate корня', async () => {
    const nested = nestedApi();
    await nested.gitStatus(NESTED);
    const c = path.join(project, 'c');
    await initRepo(c);
    await writeFile(path.join(c, 'late.ts'), 'позже\n');
    expect(await nested.gitStatus(NESTED)).not.toHaveProperty(['c/late.ts']);
    nested.invalidate(rootKey(NESTED));
    expect(await nested.gitStatus(NESTED)).toHaveProperty(['c/late.ts'], 'U');
  });

  it('gitShow: текст из HEAD копии, у worktree — своей; вне копий — null', async () => {
    git(w, 'commit', '-q', '-am', 'в копии');
    const nested = nestedApi();
    expect((await nested.gitShow(NESTED, 'HEAD', 'a/x.ts'))?.text).toBe('x из HEAD\n');
    expect((await nested.gitShow(NESTED, head, 'a/y.ts'))?.text).toBe('y из HEAD\n');
    expect((await nested.gitShow(NESTED, 'HEAD', 'a/.worktrees/w/y.ts'))?.text).toBe('правка в копии\n');
    for (const outside of ['notes.txt', 'g/notes.txt', 'nope/x.ts', 'a', 'a/nope.ts']) {
      expect(await nested.gitShow(NESTED, 'HEAD', outside), outside).toBeNull();
    }
  });

  it('копия за ссылкой наружу — files:denied, git в ней не запускается; в том числе подменённая после поиска', async () => {
    const outside = path.join(dir, 'outside');
    await initRepo(outside);
    await writeFile(path.join(outside, 'z.ts'), 'секрет\n');
    const hash = commitAll(outside);
    await symlink(outside, path.join(project, 'link'));
    const { runner, spy } = spied();
    const nested = nestedApi(runner);
    expect(await codeOf(nested.gitShow(NESTED, 'HEAD', 'link/z.ts'))).toBe('files:denied');
    expect(await codeOf(nested.gitCommitFiles(NESTED, hash, 'link'))).toBe('not_found');
    expect(spy).not.toHaveBeenCalled();

    await nested.gitStatus(NESTED);
    await rename(b, path.join(dir, 'moved'));
    await symlink(outside, b);
    spy.mockClear();
    expect(await codeOf(nested.gitShow(NESTED, 'HEAD', 'g/b/z.ts'))).toBe('files:denied');
    expect(await codeOf(nested.gitCommitFiles(NESTED, hash, 'g/b'))).toBe('files:denied');
    expect(spy).not.toHaveBeenCalled();
  });

  it('gitCommitFiles: пути с префиксом копии, в том числе oldPath', async () => {
    git(a, 'checkout', '-q', 'x.ts');
    git(a, 'mv', 'y.ts', 'renamed.ts');
    await writeFile(path.join(a, 'x.ts'), 'второй\n');
    // Не `add -A`: он закоммитил бы каталог worktree `.worktrees/w` ссылкой-подмодулем.
    git(a, 'commit', '-q', '-am', 'second');
    const second = git(a, 'rev-parse', 'HEAD').trim();
    expect(await nestedApi().gitCommitFiles(NESTED, second, 'a')).toEqual([
      { path: 'a/renamed.ts', oldPath: 'a/y.ts', status: 'R', additions: 0, deletions: 0 },
      { path: 'a/x.ts', oldPath: null, status: 'M', additions: 1, deletions: 1 },
    ]);
  });

  it('gitCommitFiles: repo вне корня — bad_request, не копия — not_found, без repo — прежний not_found', async () => {
    const nested = nestedApi();
    for (const repo of ['../x', '/etc', '', 'a/../..']) expect(await codeOf(nested.gitCommitFiles(NESTED, head, repo)), repo).toBe('bad_request');
    for (const repo of ['g', 'nope', 'a/x.ts']) expect(await codeOf(nested.gitCommitFiles(NESTED, head, repo)), repo).toBe('not_found');
    expect(await codeOf(nested.gitCommitFiles(NESTED, head))).toBe('not_found');
  });

  it('gitCommitFiles: repo у git-корня и у worktree — bad_request', async () => {
    expect(await codeOf(api(a).gitCommitFiles(ROOT, head, 'a'))).toBe('bad_request');
    const WT: FileRoot = { workKey: ROOT.workKey, spec: { kind: 'worktree', sessionId: 's-01' } };
    expect(await codeOf(api(a).gitCommitFiles(WT, head, 'a'))).toBe('bad_request');
  });

  it('фильтр с «=» в имени не исполняется: копия пропущена в статусе, gitShow и gitCommitFiles отказывают; git-корень — тоже отказ', async () => {
    const filter = await markerScript('eq-filter');
    git(a, 'config', 'filter.x=y.clean', filter.script);
    for (const copy of [a, w]) await writeFile(path.join(copy, '.gitattributes'), '* filter=x=y\n');
    const past = new Date('2020-01-01T00:00:00Z');
    await utimes(path.join(a, 'y.ts'), past, past);
    // Выключатель через `-c` git режет по первому «=» — фильтр исполняется вопреки ему.
    git(a, '--no-optional-locks', '-c', 'filter.x=y.clean=', 'status', '--porcelain');
    expect(existsSync(filter.marker)).toBe(true);
    await rm(filter.marker);
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      const nested = nestedApi();
      expect(await nested.gitStatus(NESTED)).toEqual({ 'g/b/new.ts': 'U' });
      await expect(nested.gitShow(NESTED, 'HEAD', 'a/x.ts')).rejects.toThrow('cannot be disabled');
      await expect(nested.gitCommitFiles(NESTED, head, 'a')).rejects.toThrow('cannot be disabled');
      await expect(api(a).gitStatus(ROOT)).rejects.toThrow('cannot be disabled');
      expect(existsSync(filter.marker)).toBe(false);
    } finally {
      warn.mockRestore();
    }
  });

  it('partial clone: дозагрузка у promisor-remote ext:: не запускается ни статусом, ни gitShow, ни gitCommitFiles', async () => {
    const source = path.join(dir, 'source');
    await initRepo(source);
    git(source, 'config', 'uploadpack.allowFilter', 'true');
    const text = Array.from({ length: 20 }, (_v, i) => `строка ${i}`).join('\n');
    await writeFile(path.join(source, 'README.md'), `${text}\n`);
    commitAll(source, 'first');
    await writeFile(path.join(source, 'README.md'), `${text}\nещё\n`);
    const second = commitAll(source, 'second');
    const p = path.join(project, 'p');
    git(dir, 'clone', '-q', '--filter=blob:none', '--no-checkout', `file://${source}`, p);
    git(p, 'read-tree', 'HEAD');
    const remote = await markerScript('remote', 'exit 1');
    git(p, 'config', 'remote.origin.url', `ext::${remote.script}`);
    git(p, 'config', 'protocol.ext.allow', 'always');
    // Переименование с правкой в индексе: статусу для поиска переименований нужен недостающий блоб.
    await writeFile(path.join(p, 'NEW.md'), `${text}\nиначе\n`);
    git(p, 'add', 'NEW.md');
    git(p, 'update-index', '--force-remove', 'README.md');
    // Обычные чтения дозагрузку запускают.
    for (const args of [['status', '--porcelain'], ['show', 'HEAD:./README.md'], ['diff-tree', '-r', '--numstat', 'HEAD^', 'HEAD']]) {
      expect(() => git(p, ...args)).toThrow();
      expect(existsSync(remote.marker), args.join(' ')).toBe(true);
      await rm(remote.marker);
    }
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      const nested = nestedApi();
      expect(await nested.gitStatus(NESTED)).toMatchObject({ 'a/x.ts': 'M' });
      expect(await nested.gitShow(NESTED, 'HEAD', 'p/README.md')).toBeNull();
      await expect(nested.gitCommitFiles(NESTED, second, 'p')).rejects.toThrow();
      expect(existsSync(remote.marker)).toBe(false);
    } finally {
      warn.mockRestore();
    }
  });

  it('gitShow пути подмодуля — null: коммит не показывается, log.showSignature и gpg.program не исполняются', async () => {
    const gpg = await markerScript(
      'gpg',
      `case "$*" in *-bsau*) echo '[GNUPG:] SIG_CREATED ' >&2; printf -- '-----BEGIN PGP SIGNATURE-----\\n\\nx\\n-----END PGP SIGNATURE-----\\n';; esac`,
    );
    git(a, 'config', 'gpg.program', gpg.script);
    git(a, 'commit', '-q', '-S', '-am', 'подписанный');
    const signed = git(a, 'rev-parse', 'HEAD').trim();
    git(a, 'update-index', '--add', '--cacheinfo', `160000,${signed},sub`);
    git(a, 'commit', '-q', '--no-gpg-sign', '-m', 'ссылка');
    git(a, 'config', 'log.showSignature', 'true');
    await rm(gpg.marker, { force: true });
    git(a, 'show', '--no-textconv', 'HEAD:./sub');
    expect(existsSync(gpg.marker)).toBe(true); // `show` коммита gpg зовёт
    await rm(gpg.marker);

    const nested = nestedApi();
    expect(await nested.gitShow(NESTED, 'HEAD', 'a/sub')).toBeNull();
    await nested.gitStatus(NESTED);
    await nested.gitCommitFiles(NESTED, signed, 'a');
    expect(existsSync(gpg.marker)).toBe(false);
  });
});
