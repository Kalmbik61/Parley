import { execFile } from 'node:child_process';
import { mkdir, mkdtemp, readFile, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { discoverNestedCheckouts, NESTED_MAX_CHECKOUTS, NESTED_MAX_DIRS, resolveNestedCheckout } from './nested-repos.js';

const run = promisify(execFile);
const git = (dir: string, args: string[]) => run('git', ['-C', dir, ...args]);

let root = '';
let project = '';

beforeEach(async () => {
  root = await realpath(await mkdtemp(path.join(tmpdir(), 'parley-nested-')));
  project = path.join(root, 'project');
  await mkdir(project, { recursive: true });
});

afterEach(async () => {
  await rm(root, { recursive: true, force: true });
});

/** Репозиторий с одним коммитом на `main`. */
async function initRepo(dir: string, extra: string[] = []): Promise<void> {
  await run('git', ['init', '-q', '-b', 'main', ...extra, dir]);
  await git(dir, ['config', 'user.email', 'тест@parley']);
  await git(dir, ['config', 'user.name', 'тест']);
  await writeFile(path.join(dir, 'README.md'), 'старт\n', 'utf8');
  await git(dir, ['add', 'README.md']);
  await git(dir, ['commit', '-q', '-m', 'первый']);
}

async function addWorktree(repo: string, dir: string, branch: string): Promise<void> {
  await git(repo, ['worktree', 'add', '-q', '-b', branch, dir]);
}

/** Каталог, который поиск считает копией: он смотрит только на `.git/HEAD`. */
async function fakeRepo(dir: string): Promise<void> {
  await mkdir(path.join(dir, '.git'), { recursive: true });
  await writeFile(path.join(dir, '.git', 'HEAD'), 'ref: refs/heads/main\n', 'utf8');
}

const paths = async (): Promise<string[]> => (await discoverNestedCheckouts(project)).checkouts.map((c) => c.path);

describe('discoverNestedCheckouts — обход', () => {
  it('находит копии на глубине 1 и 2; глубже, в node_modules, скрытых, за ссылкой и внутри найденной — нет', async () => {
    await initRepo(path.join(project, 'a'));
    await initRepo(path.join(project, 'g', 'b'));
    await fakeRepo(path.join(project, 'g', 'h', 'c'));
    await fakeRepo(path.join(project, 'node_modules', 'x'));
    await fakeRepo(path.join(project, 'g', 'node_modules'));
    await fakeRepo(path.join(project, '.hidden', 'y'));
    await fakeRepo(path.join(project, 'a', 'inner'));
    await initRepo(path.join(root, 'elsewhere', 'z'));
    await symlink(path.join(root, 'elsewhere', 'z'), path.join(project, 'link'));
    await symlink(path.join(root, 'elsewhere'), path.join(project, 'group-link'));

    const found = await discoverNestedCheckouts(project);

    expect(found.checkouts.map((c) => c.path)).toEqual(['a', 'g/b']);
    const gitDir = path.join(project, 'g', 'b', '.git');
    expect(found.checkouts[1]).toEqual({
      path: 'g/b',
      absPath: path.join(project, 'g', 'b'),
      kind: 'repo',
      worktreeOf: null,
      gitDir,
      commonDir: gitDir,
    });
    expect(found.outside).toEqual({});
    expect(found.truncated).toBe(false);
  });

  it('git не запускается: поиск работает с пустым PATH', async () => {
    await initRepo(path.join(project, 'a'));
    await addWorktree(path.join(project, 'a'), path.join(project, 'a', '.worktrees', 'w'), 'w');
    const saved = process.env.PATH;
    process.env.PATH = path.join(root, 'no-bin');
    try {
      expect(await paths()).toEqual(['a', 'a/.worktrees/w']);
    } finally {
      process.env.PATH = saved;
    }
  });

  it('корень проекта копией не считается; .git-каталог без HEAD — не копия, и внутрь него поиск не идёт', async () => {
    await initRepo(project);
    await mkdir(path.join(project, 'stub', '.git'), { recursive: true });
    await fakeRepo(path.join(project, 'stub', 'inner'));

    expect(await paths()).toEqual([]);
  });

  it('репозиторий с вынесенным gitdir — kind repo; .git-файл в никуда или без строки gitdir — не копия', async () => {
    const store = path.join(root, 'store.git');
    await initRepo(path.join(project, 's'), [`--separate-git-dir=${store}`]);
    await mkdir(path.join(project, 'nowhere'));
    await writeFile(path.join(project, 'nowhere', '.git'), `gitdir: ${path.join(root, 'missing')}\n`, 'utf8');
    await mkdir(path.join(project, 'junk'));
    await writeFile(path.join(project, 'junk', '.git'), 'мусор\n', 'utf8');
    await mkdir(path.join(project, 'plain'));
    await writeFile(path.join(project, 'plain', '.git'), `gitdir: ${project}\n`, 'utf8');

    const { checkouts } = await discoverNestedCheckouts(project);

    expect(checkouts).toEqual([
      { path: 's', absPath: path.join(project, 's'), kind: 'repo', worktreeOf: null, gitDir: store, commonDir: store },
    ]);
  });
});

describe('discoverNestedCheckouts — worktree', () => {
  it('worktree в скрытом каталоге найден через worktrees/*/gitdir и идёт сразу за своей копией', async () => {
    const a = path.join(project, 'a');
    await initRepo(a);
    await initRepo(path.join(project, 'b'));
    await addWorktree(a, path.join(a, '.worktrees', 'w'), 'w');
    // Виден и обходом, и через регистрацию — в списке один раз.
    await addWorktree(a, path.join(project, '0-side'), 'side');

    const { checkouts, outside } = await discoverNestedCheckouts(project);

    expect(checkouts.map((c) => [c.path, c.kind, c.worktreeOf])).toEqual([
      ['a', 'repo', null],
      ['0-side', 'worktree', 'a'],
      ['a/.worktrees/w', 'worktree', 'a'],
      ['b', 'repo', null],
    ]);
    expect(checkouts[2]).toMatchObject({
      gitDir: path.join(a, '.git', 'worktrees', 'w'),
      commonDir: path.join(a, '.git'),
    });
    expect(outside).toEqual({});
  });

  it('worktree вне проекта не в списке, а посчитан; пропавший с диска — пропущен', async () => {
    const a = path.join(project, 'a');
    await initRepo(a);
    await addWorktree(a, path.join(root, 'away'), 'away');
    await addWorktree(a, path.join(a, '.worktrees', 'gone'), 'gone');
    await rm(path.join(a, '.worktrees', 'gone'), { recursive: true });

    const found = await discoverNestedCheckouts(project);

    expect(found.checkouts.map((c) => c.path)).toEqual(['a']);
    expect(found.outside).toEqual({ a: 1 });
  });

  it('worktree чужого репозитория вне проекта — в конце списка с worktreeOf: null', async () => {
    const main = path.join(root, 'main');
    await initRepo(main);
    await addWorktree(main, path.join(project, 'a-wt'), 'wt');
    await initRepo(path.join(project, 'z'));

    const found = await discoverNestedCheckouts(project);

    expect(found.checkouts.map((c) => [c.path, c.kind, c.worktreeOf])).toEqual([
      ['z', 'repo', null],
      ['a-wt', 'worktree', null],
    ]);
    expect(found.outside).toEqual({});
  });

  it('.git-файл, на который регистрация не ссылается обратно, — не копия', async () => {
    const a = path.join(project, 'a');
    await initRepo(a);
    const real = path.join(a, '.worktrees', 'w');
    await addWorktree(a, real, 'w');
    await mkdir(path.join(project, 'forged'));
    await writeFile(path.join(project, 'forged', '.git'), await readFile(path.join(real, '.git'), 'utf8'), 'utf8');

    expect(await paths()).toEqual(['a', 'a/.worktrees/w']);
    expect(await resolveNestedCheckout(project, 'forged')).toBeNull();
  });
});

describe('discoverNestedCheckouts — пределы', () => {
  it('ровно предел копий — не обрезано; на одну больше — truncated', async () => {
    for (let i = 0; i < NESTED_MAX_CHECKOUTS; i += 1) await fakeRepo(path.join(project, `r${i}`));
    expect((await discoverNestedCheckouts(project)).truncated).toBe(false);

    await fakeRepo(path.join(project, 'one-more'));
    const found = await discoverNestedCheckouts(project);

    expect(found.truncated).toBe(true);
    expect(found.checkouts).toHaveLength(NESTED_MAX_CHECKOUTS);
  });

  it('предел каталогов останавливает поиск с truncated', async () => {
    await fakeRepo(path.join(project, '0'));
    await Promise.all(Array.from({ length: NESTED_MAX_DIRS }, (_, i) => mkdir(path.join(project, `d${i}`))));

    const found = await discoverNestedCheckouts(project);

    expect(found.truncated).toBe(true);
    expect(found.checkouts.map((c) => c.path)).toEqual(['0']);
  });
});

describe('resolveNestedCheckout', () => {
  it('отдаёт копию по пути теми же правилами, что у поиска', async () => {
    const a = path.join(project, 'a');
    await initRepo(a);
    await addWorktree(a, path.join(a, '.worktrees', 'w'), 'w');
    await initRepo(path.join(project, 'g', 'b'));
    await fakeRepo(path.join(project, 'g', 'h', 'c'));
    await fakeRepo(path.join(root, 'x'));
    await symlink(a, path.join(project, 'link'));

    expect(await resolveNestedCheckout(project, 'g/b')).toMatchObject({ path: 'g/b', kind: 'repo' });
    expect(await resolveNestedCheckout(project, 'a/.worktrees/w')).toMatchObject({ kind: 'worktree', worktreeOf: 'a' });
    for (const other of ['g', 'g/h/c', '../x', 'a/', 'link', '', '.', path.join(project, 'a')]) {
      expect(await resolveNestedCheckout(project, other)).toBeNull();
    }
  });
});
