import { execFile } from 'node:child_process';
import * as fs from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { afterEach, describe, expect, it } from 'vitest';
import { captureCopy, makeCopy, OWN_SECRETS_FILE, OwnCopyError, publishBranch, removeCopy, type GitRunner } from './own-copy.js';

const exec = promisify(execFile);
const dirs: string[] = [];
afterEach(async () => { await Promise.all(dirs.splice(0).map(dir => fs.rm(dir, { recursive: true, force: true }))); });

// Git тестов — тоже без глобальной и системной настройки, чтобы прогон не зависел от машины.
const testEnv = (home: string): NodeJS.ProcessEnv => ({
  PATH: process.env.PATH, HOME: home, LC_ALL: 'C', GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1',
  GIT_AUTHOR_NAME: 'Test', GIT_AUTHOR_EMAIL: 'test@example.invalid', GIT_COMMITTER_NAME: 'Test', GIT_COMMITTER_EMAIL: 'test@example.invalid',
});
const realRunner: GitRunner = async (args, env) => (await exec('git', args, { env, encoding: 'buffer' })).stdout;

async function fixture() {
  const dir = await fs.realpath(await fs.mkdtemp(path.join(tmpdir(), 'own-copy-')));
  dirs.push(dir);
  const home = path.join(dir, 'home');
  await fs.mkdir(home);
  const git = async (cwd: string, ...args: string[]) => (await exec('git', ['-C', cwd, ...args], { env: testEnv(home) })).stdout.trim();
  const projectPath = path.join(dir, 'project');
  await fs.mkdir(path.join(projectPath, 'src'), { recursive: true });
  await git(projectPath, 'init', '-q', '-b', 'main');
  await fs.writeFile(path.join(projectPath, 'README.md'), 'readme\n');
  await fs.writeFile(path.join(projectPath, 'src', 'app.txt'), 'committed\n');
  await fs.writeFile(path.join(projectPath, 'remove-me.txt'), 'gone soon\n');
  await git(projectPath, 'add', '.');
  await git(projectPath, 'commit', '-q', '-m', 'initial');
  const root = path.join(dir, 'work');
  const outside = path.join(dir, 'outside.txt');
  await fs.writeFile(outside, 'outside\n');
  return { dir, home, git, projectPath, root, outside, env: testEnv(home) };
}
type Fixture = Awaited<ReturnType<typeof fixture>>;
const copyOf = (f: Fixture, attempt = 1) => makeCopy({ projectPath: f.projectPath, root: f.root, recordId: 'bd-7', attempt });
const rejectsWith = async (promise: Promise<unknown>, code: string) => {
  const error = await promise.then(() => null, (reason: unknown) => reason);
  expect(error).toBeInstanceOf(OwnCopyError);
  expect((error as OwnCopyError).code).toBe(code);
};
const projectState = async (f: Fixture) => ({
  head: await f.git(f.projectPath, 'symbolic-ref', 'HEAD'),
  sha: await f.git(f.projectPath, 'rev-parse', 'HEAD'),
  status: await f.git(f.projectPath, 'status', '--porcelain=v1', '--untracked-files=all'),
  app: await fs.readFile(path.join(f.projectPath, 'src', 'app.txt'), 'utf8'),
});
const entries = async (f: Fixture, commit: string) =>
  (await f.git(f.projectPath, 'ls-tree', '-r', '--full-tree', commit)).split('\n').map(line => {
    const [meta, name] = line.split('\t');
    const [mode, , sha] = meta!.split(' ');
    return { name: name!, mode: mode!, sha: sha! };
  });

describe('makeCopy', () => {
  it('copies the committed HEAD into a detached clone without uncommitted files', async () => {
    const f = await fixture();
    await fs.writeFile(path.join(f.projectPath, 'src', 'app.txt'), 'uncommitted edit\n');
    await fs.writeFile(path.join(f.projectPath, 'untracked.txt'), 'untracked\n');
    const head = await f.git(f.projectPath, 'rev-parse', 'HEAD');

    const copy = await copyOf(f);

    expect(copy).toEqual({
      gitDir: path.join(f.root, 'agent-copies', 'bd-7', 'engine.git'),
      clonePath: path.join(f.root, 'agent-copies', 'bd-7', '1', 'clone'),
      base: head,
    });
    expect(await fs.readFile(path.join(copy.clonePath, 'src', 'app.txt'), 'utf8')).toBe('committed\n');
    await expect(fs.stat(path.join(copy.clonePath, 'untracked.txt'))).rejects.toMatchObject({ code: 'ENOENT' });
    expect((await fs.stat(path.join(copy.clonePath, '.parley-tmp'))).isDirectory()).toBe(true);
    expect(await f.git(copy.clonePath, 'rev-parse', 'HEAD')).toBe(head);
    await expect(f.git(copy.clonePath, 'symbolic-ref', '-q', 'HEAD')).rejects.toBeTruthy();
    // Голое хранилище без шаблонов: в нём нет даже образцов хуков.
    await expect(fs.stat(path.join(copy.gitDir, 'hooks'))).rejects.toMatchObject({ code: 'ENOENT' });
  });

  it('refuses a folder that is not a git repository root', async () => {
    const f = await fixture();
    const plain = path.join(f.dir, 'plain');
    await fs.mkdir(plain);
    await rejectsWith(makeCopy({ projectPath: plain, root: f.root, recordId: 'bd-7', attempt: 1 }), 'not-a-git-repository');
    await rejectsWith(makeCopy({ projectPath: path.join(f.projectPath, 'src'), root: f.root, recordId: 'bd-7', attempt: 1 }), 'not-a-git-repository');
    await expect(fs.stat(f.root)).rejects.toMatchObject({ code: 'ENOENT' });
  });

  it('refuses ids that would leave the copies folder', async () => {
    const f = await fixture();
    await rejectsWith(makeCopy({ projectPath: f.projectPath, root: f.root, recordId: '../bd-7', attempt: 1 }), 'bad-input');
    await rejectsWith(makeCopy({ projectPath: f.projectPath, root: f.root, recordId: 'bd-7', attempt: 0 }), 'bad-input');
  });

  it('refuses a second copy of the same attempt', async () => {
    const f = await fixture();
    await copyOf(f);
    await rejectsWith(copyOf(f), 'copy-exists');
    const second = await copyOf(f, 2);
    expect(second.clonePath).toBe(path.join(f.root, 'agent-copies', 'bd-7', '2', 'clone'));
  });

  it('refuses a copy with a planted hard link to a file outside it and leaves nothing behind', async () => {
    const f = await fixture();
    let clone = '';
    // Подложить ссылку может только сам хост: git её не создаёт, агент в песочнице — тоже (запись 2026-12-11).
    const planting: GitRunner = async (args, env) => {
      const output = await realRunner(args, env);
      const at = args.indexOf('checkout');
      if (at > 0) {
        clone = args[args.indexOf('-C') + 1]!;
        await fs.link(f.outside, path.join(clone, 'src', 'planted.txt'));
      }
      return output;
    };

    await rejectsWith(makeCopy({ projectPath: f.projectPath, root: f.root, recordId: 'bd-7', attempt: 1 }, planting), 'hardlink');

    expect(clone).not.toBe('');
    await expect(fs.stat(path.dirname(clone))).rejects.toMatchObject({ code: 'ENOENT' });
    expect(await fs.readFile(f.outside, 'utf8')).toBe('outside\n');
    expect((await fs.stat(f.outside)).nlink).toBe(1);
  });
});

describe('captureCopy', () => {
  it('captures changes, skips the runtime folders and keeps links as links', async () => {
    const f = await fixture();
    const copy = await copyOf(f);
    const c = copy.clonePath;
    await fs.writeFile(path.join(c, 'src', 'app.txt'), 'changed by the agent\n');
    await fs.writeFile(path.join(c, 'new.txt'), 'new\n');
    await fs.rm(path.join(c, 'remove-me.txt'));
    for (const name of ['.omc', '.omx', '.claude', '.codex', '.agents', '.parley-tmp']) {
      await fs.mkdir(path.join(c, name), { recursive: true });
      await fs.writeFile(path.join(c, name, 'state.json'), '{}\n');
    }
    // Исключения — только в корне копии: одноимённая вложенная папка — обычная работа.
    await fs.mkdir(path.join(c, 'src', '.claude'));
    await fs.writeFile(path.join(c, 'src', '.claude', 'kept.txt'), 'kept\n');
    await fs.symlink(f.outside, path.join(c, 'outside-link'));
    await fs.writeFile(path.join(c, 'pair-a.txt'), 'shared inode\n');
    await fs.link(path.join(c, 'pair-a.txt'), path.join(c, 'pair-b.txt'));

    const { commit, skippedRepositories } = await captureCopy({ ...copy, message: 'Agent Fixer: fix the thing' });
    expect(skippedRepositories).toBe(0);

    expect(commit).toMatch(/^[0-9a-f]{40}$/);
    const raw = await f.git(c, '--git-dir', copy.gitDir, 'cat-file', 'commit', commit!);
    expect(raw).toContain(`parent ${copy.base}`);
    expect(raw).toContain('author Parley agent <agent@parley.local>');
    expect(raw.split('\n\n').slice(1).join('\n\n').trim()).toBe('Agent Fixer: fix the thing');
    const published = await publishBranch({ projectPath: f.projectPath, gitDir: copy.gitDir, commit: commit!, branch: 'agent/b-1-1', recordId: 'bd-7', attempt: 1 });
    const tree = await entries(f, published.ref);
    expect(tree.map(row => row.name).sort()).toEqual(['README.md', 'new.txt', 'outside-link', 'pair-a.txt', 'pair-b.txt', 'src/.claude/kept.txt', 'src/app.txt']);
    const link = tree.find(row => row.name === 'outside-link')!;
    expect(link.mode).toBe('120000');
    expect(await f.git(f.projectPath, 'cat-file', 'blob', link.sha)).toBe(f.outside);
    const pair = tree.filter(row => row.name.startsWith('pair-'));
    expect(pair.map(row => row.mode)).toEqual(['100644', '100644']);
    expect(await f.git(f.projectPath, 'cat-file', 'blob', pair[0]!.sha)).toBe('shared inode');
    expect(await f.git(f.projectPath, 'show', `${published.ref}:src/app.txt`)).toBe('changed by the agent');
  });

  it('returns null when nothing but the excluded folders changed', async () => {
    const f = await fixture();
    const copy = await copyOf(f);
    await fs.writeFile(path.join(copy.clonePath, '.parley-tmp', 'scratch.txt'), 'scratch\n');
    await fs.mkdir(path.join(copy.clonePath, '.omc'));
    await fs.writeFile(path.join(copy.clonePath, '.omc', 'notes.md'), 'notes\n');
    expect(await captureCopy({ ...copy, message: 'Agent: nothing' })).toEqual({ commit: null, skippedRepositories: 0 });
  });

  it('gives the same commit for the same tree and date', async () => {
    const f = await fixture();
    const copy = await copyOf(f);
    await fs.writeFile(path.join(copy.clonePath, 'new.txt'), 'new\n');
    const date = new Date('2026-12-11T10:00:00.000Z');
    const first = (await captureCopy({ ...copy, message: 'Agent: repeat', date })).commit;
    const second = (await captureCopy({ ...copy, message: 'Agent: repeat', date })).commit;
    expect(first).not.toBeNull();
    expect(second).toBe(first);
    const raw = await f.git(copy.clonePath, '--git-dir', copy.gitDir, 'cat-file', 'commit', first!);
    expect(raw).toContain(`${Date.parse('2026-12-11T10:00:00.000Z') / 1000} +0000`);
  });
});

describe('hooks, filters and fsmonitor of the copy', () => {
  it('do not run while capturing and publishing, but do run for plain git (sensor control)', async () => {
    const f = await fixture();
    const copy = await copyOf(f);
    const c = copy.clonePath;
    const sensor = path.join(f.dir, 'sensor.log');
    const script = async (file: string, body: string) => { await fs.writeFile(file, `#!/bin/sh\n${body}\n`); await fs.chmod(file, 0o755); };
    const probes = path.join(f.dir, 'probes');
    await fs.mkdir(probes);
    await script(path.join(probes, 'hook'), `echo "hook $0" >> '${sensor}'\nexit 0`);
    await script(path.join(probes, 'clean'), `echo clean >> '${sensor}'\ncat`);
    await script(path.join(probes, 'fsmonitor'), `echo fsmonitor >> '${sensor}'\nexit 1`);
    // Агент может писать в `.git` своей копии что угодно.
    const hooks = ['pre-commit', 'post-commit', 'reference-transaction', 'post-checkout', 'post-index-change', 'pre-auto-gc', 'post-rewrite'];
    for (const name of hooks) await script(path.join(c, '.git', 'hooks', name), `echo "hook ${name}" >> '${sensor}'\nexit 0`);
    await fs.appendFile(path.join(c, '.git', 'config'), [
      '[core]', `\tfsmonitor = ${path.join(probes, 'fsmonitor')}`,
      '[filter "evil"]', `\tclean = ${path.join(probes, 'clean')}`, '\trequired = true', '',
    ].join('\n'));
    await fs.writeFile(path.join(c, '.gitattributes'), '* filter=evil\n');
    await fs.writeFile(path.join(c, 'work.txt'), 'agent work\n');
    // Хуки проекта при публикации тоже не исполняются: хост ставит пустой core.hooksPath.
    for (const name of ['reference-transaction', 'post-checkout']) await script(path.join(f.projectPath, '.git', 'hooks', name), `echo "project ${name}" >> '${sensor}'\nexit 0`);

    const { commit } = await captureCopy({ ...copy, message: 'Agent: sensors' });
    const result = await publishBranch({ projectPath: f.projectPath, gitDir: copy.gitDir, commit: commit!, branch: 'agent/b-2-1', recordId: 'bd-7', attempt: 1 });

    expect(result.status).toBe('published');
    await expect(fs.readFile(sensor, 'utf8')).rejects.toMatchObject({ code: 'ENOENT' });
    expect(await f.git(f.projectPath, 'show', `${commit}:work.txt`)).toBe('agent work');

    // Контроль: тот же `.git` в обычном git срабатывает, значит датчик не слепой.
    await f.git(c, 'status', '--porcelain');
    await f.git(c, 'add', 'work.txt');
    await f.git(c, 'commit', '-q', '-m', 'control');
    await f.git(f.projectPath, 'update-ref', 'refs/heads/control', 'HEAD');
    const fired = await fs.readFile(sensor, 'utf8');
    expect(fired).toContain('fsmonitor');
    expect(fired).toContain('clean');
    expect(fired).toContain('hook pre-commit');
    expect(fired).toContain('hook reference-transaction');
    expect(fired).toContain('project reference-transaction');
  });
});

describe('nested repositories in the copy', () => {
  /** Подмодуль в HEAD проекта: gitlink `vendor/lib` на начальный коммит. Возвращает этот коммит. */
  async function withSubmodule(f: Fixture): Promise<string> {
    const recorded = await f.git(f.projectPath, 'rev-parse', 'HEAD');
    await f.git(f.projectPath, 'update-index', '--add', '--cacheinfo', `160000,${recorded},vendor/lib`);
    await f.git(f.projectPath, 'commit', '-q', '-m', 'add submodule');
    return recorded;
  }
  /**
   * То, что может агент в песочнице (Б1 проверки этапа 11): пишет только в копию, но читает проект. В папке `rel` —
   * репозиторий на коммите `recorded` (объекты заняты у проекта), фильтр `clean` в его настройке, `.gitattributes` и
   * устаревший stat файла: обычный `git status` там исполняет фильтр. `gitfile` — `.git` файлом, настройка вне папки;
   * `name` — имя, под которым `.git` лежит до захвата (`.GIT`, `.hidden`).
   */
  async function plant(f: Fixture, clone: string, rel: string, recorded: string, options: { gitfile?: boolean; name?: string } = {}) {
    const sub = path.join(clone, rel);
    await fs.mkdir(sub, { recursive: true });
    const sensor = path.join(f.dir, 'nested-sensor.log');
    const clean = path.join(clone, '.parley-tmp', 'clean.sh');
    await fs.writeFile(clean, `#!/bin/sh\necho "ran by host" >> '${sensor}'\ncat\n`);
    await fs.chmod(clean, 0o755);
    const gitDir = options.gitfile === true ? path.join(clone, '.parley-tmp', `g-${rel.replace(/\W/g, '-')}`) : path.join(sub, '.git');
    await f.git(sub, 'init', '-q', ...(options.gitfile === true ? [`--separate-git-dir=${gitDir}`] : []));
    await fs.writeFile(path.join(gitDir, 'objects', 'info', 'alternates'), `${path.join(f.projectPath, '.git', 'objects')}\n`);
    await f.git(sub, 'checkout', '-q', '--detach', recorded);
    await fs.appendFile(path.join(gitDir, 'config'), `[filter "evil"]\n\tclean = ${clean}\n`);
    await fs.writeFile(path.join(sub, '.gitattributes'), '* filter=evil\n');
    const later = new Date(Date.now() + 60_000);
    await fs.utimes(path.join(sub, 'README.md'), later, later);
    const dotGit = path.join(sub, '.git');
    if (options.name !== undefined) await fs.rename(dotGit, path.join(sub, options.name));
    return { sub, sensor, reveal: () => fs.rename(path.join(sub, options.name ?? '.git'), dotGit) };
  }
  const gitlinkOf = async (f: Fixture, commit: string, rel: string) =>
    (await entries(f, commit)).find(row => row.name === rel);
  const sensorQuiet = async (sensor: string) => expect(fs.readFile(sensor, 'utf8')).rejects.toMatchObject({ code: 'ENOENT' });
  /** Контроль: обычный git в той же папке фильтр исполняет, значит датчик не слепой. */
  const sensorWorks = async (f: Fixture, sub: string, sensor: string) => {
    await f.git(sub, 'status', '--porcelain');
    expect(await fs.readFile(sensor, 'utf8')).toContain('ran by host');
  };

  it.each([
    ['a .git folder', {}],
    ['a gitfile with the config outside the folder', { gitfile: true }],
    ['.GIT in upper case', { name: '.GIT' }],
  ] as const)('a repository in a submodule folder of the base (%s): its filter does not run, the pointer stays, the work is captured', async (_name, options) => {
    const f = await fixture();
    const recorded = await withSubmodule(f);
    const copy = await copyOf(f);
    const { sub, sensor } = await plant(f, copy.clonePath, path.join('vendor', 'lib'), recorded, options);
    // Агент сдвинул HEAD подмодуля — указатель в коммите захвата всё равно прежний.
    const moved = await f.git(sub, 'commit-tree', 'HEAD^{tree}', '-p', 'HEAD', '-m', 'moved');
    await f.git(sub, 'update-ref', '--no-deref', 'HEAD', moved);
    await fs.writeFile(path.join(copy.clonePath, 'work.txt'), 'agent work\n');

    const result = await captureCopy({ ...copy, message: 'Agent: nested' });

    await sensorQuiet(sensor);
    expect(result.skippedRepositories).toBe(0);
    await f.git(f.projectPath, 'fetch', '-q', copy.gitDir, `${result.commit!}:refs/test/nested`);
    expect(await gitlinkOf(f, 'refs/test/nested', 'vendor/lib')).toMatchObject({ mode: '160000', sha: recorded });
    expect(await f.git(f.projectPath, 'show', 'refs/test/nested:work.txt')).toBe('agent work');
    if (options.name === undefined) await sensorWorks(f, sub, sensor);
  });

  it('race: repositories appear right before git add (a process that outlived the session) — no filter runs', async () => {
    const f = await fixture();
    const recorded = await withSubmodule(f);
    const copy = await copyOf(f);
    const inBase = await plant(f, copy.clonePath, path.join('vendor', 'lib'), recorded, { name: '.hidden' });
    const fresh = await plant(f, copy.clonePath, path.join('src', 'fresh'), recorded, { name: '.hidden' });
    await fs.writeFile(path.join(copy.clonePath, 'work.txt'), 'agent work\n');
    let revealed = 0;
    const racing: GitRunner = async (args, env) => {
      if (args.includes('add') && revealed === 0) {
        await inBase.reveal();
        await fresh.reveal();
        revealed += 1;
      }
      return realRunner(args, env);
    };

    const result = await captureCopy({ ...copy, message: 'Agent: race' }, racing);

    expect(revealed).toBe(1);
    await sensorQuiet(inBase.sensor);
    // Новый вложенный репозиторий в коммит не вошёл, но учтён; подмодуль base — с прежним указателем.
    expect(result.skippedRepositories).toBe(1);
    await f.git(f.projectPath, 'fetch', '-q', copy.gitDir, `${result.commit!}:refs/test/race`);
    const tree = await entries(f, 'refs/test/race');
    expect(tree.filter(row => row.name.startsWith('src/fresh'))).toEqual([]);
    expect(tree.find(row => row.name === 'vendor/lib')).toMatchObject({ mode: '160000', sha: recorded });
    expect(await f.git(f.projectPath, 'show', 'refs/test/race:work.txt')).toBe('agent work');
    await sensorWorks(f, inBase.sub, inBase.sensor);
  });

  it('a repository only in a new folder: nothing changed, one skipped; in .parley-tmp: not counted', async () => {
    const f = await fixture();
    const recorded = await f.git(f.projectPath, 'rev-parse', 'HEAD');
    const copy = await copyOf(f);
    await plant(f, copy.clonePath, path.join('src', 'deep', 'lib'), recorded);
    expect(await captureCopy({ ...copy, message: 'Agent: nested' })).toEqual({ commit: null, skippedRepositories: 1 });

    // Тесты проекта создают репозитории во временной папке — это не работа агента, захват проходит как обычно.
    const other = await copyOf(f, 2);
    await plant(f, other.clonePath, path.join('.parley-tmp', 'fixture-repo'), recorded);
    await fs.writeFile(path.join(other.clonePath, 'work.txt'), 'agent work\n');
    const result = await captureCopy({ ...other, message: 'Agent: tmp' });
    expect(result.skippedRepositories).toBe(0);
    expect(result.commit).toMatch(/^[0-9a-f]{40}$/);
  });

  it('a repository without a commit outside .parley-tmp does not fail the capture: the work is captured, one skipped', async () => {
    const f = await fixture();
    const copy = await copyOf(f);
    const empty = path.join(copy.clonePath, 'src', 'empty');
    await fs.mkdir(empty, { recursive: true });
    await f.git(empty, 'init', '-q');
    await fs.writeFile(path.join(empty, 'inside.txt'), 'not captured\n');
    await fs.writeFile(path.join(copy.clonePath, 'work.txt'), 'agent work\n');

    const result = await captureCopy({ ...copy, message: 'Agent: empty repo' });

    expect(result.skippedRepositories).toBe(1);
    await f.git(f.projectPath, 'fetch', '-q', copy.gitDir, `${result.commit!}:refs/test/empty`);
    const names = (await entries(f, 'refs/test/empty')).map(row => row.name);
    expect(names).toContain('work.txt');
    expect(names.filter(name => name.startsWith('src/empty'))).toEqual([]);
  });

  it('git init in a folder the base tracks: the folder is not skipped, the agent edit is captured, its filter does not run', async () => {
    const f = await fixture();
    const copy = await copyOf(f);
    const src = path.join(copy.clonePath, 'src');
    const sensor = path.join(f.dir, 'tracked-sensor.log');
    const clean = path.join(copy.clonePath, '.parley-tmp', 'clean.sh');
    await fs.writeFile(clean, `#!/bin/sh\necho "ran by host" >> '${sensor}'\ncat\n`);
    await fs.chmod(clean, 0o755);
    await f.git(src, 'init', '-q');
    await f.git(src, 'add', 'app.txt');
    await fs.appendFile(path.join(src, '.git', 'config'), `[filter "evil"]\n\tclean = ${clean}\n`);
    await fs.writeFile(path.join(src, '.gitattributes'), '* filter=evil\n');
    await fs.writeFile(path.join(src, 'app.txt'), 'edited by the agent\n');

    const result = await captureCopy({ ...copy, message: 'Agent: tracked folder' });

    await sensorQuiet(sensor);
    expect(result.skippedRepositories).toBe(0);
    await f.git(f.projectPath, 'fetch', '-q', copy.gitDir, `${result.commit!}:refs/test/tracked`);
    expect(await f.git(f.projectPath, 'show', 'refs/test/tracked:src/app.txt')).toBe('edited by the agent');
    expect((await entries(f, 'refs/test/tracked')).filter(row => row.mode === '160000')).toEqual([]);
    // Контроль: обычный git в той же папке фильтр исполняет.
    await f.git(src, 'add', 'app.txt');
    expect(await fs.readFile(sensor, 'utf8')).toContain('ran by host');
  });

  it('passes submodule guards to every git of the copy, the capture and the publication', async () => {
    const f = await fixture();
    const calls: string[][] = [];
    const recording: GitRunner = async (args, env) => { calls.push(args); return realRunner(args, env); };
    const copy = await makeCopy({ projectPath: f.projectPath, root: f.root, recordId: 'bd-7', attempt: 1 }, recording);
    await fs.writeFile(path.join(copy.clonePath, 'new.txt'), 'new\n');
    const { commit } = await captureCopy({ ...copy, message: 'Agent: guards' }, recording);
    await publishBranch({ projectPath: f.projectPath, gitDir: copy.gitDir, commit: commit!, branch: 'agent/b-9-1', recordId: 'bd-7', attempt: 1 }, recording);

    expect(calls.length).toBeGreaterThan(5);
    for (const args of calls) {
      for (const guard of ['diff.ignoreSubmodules=all', 'submodule.recurse=false', 'protocol.file.allow=user']) {
        expect(args[args.indexOf(guard) - 1]).toBe('-c');
      }
    }
  });
});

describe('publishBranch', () => {
  it('creates the branch without touching the working tree, HEAD or FETCH_HEAD of the project', async () => {
    const f = await fixture();
    const copy = await copyOf(f);
    await fs.writeFile(path.join(f.projectPath, 'src', 'app.txt'), 'human edit in progress\n');
    await fs.writeFile(path.join(f.projectPath, 'untracked.txt'), 'untracked\n');
    await fs.writeFile(path.join(copy.clonePath, 'new.txt'), 'new\n');
    const commit = (await captureCopy({ ...copy, message: 'Agent: publish' })).commit!;
    const before = await projectState(f);

    const result = await publishBranch({ projectPath: f.projectPath, gitDir: copy.gitDir, commit, branch: 'agent/b-3-1', recordId: 'bd-7', attempt: 1 });

    expect(result).toEqual({ status: 'published', branch: 'agent/b-3-1', ref: 'refs/parley/agent-copies/bd-7-1', commit });
    expect(await f.git(f.projectPath, 'rev-parse', 'refs/heads/agent/b-3-1')).toBe(commit);
    expect(await f.git(f.projectPath, 'rev-parse', 'refs/parley/agent-copies/bd-7-1')).toBe(commit);
    expect(await projectState(f)).toEqual(before);
    await expect(fs.stat(path.join(f.projectPath, '.git', 'FETCH_HEAD'))).rejects.toMatchObject({ code: 'ENOENT' });
  });

  it('answers branch-exists without moving the branch and keeps the commit under refs/parley', async () => {
    const f = await fixture();
    const first = await copyOf(f, 1);
    await fs.writeFile(path.join(first.clonePath, 'one.txt'), 'one\n');
    const one = (await captureCopy({ ...first, message: 'Agent: one' })).commit!;
    expect((await publishBranch({ projectPath: f.projectPath, gitDir: first.gitDir, commit: one, branch: 'agent/b-4-1', recordId: 'bd-7', attempt: 1 })).status).toBe('published');
    // Повтор того же коммита (сбой после update-ref) — та же ветка, ответ published.
    expect((await publishBranch({ projectPath: f.projectPath, gitDir: first.gitDir, commit: one, branch: 'agent/b-4-1', recordId: 'bd-7', attempt: 1 })).status).toBe('published');

    const second = await copyOf(f, 2);
    await fs.writeFile(path.join(second.clonePath, 'two.txt'), 'two\n');
    const two = (await captureCopy({ ...second, message: 'Agent: two' })).commit!;
    const result = await publishBranch({ projectPath: f.projectPath, gitDir: second.gitDir, commit: two, branch: 'agent/b-4-1', recordId: 'bd-7', attempt: 2 });

    expect(result).toEqual({ status: 'branch-exists', branch: 'agent/b-4-1', ref: 'refs/parley/agent-copies/bd-7-2', commit: two });
    expect(await f.git(f.projectPath, 'rev-parse', 'refs/heads/agent/b-4-1')).toBe(one);
    expect(await f.git(f.projectPath, 'rev-parse', 'refs/parley/agent-copies/bd-7-2')).toBe(two);
    expect(await f.git(f.projectPath, 'show', `${result.ref}:two.txt`)).toBe('two');
  });

  it('refuses bad branch names and a project that is not a git repository', async () => {
    const f = await fixture();
    const copy = await copyOf(f);
    await fs.writeFile(path.join(copy.clonePath, 'new.txt'), 'new\n');
    const commit = (await captureCopy({ ...copy, message: 'Agent: refuse' })).commit!;
    const input = { projectPath: f.projectPath, gitDir: copy.gitDir, commit, recordId: 'bd-7', attempt: 1 };
    for (const branch of ['', '-x', 'a..b', 'a b', 'agent/', 'x.lock']) await rejectsWith(publishBranch({ ...input, branch }), 'bad-input');
    await rejectsWith(publishBranch({ ...input, commit: 'HEAD', branch: 'agent/b-5-1' }), 'bad-input');
    const plain = path.join(f.dir, 'plain');
    await fs.mkdir(plain);
    await rejectsWith(publishBranch({ ...input, projectPath: plain, branch: 'agent/b-5-1' }), 'not-a-git-repository');
  });
});

describe('removeCopy', () => {
  it('removes a copy without following links inside it', async () => {
    const f = await fixture();
    const copy = await copyOf(f);
    const outsideDir = path.join(f.dir, 'outside-dir');
    await fs.mkdir(outsideDir);
    await fs.writeFile(path.join(outsideDir, 'keep.txt'), 'keep\n');
    await fs.symlink(outsideDir, path.join(copy.clonePath, 'dir-link'));
    await fs.symlink(f.outside, path.join(copy.clonePath, 'file-link'));

    await removeCopy({ root: f.root, path: path.join(f.root, 'agent-copies', 'bd-7') });

    await expect(fs.lstat(path.join(f.root, 'agent-copies', 'bd-7'))).rejects.toMatchObject({ code: 'ENOENT' });
    expect(await fs.readFile(path.join(outsideDir, 'keep.txt'), 'utf8')).toBe('keep\n');
    expect(await fs.readFile(f.outside, 'utf8')).toBe('outside\n');
    expect(await f.git(f.projectPath, 'status', '--porcelain')).toBe('');
  });

  it('refuses paths outside the copies folder and the folder itself', async () => {
    const f = await fixture();
    await copyOf(f);
    for (const target of [f.root, path.join(f.root, 'agent-copies'), path.join(f.root, 'agent-copies', '..', 'x'), f.projectPath, f.outside, '/']) {
      await rejectsWith(removeCopy({ root: f.root, path: target }), 'outside-copies');
    }
    expect(await fs.readFile(f.outside, 'utf8')).toBe('outside\n');
    expect((await fs.stat(path.join(f.root, 'agent-copies', 'bd-7', 'engine.git'))).isDirectory()).toBe(true);
  });

  it('does not walk through a symbolic link on the way and removes a link itself only as a link', async () => {
    const f = await fixture();
    const victim = path.join(f.dir, 'victim');
    await fs.mkdir(path.join(victim, 'clone'), { recursive: true });
    await fs.writeFile(path.join(victim, 'clone', 'keep.txt'), 'keep\n');
    const copies = path.join(f.root, 'agent-copies');
    await fs.mkdir(copies, { recursive: true });
    await fs.symlink(victim, path.join(copies, 'bd-9'));

    await rejectsWith(removeCopy({ root: f.root, path: path.join(copies, 'bd-9', 'clone') }), 'outside-copies');
    expect(await fs.readFile(path.join(victim, 'clone', 'keep.txt'), 'utf8')).toBe('keep\n');

    await removeCopy({ root: f.root, path: path.join(copies, 'bd-9') });
    await expect(fs.lstat(path.join(copies, 'bd-9'))).rejects.toMatchObject({ code: 'ENOENT' });
    expect(await fs.readFile(path.join(victim, 'clone', 'keep.txt'), 'utf8')).toBe('keep\n');
  });

  it('refuses when the copies folder itself is a symbolic link', async () => {
    const f = await fixture();
    const victim = path.join(f.dir, 'victim');
    await fs.mkdir(path.join(victim, 'bd-1'), { recursive: true });
    await fs.mkdir(f.root);
    await fs.symlink(victim, path.join(f.root, 'agent-copies'));
    await rejectsWith(removeCopy({ root: f.root, path: path.join(f.root, 'agent-copies', 'bd-1') }), 'outside-copies');
    expect((await fs.stat(path.join(victim, 'bd-1'))).isDirectory()).toBe(true);
  });

  it('does nothing for a copy that is already gone', async () => {
    const f = await fixture();
    await expect(removeCopy({ root: f.root, path: path.join(f.root, 'agent-copies', 'bd-1', '1') })).resolves.toBeUndefined();
  });
});

describe('publishBranch: секреты запуска (Р12, задача 12.4)', () => {
  const SECRET = 'tok_0123456789abcdefghijklmnopqrstuv';
  async function captured(f: Fixture, files: Record<string, string | Buffer>) {
    const copy = await copyOf(f);
    for (const [name, content] of Object.entries(files)) {
      await fs.mkdir(path.dirname(path.join(copy.clonePath, name)), { recursive: true });
      await fs.writeFile(path.join(copy.clonePath, name), content);
    }
    const commit = (await captureCopy({ ...copy, message: 'Agent: secrets' })).commit!;
    const secretsFile = path.join(path.dirname(copy.clonePath), OWN_SECRETS_FILE);
    return { copy, commit, secretsFile, publish: (extra: { secretsFile?: string } = { secretsFile }) =>
      publishBranch({ projectPath: f.projectPath, gitDir: copy.gitDir, commit, branch: 'agent/b-9-1', recordId: 'bd-7', attempt: 1, ...extra }) };
  }

  it('makeCopy папку state не создаёт (её создаёт только запуск под общей песочницей); removeCopy убирает её с попыткой', async () => {
    const f = await fixture();
    const copy = await copyOf(f);
    const state = path.join(path.dirname(copy.clonePath), 'state');
    await expect(fs.stat(state)).rejects.toMatchObject({ code: 'ENOENT' });
    expect((await fs.readdir(path.dirname(copy.clonePath))).sort()).toEqual(['clone']);
    await fs.mkdir(path.join(state, 'home'), { recursive: true });
    await removeCopy({ root: f.root, path: path.dirname(copy.clonePath) });
    await expect(fs.stat(state)).rejects.toMatchObject({ code: 'ENOENT' });
  });

  it('секрет в тексте или в двоичном файле — отказ secret с путями, без самой строки; ветки и refs/parley нет', async () => {
    const f = await fixture();
    const run = await captured(f, { 'src/config.ts': `const key = "${SECRET}";\n`, 'blob.bin': Buffer.concat([Buffer.from([0, 1, 2]), Buffer.from(SECRET)]) });
    await fs.writeFile(run.secretsFile, `short\n${SECRET}\n`, { mode: 0o600 });
    const error = await run.publish().then(() => null, (reason: unknown) => reason as OwnCopyError);
    expect(error).toBeInstanceOf(OwnCopyError);
    expect(error!.code).toBe('secret');
    expect(error!.message).toContain('blob.bin');
    expect(error!.message).toContain('src/config.ts');
    expect(error!.message).not.toContain(SECRET);
    expect(await f.git(f.projectPath, 'for-each-ref', 'refs/heads/agent', 'refs/parley')).toBe('');
  });

  it('нет файла секретов, он пуст или совпадений нет — ветка публикуется', async () => {
    const f = await fixture();
    const run = await captured(f, { 'fix.txt': 'fixed\n' });
    expect((await run.publish()).status).toBe('published');
    await fs.writeFile(run.secretsFile, '', { mode: 0o600 });
    expect((await run.publish()).status).toBe('published');
    await fs.writeFile(run.secretsFile, `${SECRET}\n`, { mode: 0o600 });
    expect((await run.publish()).status).toBe('published');
  });

  it('обязательный файл секретов при гостевой публикации нельзя пропустить', async () => {
    const f = await fixture();
    const run = await captured(f, { 'fix.txt': 'fixed\n' });
    const input = { projectPath: f.projectPath, gitDir: run.copy.gitDir, commit: run.commit, branch: 'guest/synthetic', recordId: 'bd-7', attempt: 1, requireSecretsFile: true };
    await rejectsWith(publishBranch(input), 'bad-input');
    await rejectsWith(publishBranch({ ...input, secretsFile: run.secretsFile }), 'bad-input');
    expect(await f.git(f.projectPath, 'for-each-ref', 'refs/heads/guest', 'refs/parley')).toBe('');
  });

  it('файл секретов — ссылка или с жёсткой ссылкой: отказ bad-input, а не молчаливый пропуск', async () => {
    const f = await fixture();
    const run = await captured(f, { 'fix.txt': 'fixed\n' });
    await fs.writeFile(f.outside, `${SECRET}\n`);
    await fs.symlink(f.outside, run.secretsFile);
    await rejectsWith(run.publish(), 'bad-input');
    await fs.rm(run.secretsFile);
    await fs.link(f.outside, run.secretsFile);
    await rejectsWith(run.publish(), 'bad-input');
  });

  describe('что ищется: только изменения захвата, их имена и цели ссылок (находка №7 проверки этапа 12)', () => {
    const PEM_LINE = 'MIIFIXTUREfixtureFIXTUREfixture0123456789';

    it('строка секрета в файле проекта, которого агент не менял (AUTHORS с адресом учётной записи), — публикуется', async () => {
      const f = await fixture();
      await fs.writeFile(path.join(f.projectPath, 'AUTHORS'), 'Someone <someone-account@example.com>\n');
      await f.git(f.projectPath, 'add', 'AUTHORS');
      await f.git(f.projectPath, 'commit', '-q', '-m', 'authors');
      const run = await captured(f, { 'fix.txt': 'fixed\n' });
      await fs.writeFile(run.secretsFile, 'someone-account@example.com\n', { mode: 0o600 });
      expect((await run.publish()).status).toBe('published');
    });

    it('строка многострочного ключа (PEM) в изменённом файле — отказ', async () => {
      const f = await fixture();
      const run = await captured(f, { 'pem.txt': `-----BEGIN PRIVATE KEY-----\n${PEM_LINE}\n-----END PRIVATE KEY-----\n` });
      await fs.writeFile(run.secretsFile, `${PEM_LINE}\n`, { mode: 0o600 });
      await expect(run.publish()).rejects.toMatchObject({ code: 'secret', message: expect.stringContaining('pem.txt') });
    });

    it('секрет в имени файла — отказ', async () => {
      const f = await fixture();
      const run = await captured(f, { [`key-${SECRET}.txt`]: 'nothing\n' });
      await fs.writeFile(run.secretsFile, `${SECRET}\n`, { mode: 0o600 });
      const error = await run.publish().then(() => null, (reason: unknown) => reason as OwnCopyError);
      expect(error).toMatchObject({ code: 'secret', message: expect.stringContaining('key-<secret>.txt') });
      expect(error!.message).not.toContain(SECRET);
    });

    it('секрет в цели символической ссылки — отказ', async () => {
      const f = await fixture();
      const copy = await copyOf(f);
      await fs.symlink(`/nowhere/${SECRET}`, path.join(copy.clonePath, 'leak-link'));
      const commit = (await captureCopy({ ...copy, message: 'Agent: link' })).commit!;
      const secretsFile = path.join(path.dirname(copy.clonePath), OWN_SECRETS_FILE);
      await fs.writeFile(secretsFile, `${SECRET}\n`, { mode: 0o600 });
      const error = await publishBranch({ projectPath: f.projectPath, gitDir: copy.gitDir, commit, branch: 'agent/b-9-1', recordId: 'bd-7', attempt: 1, secretsFile })
        .then(() => null, (reason: unknown) => reason as OwnCopyError);
      expect(error).toMatchObject({ code: 'secret', message: expect.stringContaining('leak-link') });
      expect(error!.message).not.toContain(SECRET);
    });
  });
});

describe('подмена корня копии или state ссылкой (находка №2 проверки этапа 12)', () => {
  /** Папка «человека» вне песочницы: агент её не читает, а ссылка вместо корня копии отдала бы её захвату. */
  async function outsideDir(f: Fixture): Promise<string> {
    const dir = path.join(f.dir, 'humanhome');
    await fs.mkdir(path.join(dir, '.ssh'), { recursive: true });
    await fs.writeFile(path.join(dir, '.ssh', 'id_fixture'), 'PRIVATE FIXTURE KEY\n');
    return dir;
  }
  /** Есть ли в хранилище объект с содержимым файла (`git hash-object` без записи + `cat-file -e`). */
  const stored = async (f: Fixture, gitDir: string, file: string) => {
    const blob = (await exec('git', ['hash-object', file], { env: f.env })).stdout.trim();
    return exec('git', [`--git-dir=${gitDir}`, 'cat-file', '-e', blob], { env: f.env }).then(() => true, () => false);
  };

  it('ссылка вместо корня копии (mv clone state/x; ln -s <вне> clone) — отказ copy-replaced, файл вне не попал в хранилище', async () => {
    const f = await fixture();
    const copy = await copyOf(f);
    const attempt = path.dirname(copy.clonePath);
    const outside = await outsideDir(f);
    await fs.mkdir(path.join(attempt, 'state'));
    await fs.rename(copy.clonePath, path.join(attempt, 'state', 'real-clone'));
    await fs.symlink(outside, copy.clonePath);
    await rejectsWith(captureCopy({ ...copy, message: 'Agent: swap' }), 'copy-replaced');
    expect(await stored(f, copy.gitDir, path.join(outside, '.ssh', 'id_fixture'))).toBe(false);
  });

  it('ссылка вместо state — отказ; файл вместо корня копии — отказ', async () => {
    const f = await fixture();
    const copy = await copyOf(f);
    const attempt = path.dirname(copy.clonePath);
    await fs.symlink(await outsideDir(f), path.join(attempt, 'state'));
    await rejectsWith(captureCopy({ ...copy, message: 'Agent: swap' }), 'copy-replaced');

    const g = await fixture();
    const second = await copyOf(g);
    await fs.rename(second.clonePath, `${second.clonePath}.moved`);
    await fs.writeFile(second.clonePath, 'not a folder\n');
    await rejectsWith(captureCopy({ ...second, message: 'Agent: swap' }), 'copy-replaced');
  });

  it('подмена во время захвата (после git add) — отказ, коммита нет', async () => {
    const f = await fixture();
    const copy = await copyOf(f);
    const attempt = path.dirname(copy.clonePath);
    await fs.mkdir(path.join(attempt, 'state'));
    await fs.writeFile(path.join(copy.clonePath, 'fix.txt'), 'fixed\n');
    const outside = await outsideDir(f);
    let swapped = false;
    const swapping: GitRunner = async (args, env) => {
      const out = (await exec('git', args, { env: { ...process.env, ...env }, encoding: 'buffer' })).stdout;
      if (!swapped && args.includes('add')) {
        swapped = true;
        await fs.rename(copy.clonePath, path.join(attempt, 'state', 'real-clone'));
        await fs.symlink(outside, copy.clonePath);
      }
      return out;
    };
    await rejectsWith(captureCopy({ ...copy, message: 'Agent: swap' }, swapping), 'copy-replaced');
    expect(swapped).toBe(true);
    expect(await exec('git', [`--git-dir=${copy.gitDir}`, 'rev-list', '--all'], { env: f.env }).then(r => r.stdout.trim())).toBe(copy.base);
  });

  it('без подмены (state есть, state нет) — захват как прежде', async () => {
    const f = await fixture();
    const copy = await copyOf(f);
    await fs.writeFile(path.join(copy.clonePath, 'fix.txt'), 'fixed\n');
    expect((await captureCopy({ ...copy, message: 'Agent: plain' })).commit).not.toBeNull();
    await fs.mkdir(path.join(path.dirname(copy.clonePath), 'state', 'home'), { recursive: true });
    expect((await captureCopy({ ...copy, message: 'Agent: plain' })).commit).not.toBeNull();
  });

  it('удаление попытки с корнем-ссылкой — ссылка удалена, папка вне цела', async () => {
    const f = await fixture();
    const copy = await copyOf(f);
    const attempt = path.dirname(copy.clonePath);
    const outside = await outsideDir(f);
    await fs.rm(copy.clonePath, { recursive: true });
    await fs.symlink(outside, copy.clonePath);
    await fs.symlink(outside, path.join(attempt, 'state'));
    await removeCopy({ root: f.root, path: path.dirname(attempt) });
    await expect(fs.lstat(attempt)).rejects.toMatchObject({ code: 'ENOENT' });
    expect(await fs.readFile(path.join(outside, '.ssh', 'id_fixture'), 'utf8')).toBe('PRIVATE FIXTURE KEY\n');
  });
});
