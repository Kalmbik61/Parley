import { execFile } from 'node:child_process';
import { access, chmod, mkdir, mkdtemp, readFile, realpath, rm, stat, symlink, truncate, utimes, writeFile } from 'node:fs/promises';
import { homedir, tmpdir } from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { BRANCH_PREFIX, DEFAULT_WORKTREE_ROOT, STATE_DIRS } from '../names.js';
import {
  baseBranchOf,
  capPatch,
  commitProject,
  commitWorktree,
  createWorktree,
  checkProjectConnectivity,
  discardWorktree,
  DirtyWorktreeError,
  GitStateError,
  InvalidRevisionError,
  isGitRepo,
  isGitRoot,
  joinDiffFiles,
  mergeCheck,
  mergeWorktree,
  nestedRepoChanges,
  NothingToCommitError,
  PATCH_FILE_MAX_BYTES,
  PATCH_TOTAL_MAX_BYTES,
  UNTRACKED_READ_MAX_BYTES,
  VERSION_MAX_PATHS,
  parseCommits,
  parseMergeTree,
  parseNameStatusZ,
  parseNumstat,
  parsePorcelainPaths,
  plannedWorktree,
  prepareWorktreeGitWrites,
  projectChanges,
  projectVersion,
  removeWorktreeCopy,
  worktreeDiff,
  worktreeVersion,
} from './worktree.js';

const run = promisify(execFile);
const git = (dir: string, args: string[]) => run('git', ['-C', dir, ...args]);

// Машина теста может не иметь глобального user.email/name (как и продакшен-машина
// без настроенного git) — коммит без identity падает, поэтому она задаётся на
// каждый репозиторий локально, а не читается из окружения разработчика.
// Последовательно: одновременная запись `.git/config` двумя вызовами git
// временами ловит собственную же блокировку файла настроек.
async function setIdentity(dir: string): Promise<void> {
  await git(dir, ['config', 'user.email', 'тест@parley']);
  await git(dir, ['config', 'user.name', 'тест']);
}

let root = '';
let project = '';
let worktreeRoot = '';

beforeEach(async () => {
  root = await mkdtemp(path.join(tmpdir(), 'parley-worktree-'));
  project = path.join(root, 'project');
  worktreeRoot = path.join(root, 'worktrees');
  await mkdir(project, { recursive: true });
});

afterEach(async () => {
  await rm(root, { recursive: true, force: true });
});

/** Репозиторий с одним коммитом на ветке `main` — общая точка отсчёта тестов. */
async function initProject(): Promise<void> {
  await run('git', ['init', '-b', 'main', project]);
  await setIdentity(project);
  await writeFile(path.join(project, 'README.md'), 'старт\n', 'utf8');
  await git(project, ['add', 'README.md']);
  await git(project, ['commit', '-m', 'первый']);
}

describe('prepareWorktreeGitWrites', () => {
  it.each([false, true])('prepares only own ref/log parents, including packed refs (%s), without rewriting Git state', async packed => {
    await initProject();
    const info = plannedWorktree(project, 'w-0001', 's-02', 'main', worktreeRoot);
    await createWorktree(project, info);
    if (packed) await git(project, ['pack-refs', '--all']);
    const common = await realpath(path.join(project, '.git'));
    const ref = path.join(common, 'refs', 'heads', info.branch);
    const log = path.join(common, 'logs', 'refs', 'heads', info.branch);
    const originalLog = await readFile(log, 'utf8');
    const sha = (await git(info.path, ['rev-parse', 'HEAD'])).stdout.trim();
    const [roots, concurrent] = await Promise.all([
      prepareWorktreeGitWrites(project, 'w-0001', 's-02', info),
      prepareWorktreeGitWrites(project, 'w-0001', 's-02', info),
    ]);
    expect(concurrent).toEqual(roots);
    const gitDir = (await git(info.path, ['rev-parse', '--absolute-git-dir'])).stdout.trim();
    expect(roots).toEqual([await realpath(gitDir), path.join(common, 'objects'), ref, `${ref}.lock`, log, `${log}.lock`]);
    expect((await stat(path.dirname(ref))).isDirectory()).toBe(true);
    expect((await stat(path.dirname(log))).isDirectory()).toBe(true);
    expect(await access(ref).then(() => true, () => false)).toBe(!packed);
    expect(await readFile(log, 'utf8')).toBe(originalLog);
    expect((await git(info.path, ['rev-parse', 'HEAD'])).stdout.trim()).toBe(sha);
    expect(await prepareWorktreeGitWrites(project, 'w-0001', 's-02', info)).toEqual(roots);
  });

  it('rejects a changed branch, detached HEAD, another session and forged checkout metadata', async () => {
    await initProject();
    const info = plannedWorktree(project, 'w-0001', 's-02', 'main', worktreeRoot);
    await createWorktree(project, info);
    await expect(prepareWorktreeGitWrites(project, 'w-0001', 's-03', info)).rejects.toThrow('own branch');
    await git(info.path, ['checkout', '-b', 'other']);
    await expect(prepareWorktreeGitWrites(project, 'w-0001', 's-02', info)).rejects.toThrow('own branch');
    await git(info.path, ['checkout', '--detach']);
    await expect(prepareWorktreeGitWrites(project, 'w-0001', 's-02', info)).rejects.toThrow('own branch');
    await writeFile(path.join(info.path, '.git'), `gitdir: ${path.join(project, '.git')}\n`);
    await expect(prepareWorktreeGitWrites(project, 'w-0001', 's-02', info)).rejects.toBeInstanceOf(GitStateError);
  });

  it('keeps the stored legacy session branch name', async () => {
    await initProject();
    const info = { ...plannedWorktree(project, 'w-0001', 's-02', 'main', worktreeRoot), branch: 'harnas/w-0001/s-02' };
    await createWorktree(project, info);
    expect(await prepareWorktreeGitWrites(project, 'w-0001', 's-02', info)).toContain(path.join(await realpath(path.join(project, '.git')), 'refs', 'heads', info.branch));
  });

  it.each(['log', 'lock', 'parent'])('rejects redirected %s paths before granting permissions', async kind => {
    await initProject();
    const info = plannedWorktree(project, 'w-0001', 's-02', 'main', worktreeRoot);
    await createWorktree(project, info);
    const common = path.join(project, '.git');
    const foreign = path.join(root, 'foreign'); await mkdir(foreign);
    const target = kind === 'parent' ? path.join(common, 'logs', 'refs', 'heads', 'parley')
      : kind === 'log' ? path.join(common, 'logs', 'refs', 'heads', info.branch)
      : `${path.join(common, 'refs', 'heads', info.branch)}.lock`;
    await rm(target, { recursive: true, force: true });
    await symlink(kind === 'parent' ? foreign : path.join(project, 'README.md'), target);
    await expect(prepareWorktreeGitWrites(project, 'w-0001', 's-02', info)).rejects.toBeInstanceOf(GitStateError);
    expect(await access(path.join(foreign, 'w-0001')).then(() => true, () => false)).toBe(false);
  });
});

describe('checkProjectConnectivity', () => {
  it('accepts intact repositories and rejects a missing referenced object', async () => {
    await initProject();
    await expect(checkProjectConnectivity(project)).resolves.toBeUndefined();
    const tree = (await git(project, ['rev-parse', 'HEAD^{tree}'])).stdout.trim();
    await rm(path.join(project, '.git', 'objects', tree.slice(0, 2), tree.slice(2)));
    await expect(checkProjectConnectivity(project)).rejects.toThrow();
  });
});

describe('plannedWorktree', () => {
  it('строит путь и ветку по формату спеки: <root>/<проект>-<хеш6>/<workId>-<sessionId>', () => {
    const info = plannedWorktree('/tmp/my-project', 'w-0001', 's-02', 'main', worktreeRoot);

    expect(info.branch).toBe('parley/w-0001/s-02');
    expect(info.base).toBe('main');
    expect(info.createdAt).toBeNull();
    expect(path.dirname(path.dirname(info.path))).toBe(worktreeRoot);
    expect(path.basename(info.path)).toBe('w-0001-s-02');
    expect(path.basename(path.dirname(info.path))).toMatch(/^my-project-[0-9a-f]{6}$/);
  });

  it('хеш от пути проекта устойчив: разные сессии той же работы делят каталог', () => {
    const a = plannedWorktree('/tmp/my-project', 'w-0001', 's-01', 'main', worktreeRoot);
    const b = plannedWorktree('/tmp/my-project', 'w-0002', 's-05', 'main', worktreeRoot);

    expect(path.dirname(a.path)).toBe(path.dirname(b.path));
    expect(path.dirname(a.path)).not.toBe(path.dirname(plannedWorktree('/tmp/other', 'w-0001', 's-01', 'main', worktreeRoot).path));
  });

  it('путь проекта с пробелом не ломает построение имени каталога', () => {
    const info = plannedWorktree('/tmp/my project', 'w-0001', 's-01', 'main', worktreeRoot);
    expect(path.basename(path.dirname(info.path))).toMatch(/^my project-[0-9a-f]{6}$/);
  });

  it('тильда в root раскрывается в домашнюю папку', () => {
    const info = plannedWorktree('/tmp/proj', 'w-0001', 's-01', 'main', '~/parley/worktrees');
    expect(info.path.startsWith(path.join(homedir(), 'parley', 'worktrees') + path.sep)).toBe(true);
  });

  it('ветка новой сессии — BRANCH_PREFIX, корень по умолчанию — DEFAULT_WORKTREE_ROOT (R9)', () => {
    const info = plannedWorktree('/tmp/proj', 'w-0003', 's-04', 'main', DEFAULT_WORKTREE_ROOT);

    expect(info.branch).toBe(`${BRANCH_PREFIX}w-0003/s-04`);
    expect(info.branch.startsWith('parley/')).toBe(true);
    expect(info.path.startsWith(path.join(homedir(), 'parley', 'worktrees') + path.sep)).toBe(true);
  });
});

describe('isGitRepo', () => {
  it('не git — false, после init — true', async () => {
    expect(await isGitRepo(project)).toBe(false);
    await initProject();
    expect(await isGitRepo(project)).toBe(true);
  });
});

describe('isGitRoot', () => {
  it('не git — false, корень репозитория — true', async () => {
    expect(await isGitRoot(project)).toBe(false);
    await initProject();
    expect(await isGitRoot(project)).toBe(true);
  });

  it('подкаталог репозитория — false, хотя isGitRepo там true', async () => {
    await initProject();
    const sub = path.join(project, 'sub');
    await mkdir(sub);
    expect(await isGitRepo(sub)).toBe(true);
    expect(await isGitRoot(sub)).toBe(false);
  });

  it('корень, заданный через симлинк, — true', async () => {
    await initProject();
    const link = path.join(root, 'link');
    await symlink(project, link);
    expect(await isGitRoot(link)).toBe(true);
  });
});

describe('createWorktree', () => {
  it('заводит каталог с веткой из плана', async () => {
    await initProject();
    const info = plannedWorktree(project, 'w-0001', 's-02', 'main', worktreeRoot);

    await createWorktree(project, info);

    const branch = (await git(info.path, ['rev-parse', '--abbrev-ref', 'HEAD'])).stdout.trim();
    expect(branch).toBe(info.branch);
    await expect(readFile(path.join(info.path, 'README.md'), 'utf8')).resolves.toContain('старт');
  });
});

describe('createWorktree — подъём из ветки', () => {
  it('reuseBranch поднимает копию на существующей ветке с её коммитами', async () => {
    await initProject();
    const info = plannedWorktree(project, 'w-0001', 's-02', 'main', worktreeRoot);
    await createWorktree(project, info);
    await setIdentity(info.path);
    await writeFile(path.join(info.path, 'a.txt'), 'своё\n', 'utf8');
    await git(info.path, ['add', 'a.txt']);
    await git(info.path, ['commit', '-m', 'свой']);
    await git(project, ['worktree', 'remove', '--', info.path]);

    await createWorktree(project, info, { reuseBranch: true });

    const branch = (await git(info.path, ['rev-parse', '--abbrev-ref', 'HEAD'])).stdout.trim();
    expect(branch).toBe(info.branch);
    await expect(readFile(path.join(info.path, 'a.txt'), 'utf8')).resolves.toContain('своё');
  });

  it('без reuseBranch существующая ветка — отказ, как раньше', async () => {
    await initProject();
    const info = plannedWorktree(project, 'w-0001', 's-02', 'main', worktreeRoot);
    await git(project, ['branch', info.branch]);

    await expect(createWorktree(project, info)).rejects.toThrow();
  });

  it('reuseBranch без ветки заводит новую от базы', async () => {
    await initProject();
    const info = plannedWorktree(project, 'w-0001', 's-02', 'main', worktreeRoot);

    await createWorktree(project, info, { reuseBranch: true });

    const branch = (await git(info.path, ['rev-parse', '--abbrev-ref', 'HEAD'])).stdout.trim();
    expect(branch).toBe(info.branch);
    await expect(readFile(path.join(info.path, 'README.md'), 'utf8')).resolves.toContain('старт');
  });

  it('копия, удалённая руками, поднимается', async () => {
    await initProject();
    const info = plannedWorktree(project, 'w-0001', 's-02', 'main', worktreeRoot);
    await createWorktree(project, info);
    await rm(info.path, { recursive: true, force: true });

    await createWorktree(project, info, { reuseBranch: true });

    const branch = (await git(info.path, ['rev-parse', '--abbrev-ref', 'HEAD'])).stdout.trim();
    expect(branch).toBe(info.branch);
  });
});

describe('worktreeDiff', () => {
  it('видит и коммит в ветке, и незакоммиченный файл', async () => {
    await initProject();
    const info = plannedWorktree(project, 'w-0001', 's-02', 'main', worktreeRoot);
    await createWorktree(project, info);

    await writeFile(path.join(info.path, 'feature.md'), 'фича\n', 'utf8');
    await git(info.path, ['add', 'feature.md']);
    await git(info.path, ['commit', '-m', 'фича']);

    await writeFile(path.join(info.path, 'draft.md'), 'черновик\n', 'utf8');

    const diff = await worktreeDiff(project, info);

    expect(diff.uncommitted).toBe(true);
    expect(diff.files.map((file) => file.path).sort()).toEqual(['draft.md', 'feature.md']);
    expect(diff.files.find((file) => file.path === 'draft.md')?.status).toBe('A');
    expect(diff.files.find((file) => file.path === 'feature.md')?.status).toBe('A');
    expect(diff.patch).toContain('фича');
    expect(diff.baseDirty).toBe(false);
    // Путь базового чекаута git отдаёт по-своему разрешённым (симлинки /tmp на
    // macOS) — сверяем не строкой, а тем, что каталог и правда основной.
    expect(diff.baseCheckout).not.toBeNull();
    if (diff.baseCheckout !== null) {
      await expect(readFile(path.join(diff.baseCheckout, 'README.md'), 'utf8')).resolves.toContain(
        'старт',
      );
    }
  });
});

describe('worktreeDiff — untracked-файлы', () => {
  it('содержимое untracked-файла попадает в patch, индекс при этом не трогается', async () => {
    await initProject();
    const info = plannedWorktree(project, 'w-0001', 's-02', 'main', worktreeRoot);
    await createWorktree(project, info);

    await writeFile(path.join(info.path, 'untracked.md'), 'непрослеженное\n', 'utf8');

    const diff = await worktreeDiff(project, info);

    expect(diff.patch).toContain('непрослеженное');
    expect(diff.files.find((file) => file.path === 'untracked.md')?.status).toBe('A');
    // `--no-index` не должен ничего добавить в индекс — иначе следующий коммит
    // подхватил бы файл без ведома пользователя.
    expect((await git(info.path, ['status', '--porcelain'])).stdout.trim()).toBe('?? untracked.md');
  });
});

describe('commitWorktree', () => {
  it('коммитит всё незакоммиченное одной записью', async () => {
    await initProject();
    const info = plannedWorktree(project, 'w-0001', 's-02', 'main', worktreeRoot);
    await createWorktree(project, info);
    await writeFile(path.join(info.path, 'draft.md'), 'черновик\n', 'utf8');

    const sha = await commitWorktree(project, info, 'бэкенд: черновик');

    expect(sha).toMatch(/^[0-9a-f]{40}$/);
    expect((await git(info.path, ['log', '-1', '--pretty=%s'])).stdout.trim()).toBe(
      'бэкенд: черновик',
    );
    expect((await git(info.path, ['status', '--porcelain'])).stdout.trim()).toBe('');
  });
});

describe('mergeWorktree', () => {
  /** Ветка с одним коммитом поверх свежесозданного worktree. */
  async function withCommittedFeature() {
    await initProject();
    const info = plannedWorktree(project, 'w-0001', 's-02', 'main', worktreeRoot);
    await createWorktree(project, info);
    await writeFile(path.join(info.path, 'feature.md'), 'фича\n', 'utf8');
    await git(info.path, ['add', 'feature.md']);
    await git(info.path, ['commit', '-m', 'фича']);
    return info;
  }

  it('чистая база — merge-коммит с двумя родителями', async () => {
    const info = await withCommittedFeature();

    const result = await mergeWorktree(project, info, 'parley: влить фичу');

    expect(result.ok).toBe(true);
    if (result.ok) {
      const parents = (
        await git(project, ['rev-list', '--parents', '-n', '1', result.commit])
      ).stdout.trim().split(' ');
      // Сам коммит + два родителя — признак merge, а не fast-forward.
      expect(parents).toHaveLength(3);
    }
    await expect(readFile(path.join(project, 'feature.md'), 'utf8')).resolves.toContain('фича');
  });

  it('грязная база — base_dirty, слияния не было', async () => {
    const info = await withCommittedFeature();
    await writeFile(path.join(project, 'dirty.md'), 'грязь\n', 'utf8');

    const result = await mergeWorktree(project, info, 'parley: влить фичу');

    expect(result).toMatchObject({ ok: false, reason: 'base_dirty' });
    await expect(readFile(path.join(project, 'feature.md'), 'utf8')).rejects.toThrow();
  });

  it('база нигде не выгружена — base_not_checked_out', async () => {
    await initProject();
    // Ветка-база существует, но чекаута с ней нет ни в основном каталоге
    // (там сейчас main), ни в отдельном worktree.
    await git(project, ['branch', 'feature-base', 'main']);
    const info = plannedWorktree(project, 'w-0001', 's-02', 'feature-base', worktreeRoot);
    await createWorktree(project, info);
    await writeFile(path.join(info.path, 'feature.md'), 'фича\n', 'utf8');
    await git(info.path, ['add', 'feature.md']);
    await git(info.path, ['commit', '-m', 'фича']);

    const result = await mergeWorktree(project, info, 'parley: влить фичу');

    expect(result).toMatchObject({ ok: false, reason: 'base_not_checked_out' });
  });

  it.each(STATE_DIRS)('изменения только в %s/ базы без .gitignore — не грязь, слияние проходит', async (stateName) => {
    const info = await withCommittedFeature();
    // Каталог состояния (`.parley/`, прежний `.harnas/`) — своё состояние харнесса внутри проекта; если
    // проект его не игнорирует, `git status` в базе всегда видит эти файлы. baseDirty должен
    // их не замечать, иначе слияние никогда бы не проходило ни у одного
    // проекта без .gitignore на каталоге состояния.
    await mkdir(path.join(project, stateName), { recursive: true });
    await writeFile(path.join(project, stateName, 'state.json'), '{}\n', 'utf8');

    const diff = await worktreeDiff(project, info);
    expect(diff.baseDirty).toBe(false);

    const result = await mergeWorktree(project, info, 'parley: влить фичу');
    expect(result.ok).toBe(true);
  });

  it('незакоммиченное в worktree — uncommitted', async () => {
    const info = await withCommittedFeature();
    await writeFile(path.join(info.path, 'draft.md'), 'черновик\n', 'utf8');

    const result = await mergeWorktree(project, info, 'parley: влить фичу');

    expect(result).toMatchObject({ ok: false, reason: 'uncommitted' });
  });

  it('конфликт — список файлов, база остаётся чистой', async () => {
    await initProject();
    await writeFile(path.join(project, 'shared.md'), 'основа\n', 'utf8');
    await git(project, ['add', 'shared.md']);
    await git(project, ['commit', '-m', 'shared']);

    const info = plannedWorktree(project, 'w-0001', 's-02', 'main', worktreeRoot);
    await createWorktree(project, info);
    await writeFile(path.join(info.path, 'shared.md'), 'из worktree\n', 'utf8');
    await git(info.path, ['add', 'shared.md']);
    await git(info.path, ['commit', '-m', 'правка в worktree']);

    // База меняет ту же строку того же файла — слияние не сможет разрешиться само.
    await writeFile(path.join(project, 'shared.md'), 'из базы\n', 'utf8');
    await git(project, ['add', 'shared.md']);
    await git(project, ['commit', '-m', 'правка в базе']);

    const result = await mergeWorktree(project, info, 'parley: влить фичу');

    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.reason).toBe('conflict');
      expect(result.files).toEqual(['shared.md']);
    }
    expect((await git(project, ['status', '--porcelain'])).stdout.trim()).toBe('');
  });
});

describe('discardWorktree', () => {
  it('грязный без force — DirtyWorktreeError, ничего не тронуто', async () => {
    await initProject();
    const info = plannedWorktree(project, 'w-0001', 's-02', 'main', worktreeRoot);
    await createWorktree(project, info);
    await writeFile(path.join(info.path, 'draft.md'), 'черновик\n', 'utf8');

    await expect(discardWorktree(project, info)).rejects.toBeInstanceOf(DirtyWorktreeError);
    await expect(discardWorktree(project, info)).rejects.toThrow(
      `worktree ${info.path} was not discarded: it has uncommitted changes`,
    );
    await expect(readFile(path.join(info.path, 'draft.md'), 'utf8')).resolves.toContain(
      'черновик',
    );
  });

  it('с force — каталога и ветки больше нет', async () => {
    await initProject();
    const info = plannedWorktree(project, 'w-0001', 's-02', 'main', worktreeRoot);
    await createWorktree(project, info);
    await writeFile(path.join(info.path, 'draft.md'), 'черновик\n', 'utf8');

    await discardWorktree(project, info, { force: true });

    await expect(readFile(path.join(info.path, 'draft.md'), 'utf8')).rejects.toThrow();
    expect((await git(project, ['branch', '--list', info.branch])).stdout.trim()).toBe('');
  });
});

describe('removeWorktreeCopy', () => {
  async function fresh() {
    await initProject();
    const info = plannedWorktree(project, 'w-0001', 's-02', 'main', worktreeRoot);
    await createWorktree(project, info);
    return info;
  }
  async function ownCommit(info: { path: string }): Promise<void> {
    await setIdentity(info.path);
    await writeFile(path.join(info.path, 'a.txt'), 'своё\n', 'utf8');
    await git(info.path, ['add', 'a.txt']);
    await git(info.path, ['commit', '-m', 'свой']);
  }

  it('чистая влитая — каталог и ветка удалены', async () => {
    const info = await fresh();

    await expect(removeWorktreeCopy(project, info)).resolves.toEqual({ removed: true, branchDeleted: true });

    await expect(stat(info.path)).rejects.toThrow();
    expect((await git(project, ['branch', '--list', info.branch])).stdout.trim()).toBe('');
  });

  it('чистая с невлитым коммитом — каталог удалён, ветка осталась', async () => {
    const info = await fresh();
    await ownCommit(info);

    await expect(removeWorktreeCopy(project, info)).resolves.toEqual({ removed: true, branchDeleted: false });

    await expect(stat(info.path)).rejects.toThrow();
    await git(project, ['rev-parse', '--verify', info.branch]);
  });

  it('изменённый отслеживаемый файл — dirty', async () => {
    const info = await fresh();
    await writeFile(path.join(info.path, 'README.md'), 'правка\n', 'utf8');

    await expect(removeWorktreeCopy(project, info)).resolves.toEqual({ removed: false, reason: 'dirty', files: 1 });

    await expect(stat(info.path)).resolves.toBeTruthy();
  });

  it('неотслеживаемый файл — dirty', async () => {
    const info = await fresh();
    await writeFile(path.join(info.path, 'draft.md'), 'черновик\n', 'utf8');

    await expect(removeWorktreeCopy(project, info)).resolves.toEqual({ removed: false, reason: 'dirty', files: 1 });
  });

  it('force убирает грязную, невлитую ветку оставляет', async () => {
    const info = await fresh();
    await ownCommit(info);
    await writeFile(path.join(info.path, 'draft.md'), 'черновик\n', 'utf8');

    await expect(removeWorktreeCopy(project, info, { force: true })).resolves.toEqual({
      removed: true,
      branchDeleted: false,
    });

    await expect(stat(info.path)).rejects.toThrow();
  });

  it('база — SHA: влитая ветка удаляется', async () => {
    await initProject();
    const sha = (await git(project, ['rev-parse', 'HEAD'])).stdout.trim();
    const info = plannedWorktree(project, 'w-0001', 's-02', sha, worktreeRoot);
    await createWorktree(project, info);

    await expect(removeWorktreeCopy(project, info)).resolves.toEqual({ removed: true, branchDeleted: true });
  });

  it('подменённый .git — refused, каталог на месте', async () => {
    const info = await fresh();
    await writeFile(path.join(info.path, '.git'), `gitdir: ${path.join(root, 'чужой')}\n`);

    const result = await removeWorktreeCopy(project, info);

    expect(result).toMatchObject({ removed: false, reason: 'refused' });
    await expect(stat(info.path)).resolves.toBeTruthy();
  });

  it('каталога уже нет — правило ветки всё равно применено', async () => {
    const info = await fresh();
    await rm(info.path, { recursive: true, force: true });

    await expect(removeWorktreeCopy(project, info)).resolves.toEqual({ removed: true, branchDeleted: true });

    expect((await git(project, ['branch', '--list', info.branch])).stdout.trim()).toBe('');
  });

  it('незарегистрированная отсутствующая копия: prune не нужен, ветка по правилу', async () => {
    await initProject();
    const other = plannedWorktree(project, 'w-0001', 's-03', 'main', worktreeRoot);
    await createWorktree(project, other);
    await rm(other.path, { recursive: true, force: true });
    const info = plannedWorktree(project, 'w-0001', 's-02', 'main', worktreeRoot);
    await git(project, ['branch', info.branch]);

    await expect(removeWorktreeCopy(project, info)).resolves.toEqual({ removed: true, branchDeleted: true });

    expect((await git(project, ['worktree', 'list', '--porcelain'])).stdout).toContain('prunable');
  });

  it('сбой правила ветки не теряет факт удаления', async () => {
    const info = await fresh();

    await expect(removeWorktreeCopy(project, { ...info, base: 'no-such-base' })).resolves.toEqual({
      removed: true,
      branchDeleted: false,
    });

    await expect(stat(info.path)).rejects.toThrow();
  });
});

describe('убранная копия (removedAt)', () => {
  /** Копия с одним коммитом `b.txt`, затем её каталог убран; ветка осталась. */
  async function removed() {
    await initProject();
    const planned = plannedWorktree(project, 'w-0001', 's-02', 'main', worktreeRoot);
    await createWorktree(project, planned);
    await setIdentity(planned.path);
    await writeFile(path.join(planned.path, 'b.txt'), 'b1\n', 'utf8');
    await git(planned.path, ['add', 'b.txt']);
    await git(planned.path, ['commit', '-m', 'свой']);
    await git(project, ['worktree', 'remove', planned.path]);
    return { ...planned, removedAt: new Date().toISOString() };
  }

  it('worktreeDiff показывает коммиты и файлы ветки', async () => {
    const info = await removed();

    const diff = await worktreeDiff(project, info);

    expect(diff.commits).toHaveLength(1);
    expect(diff.files.find((file) => file.path === 'b.txt')?.additions).toBeGreaterThan(0);
    expect(diff.uncommitted).toBe(false);
    expect(diff.patch).toContain('b.txt');
  });

  it('mergeWorktree вливает ветку в базу', async () => {
    const info = await removed();

    const result = await mergeWorktree(project, info, 'слияние');

    expect(result.ok).toBe(true);
    await expect(stat(path.join(project, 'b.txt'))).resolves.toBeTruthy();
  });

  it('discardWorktree удаляет ветку и не падает без каталога', async () => {
    const info = await removed();

    await discardWorktree(project, info);

    expect((await git(project, ['branch', '--list', info.branch])).stdout.trim()).toBe('');
  });

  it('ветки нет — branchDeleted', async () => {
    const info = await removed();
    await git(project, ['branch', '-D', info.branch]);

    const diff = await worktreeDiff(project, info);

    expect(diff.branchDeleted).toBe(true);
    expect(diff.commits).toHaveLength(0);
  });
});

describe('baseBranchOf', () => {
  it('обычный чекаут — имя ветки', async () => {
    await initProject();
    expect(await baseBranchOf(project)).toBe('main');
  });

  it('отсоединённая голова — SHA коммита', async () => {
    await initProject();
    const sha = (await git(project, ['rev-parse', 'HEAD'])).stdout.trim();
    await git(project, ['checkout', '--detach']);

    expect(await baseBranchOf(project)).toBe(sha);
  });
});

// ---------------------------------------------------------------------------
// Кусок 8.1 этапа 8: статистика диффа, коммиты ветки, mergeCheck, изменения
// папки проекта. Тесты не читают stderr git: у человека он локализован.
// ---------------------------------------------------------------------------

const z = (...fields: string[]): Buffer => Buffer.from(fields.map((field) => `${field}\0`).join(''), 'utf8');

describe('parseNumstat (-z) — тест 1', () => {
  it('обычный файл, двоичный, переименование и запись --no-index', () => {
    const raw = Buffer.concat([
      z('3\t1\ta.txt'),
      z('-\t-\tbin.dat'),
      z('0\t0\t', 'old.txt', 'new.txt'),
      z('2\t0\t', '/dev/null', 'файл.txt'),
    ]);
    expect(parseNumstat(raw)).toEqual([
      { path: 'a.txt', oldPath: null, additions: 3, deletions: 1 },
      { path: 'bin.dat', oldPath: null, additions: null, deletions: null },
      { path: 'new.txt', oldPath: 'old.txt', additions: 0, deletions: 0 },
      { path: 'файл.txt', oldPath: null, additions: 2, deletions: 0 },
    ]);
  });

  it('пустой вывод — пустой список', () => {
    expect(parseNumstat(Buffer.alloc(0))).toEqual([]);
  });
});

describe('parseNameStatusZ и parsePorcelainPaths — тест 2', () => {
  it('R100\\0old\\0new\\0 — R со старым путём; прочие буквы', () => {
    expect(parseNameStatusZ(z('R100', 'old', 'new', 'M', 'a.txt', 'A', 'файл.txt', 'D', 'gone.txt'))).toEqual([
      { path: 'new', oldPath: 'old', status: 'R' },
      { path: 'a.txt', oldPath: null, status: 'M' },
      { path: 'файл.txt', oldPath: null, status: 'A' },
      { path: 'gone.txt', oldPath: null, status: 'D' },
    ]);
  });

  it('porcelain -z: у R старый путь пропускается', () => {
    expect(parsePorcelainPaths(z('RM new', 'old', '?? файл.txt'))).toEqual(['new', 'файл.txt']);
  });

  it('joinDiffFiles берёт статус из name-status, числа — из numstat того же пути', () => {
    expect(
      joinDiffFiles(
        [
          { path: 'new', oldPath: 'old', status: 'R' },
          { path: 'a.txt', oldPath: null, status: 'M' },
        ],
        [
          { path: 'a.txt', oldPath: null, additions: 1, deletions: 2 },
          { path: 'new', oldPath: 'old', additions: 0, deletions: 0 },
        ],
      ),
    ).toEqual([
      { path: 'new', status: 'R', oldPath: 'old', additions: 0, deletions: 0 },
      { path: 'a.txt', status: 'M', oldPath: null, additions: 1, deletions: 2 },
    ]);
  });

  it('parseCommits — записи через \\n, поля через \\0', () => {
    const raw = `${'a'.repeat(40)}\0тема\0Автор\x002026-09-27T10:00:00+03:00\n${'b'.repeat(40)}\0вторая\0Б\x002026-09-26T10:00:00+03:00\n`;
    expect(parseCommits(raw)).toEqual([
      { hash: 'a'.repeat(40), subject: 'тема', author: 'Автор', at: '2026-09-27T10:00:00+03:00' },
      { hash: 'b'.repeat(40), subject: 'вторая', author: 'Б', at: '2026-09-26T10:00:00+03:00' },
    ]);
    expect(parseCommits('')).toEqual([]);
  });
});

describe('parseMergeTree — тест 6', () => {
  const tree = 'c'.repeat(40);

  it('0 и id — clean; 1 и id — conflicts без дублей; 129 — null (старый git — проба версии в mergeCheck)', () => {
    expect(parseMergeTree(0, `${tree}\0`)).toEqual({ status: 'clean' });
    expect(parseMergeTree(1, `${tree}\0a.txt\0a.txt\0файл.txt\0`)).toEqual({
      status: 'conflicts',
      files: ['a.txt', 'файл.txt'],
    });
    expect(parseMergeTree(129, '')).toBeNull();
  });

  it('код 1 без id дерева (ветки нет) и прочие коды — null', () => {
    expect(parseMergeTree(1, '')).toBeNull();
    expect(parseMergeTree(128, '')).toBeNull();
  });
});

/** Worktree сессии поверх `initProject`. */
async function freshWorktree() {
  const info = plannedWorktree(project, 'w-0001', 's-02', 'main', worktreeRoot);
  await createWorktree(project, info);
  return info;
}

describe('worktreeDiff — числа, коммиты, uncommittedPaths (тест 3)', () => {
  it('две правки, переименование и новый файл: числа, сумма, коммиты свежими первыми', async () => {
    await initProject();
    await writeFile(path.join(project, 'a.txt'), 'a1\na2\n', 'utf8');
    await writeFile(path.join(project, 'b.txt'), 'b1\n', 'utf8');
    await writeFile(path.join(project, 'old.txt'), 'неизменное содержимое для переименования\n', 'utf8');
    await git(project, ['add', '.']);
    await git(project, ['commit', '-m', 'файлы']);
    const info = await freshWorktree();

    await writeFile(path.join(info.path, 'a.txt'), 'a1\nA2\nA3\n', 'utf8');
    await git(info.path, ['commit', '-am', 'первая правка']);
    await git(info.path, ['mv', 'old.txt', 'new.txt']);
    await writeFile(path.join(info.path, 'b.txt'), 'b1\nb2\n', 'utf8');
    await git(info.path, ['commit', '-am', 'вторая правка']);
    await writeFile(path.join(info.path, 'fresh.txt'), 'f1\nf2\n', 'utf8');

    const diff = await worktreeDiff(project, info);

    const byPath = new Map(diff.files.map((file) => [file.path, file]));
    expect(byPath.get('a.txt')).toEqual({ path: 'a.txt', status: 'M', oldPath: null, additions: 2, deletions: 1 });
    expect(byPath.get('b.txt')).toEqual({ path: 'b.txt', status: 'M', oldPath: null, additions: 1, deletions: 0 });
    expect(byPath.get('new.txt')).toEqual({ path: 'new.txt', status: 'R', oldPath: 'old.txt', additions: 0, deletions: 0 });
    expect(byPath.get('fresh.txt')).toEqual({ path: 'fresh.txt', status: 'A', oldPath: null, additions: 2, deletions: 0 });
    expect(diff.files).toHaveLength(4);
    expect(diff.stats).toEqual({ additions: 5, deletions: 1 });
    expect(diff.commits.map((commit) => commit.subject)).toEqual(['вторая правка', 'первая правка']);
    expect(diff.commits[0]?.hash).toMatch(/^[0-9a-f]{40}$/);
    expect(diff.commits[0]?.author).toBe('тест');
    expect(Number.isNaN(Date.parse(diff.commits[0]?.at ?? ''))).toBe(false);
    expect(diff.mergeBase).toBe((await git(project, ['rev-parse', 'main'])).stdout.trim());
    expect(diff.uncommittedPaths).toEqual(['fresh.txt']);
    expect(diff.uncommitted).toBe(true);
  });

  it('после git commit -a uncommittedPaths пуст, а файлы коммита остались в files', async () => {
    await initProject();
    const info = await freshWorktree();
    await writeFile(path.join(info.path, 'README.md'), 'старт\nещё\n', 'utf8');

    const before = await worktreeDiff(project, info);
    expect(before.uncommittedPaths).toEqual(['README.md']);

    await git(info.path, ['commit', '-am', 'правка']);
    const after = await worktreeDiff(project, info);
    expect(after.uncommittedPaths).toEqual([]);
    expect(after.uncommitted).toBe(false);
    expect(after.files).toEqual([{ path: 'README.md', status: 'M', oldPath: null, additions: 1, deletions: 0 }]);
  });

  it('двоичный файл — числа null, в сумму не входят', async () => {
    await initProject();
    const info = await freshWorktree();
    await writeFile(path.join(info.path, 'bin.dat'), Buffer.from([0, 1, 2, 0]));
    await writeFile(path.join(info.path, 'README.md'), 'старт\nещё\n', 'utf8');

    const diff = await worktreeDiff(project, info);
    expect(diff.files.find((file) => file.path === 'bin.dat')).toMatchObject({ additions: null, deletions: null });
    expect(diff.stats).toEqual({ additions: 1, deletions: 0 });
  });
});

describe('кириллица в путях — тест 4', () => {
  it('новый файл.txt в worktree: дифф не падает, путь как есть', async () => {
    await initProject();
    const info = await freshWorktree();
    await writeFile(path.join(info.path, 'файл.txt'), 'текст\n', 'utf8');

    const diff = await worktreeDiff(project, info);
    expect(diff.files.map((file) => file.path)).toEqual(['файл.txt']);
    expect(diff.uncommittedPaths).toEqual(['файл.txt']);
    expect(diff.patch).toContain('текст');
  });

  it('конфликт в файл.txt: mergeCheck и отказ mergeWorktree называют путь как есть', async () => {
    await initProject();
    await writeFile(path.join(project, 'файл.txt'), 'основа\n', 'utf8');
    await git(project, ['add', '.']);
    await git(project, ['commit', '-m', 'основа']);
    const info = await freshWorktree();
    await writeFile(path.join(info.path, 'файл.txt'), 'ветка\n', 'utf8');
    await git(info.path, ['commit', '-am', 'ветка']);
    await writeFile(path.join(project, 'файл.txt'), 'база\n', 'utf8');
    await git(project, ['commit', '-am', 'база']);

    expect(await mergeCheck(project, info)).toEqual({ status: 'conflicts', files: ['файл.txt'] });
    expect(await mergeWorktree(project, info, 'влить')).toEqual({
      ok: false,
      reason: 'conflict',
      files: ['файл.txt'],
    });
  });
});

describe('mergeCheck — тест 5', () => {
  it('непересекающиеся правки — clean, рабочие копии не тронуты', async () => {
    await initProject();
    await writeFile(path.join(project, 'a.txt'), 'a\n', 'utf8');
    await git(project, ['add', '.']);
    await git(project, ['commit', '-m', 'a']);
    const info = await freshWorktree();
    await writeFile(path.join(info.path, 'b.txt'), 'b\n', 'utf8');
    await git(info.path, ['add', '.']);
    await git(info.path, ['commit', '-m', 'b']);
    await writeFile(path.join(project, 'a.txt'), 'a2\n', 'utf8');
    await git(project, ['commit', '-am', 'a2']);
    const headBefore = (await git(project, ['rev-parse', 'HEAD'])).stdout;

    expect(await mergeCheck(project, info)).toEqual({ status: 'clean' });
    expect((await git(project, ['status', '--porcelain'])).stdout).toBe('');
    expect((await git(info.path, ['status', '--porcelain'])).stdout).toBe('');
    expect((await git(project, ['rev-parse', 'HEAD'])).stdout).toBe(headBefore);
  });

  it('правка одной строки в базе и в ветке — conflicts: [a.txt]', async () => {
    await initProject();
    await writeFile(path.join(project, 'a.txt'), 'строка\n', 'utf8');
    await git(project, ['add', '.']);
    await git(project, ['commit', '-m', 'a']);
    const info = await freshWorktree();
    await writeFile(path.join(info.path, 'a.txt'), 'из ветки\n', 'utf8');
    await git(info.path, ['commit', '-am', 'ветка']);
    await writeFile(path.join(project, 'a.txt'), 'из базы\n', 'utf8');
    await git(project, ['commit', '-am', 'база']);

    expect(await mergeCheck(project, info)).toEqual({ status: 'conflicts', files: ['a.txt'] });
    expect((await git(project, ['status', '--porcelain'])).stdout).toBe('');
    expect((await git(info.path, ['status', '--porcelain'])).stdout).toBe('');
  });

  it('несуществующая база — ошибка, а не «конфликт без файлов»', async () => {
    await initProject();
    const info = await freshWorktree();
    await expect(mergeCheck(project, { ...info, base: 'нет-такой-ветки' })).rejects.toThrow();
  });
});

describe('mergeCheck — ревизии из карты и старый git (раунд исправлений 1)', () => {
  const exists = (file: string): Promise<boolean> =>
    access(file).then(
      () => true,
      () => false,
    );

  it('флаг вместо базы или ветки — InvalidRevisionError, не unsupported; канарейки нет', async () => {
    await initProject();
    const info = await freshWorktree();
    const canary = path.join(root, 'canary');
    for (const bad of ['-c', `--upload-pack=touch ${canary}`]) {
      await expect(mergeCheck(project, { ...info, base: bad })).rejects.toBeInstanceOf(InvalidRevisionError);
      await expect(mergeCheck(project, { ...info, branch: bad })).rejects.toBeInstanceOf(InvalidRevisionError);
      await expect(worktreeDiff(project, { ...info, base: bad })).rejects.toBeInstanceOf(InvalidRevisionError);
    }
    // Диапазон вместо ветки — тоже не имя ревизии.
    await expect(mergeCheck(project, { ...info, branch: 'HEAD~1..' })).rejects.toBeInstanceOf(InvalidRevisionError);
    await expect(mergeCheck(project, { ...info, branch: 'HEAD~1..' })).rejects.toThrow('not a revision name: "HEAD~1.."');
    expect(await exists(canary)).toBe(false);
    // Нормальные ветка и база — как раньше.
    expect(await mergeCheck(project, info)).toEqual({ status: 'clean' });
  });

  it('SHA вместо базы (отсоединённая голова) — проходит', async () => {
    await initProject();
    const info = await freshWorktree();
    const sha = (await git(project, ['rev-parse', 'HEAD'])).stdout.trim();
    expect(await mergeCheck(project, { ...info, base: sha })).toEqual({ status: 'clean' });
  });

  it('git 2.37 (подмена в PATH) — unsupported, merge-tree не вызывается', async () => {
    await initProject();
    const info = await freshWorktree();
    const realGit = (await run('sh', ['-c', 'command -v git'])).stdout.trim();
    const fakeBin = path.join(root, 'fake-bin');
    const calls = path.join(root, 'calls.log');
    await mkdir(fakeBin);
    await writeFile(
      path.join(fakeBin, 'git'),
      `#!/bin/sh\necho "$@" >> '${calls}'\ncase " $* " in *" --version "*) echo "git version 2.37.0"; exit 0;; esac\nexec '${realGit}' "$@"\n`,
      'utf8',
    );
    await chmod(path.join(fakeBin, 'git'), 0o755);
    const saved = process.env.PATH;
    process.env.PATH = `${fakeBin}${path.delimiter}${saved ?? ''}`;
    try {
      expect(await mergeCheck(project, info)).toEqual({ status: 'unsupported' });
    } finally {
      process.env.PATH = saved;
    }
    expect(await readFile(calls, 'utf8')).not.toContain('merge-tree');
  });
});

describe('ревизии из карты в mergeWorktree, createWorktree, discardWorktree (раунд исправлений 2)', () => {
  const exists = (file: string): Promise<boolean> =>
    access(file).then(
      () => true,
      () => false,
    );
  const bads = (canary: string): string[] => ['-c', `--upload-pack=touch ${canary}`];

  it('mergeWorktree: флаг вместо базы или ветки — InvalidRevisionError, канарейки нет; нормальная ветка — как раньше', async () => {
    await initProject();
    const info = await freshWorktree();
    await writeFile(path.join(info.path, 'feature.md'), 'фича\n', 'utf8');
    await git(info.path, ['add', 'feature.md']);
    await git(info.path, ['commit', '-m', 'фича']);
    const canary = path.join(root, 'canary');
    for (const bad of bads(canary)) {
      await expect(mergeWorktree(project, { ...info, base: bad }, 'влить')).rejects.toBeInstanceOf(
        InvalidRevisionError,
      );
      await expect(mergeWorktree(project, { ...info, branch: bad }, 'влить')).rejects.toBeInstanceOf(
        InvalidRevisionError,
      );
    }
    expect(await exists(canary)).toBe(false);
    const result = await mergeWorktree(project, info, 'влить');
    expect(result.ok).toBe(true);
  });

  it('createWorktree: флаг вместо базы или ветки — InvalidRevisionError, каталога и канарейки нет', async () => {
    await initProject();
    const info = plannedWorktree(project, 'w-0001', 's-02', 'main', worktreeRoot);
    const canary = path.join(root, 'canary');
    for (const bad of bads(canary)) {
      await expect(createWorktree(project, { ...info, base: bad })).rejects.toBeInstanceOf(InvalidRevisionError);
      await expect(createWorktree(project, { ...info, branch: bad })).rejects.toBeInstanceOf(InvalidRevisionError);
    }
    expect(await exists(canary)).toBe(false);
    expect(await exists(info.path)).toBe(false);
    await createWorktree(project, info);
    expect(await exists(info.path)).toBe(true);
  });

  it('discardWorktree: флаг вместо ветки — InvalidRevisionError до удаления каталога; нормальная — как раньше', async () => {
    await initProject();
    const info = await freshWorktree();
    const canary = path.join(root, 'canary');
    for (const bad of bads(canary)) {
      await expect(discardWorktree(project, { ...info, branch: bad }, { force: true })).rejects.toBeInstanceOf(
        InvalidRevisionError,
      );
    }
    expect(await exists(canary)).toBe(false);
    expect(await exists(info.path)).toBe(true);
    await discardWorktree(project, info);
    expect(await exists(info.path)).toBe(false);
    expect((await git(project, ['branch', '--list', info.branch])).stdout.trim()).toBe('');
  });

  it('discardWorktree: путь из карты с ведущим «-» идёт в worktree remove путём, а не опцией (долг 8.1)', async () => {
    await initProject();
    // Относительный путь от `-C projectPath`: так git сам создаёт каталог «-wt»,
    // а без «--» `worktree remove -wt` читается как пачка ключей и падает кодом 129.
    const branch = 'harnas/w-0001/s-09';
    await git(project, ['worktree', 'add', '-b', branch, '--', '-wt', 'main']);
    const info = { ...plannedWorktree(project, 'w-0001', 's-09', 'main', worktreeRoot), path: '-wt', branch };

    await discardWorktree(project, info, { force: true });

    expect(await exists(path.join(project, '-wt'))).toBe(false);
    expect((await git(project, ['branch', '--list', branch])).stdout.trim()).toBe('');
  });
});

describe('вложенный репозиторий и каталог состояния в worktree (раунд исправлений 1)', () => {
  async function nestedRepo(dir: string): Promise<void> {
    const nested = path.join(dir, 'nested');
    await run('git', ['init', '-b', 'main', nested]);
    await setIdentity(nested);
    await writeFile(path.join(nested, 'inner.txt'), 'i\n', 'utf8');
    await git(nested, ['add', '.']);
    await git(nested, ['commit', '-m', 'inner']);
  }

  it('неотслеживаемый вложенный репозиторий в папке проекта — один элемент, не падает', async () => {
    await initProject();
    await nestedRepo(project);
    await writeFile(path.join(project, 'a.txt'), 'a\n', 'utf8');

    const changes = await projectChanges(project);
    expect(changes.files.map((file) => file.path)).toEqual(['a.txt', 'nested/']);
    expect(changes.files.find((file) => file.path === 'nested/')?.status).toBe('A');
  });

  it('неотслеживаемый вложенный репозиторий в worktree — один элемент, не падает', async () => {
    await initProject();
    const info = await freshWorktree();
    await nestedRepo(info.path);

    const diff = await worktreeDiff(project, info);
    expect(diff.files.map((file) => file.path)).toEqual(['nested/']);
    expect(diff.uncommittedPaths).toEqual(['nested/']);
  });

  it.each(STATE_DIRS)('%s/ внутри worktree — не в files, не в uncommittedPaths и патче, не в коммите', async (stateName) => {
    await initProject();
    const info = await freshWorktree();
    await mkdir(path.join(info.path, stateName, 'works', 'w'), { recursive: true });
    await writeFile(path.join(info.path, stateName, 'works', 'w', 'log.jsonl'), '{"harnas":1}\n', 'utf8');
    await writeFile(path.join(info.path, 'a.txt'), 'a\n', 'utf8');

    const diff = await worktreeDiff(project, info);
    expect(diff.files.map((file) => file.path)).toEqual(['a.txt']);
    expect(diff.uncommittedPaths).toEqual(['a.txt']);
    expect(diff.patch).not.toContain('harnas');

    const commit = await commitWorktree(project, info, 'прогресс');
    const names = (await git(info.path, ['show', '--name-only', '--format=', commit])).stdout.trim();
    expect(names).toBe('a.txt');
  });
});

describe('projectChanges и причины — тест 7', () => {
  it('правка — files и branch; detached HEAD — branch: null', async () => {
    await initProject();
    await writeFile(path.join(project, 'README.md'), 'старт\nещё\n', 'utf8');
    await writeFile(path.join(project, 'новый.txt'), 'н\n', 'utf8');

    const changes = await projectChanges(project);
    expect(changes.branch).toBe('main');
    expect(changes.files).toEqual([
      { path: 'README.md', status: 'M', oldPath: null, additions: 1, deletions: 0 },
      { path: 'новый.txt', status: 'A', oldPath: null, additions: 1, deletions: 0 },
    ]);
    expect(changes.stats).toEqual({ additions: 2, deletions: 0 });
    expect(changes.patch).toContain('ещё');
    expect(changes.patch).toContain('н');

    await git(project, ['checkout', '--detach']);
    expect((await projectChanges(project)).branch).toBeNull();
  });

  it('папка без коммитов — no-commits; не под git — not-a-repo', async () => {
    await run('git', ['init', '-b', 'main', project]);
    await expect(projectChanges(project)).rejects.toMatchObject({ reason: 'no-commits' });
    await expect(projectChanges(project)).rejects.toBeInstanceOf(GitStateError);

    const plain = path.join(root, 'plain');
    await mkdir(plain);
    await expect(projectChanges(plain)).rejects.toMatchObject({ reason: 'not-a-repo' });
  });

  it('PATH без git — git-missing', async () => {
    await initProject();
    const emptyBin = path.join(root, 'empty-bin');
    await mkdir(emptyBin);
    const saved = process.env.PATH;
    process.env.PATH = emptyBin;
    try {
      await expect(projectChanges(project)).rejects.toMatchObject({ reason: 'git-missing' });
    } finally {
      process.env.PATH = saved;
    }
  });
});

describe('проект — подкаталог репозитория (тест 8)', () => {
  it('пути от sub, правки вне sub нет', async () => {
    await initProject();
    const sub = path.join(project, 'sub');
    await mkdir(sub);
    await writeFile(path.join(sub, 'a.txt'), '1\n', 'utf8');
    await writeFile(path.join(project, 'top.txt'), 't\n', 'utf8');
    await git(project, ['add', '.']);
    await git(project, ['commit', '-m', 'sub']);
    await writeFile(path.join(sub, 'a.txt'), '2\n', 'utf8');
    await writeFile(path.join(sub, 'новый.txt'), 'н\n', 'utf8');
    await writeFile(path.join(project, 'top.txt'), 't2\n', 'utf8');

    const changes = await projectChanges(sub);
    expect(changes.files.map((file) => file.path)).toEqual(['a.txt', 'новый.txt']);
  });

  it.each(STATE_DIRS)('неотслеживаемый sub/%s/works/w/log.jsonl в базе — baseDirty: false', async (stateName) => {
    await initProject();
    const sub = path.join(project, 'sub');
    await mkdir(sub);
    await writeFile(path.join(sub, 'a.txt'), '1\n', 'utf8');
    await git(project, ['add', '.']);
    await git(project, ['commit', '-m', 'sub']);
    const info = plannedWorktree(sub, 'w-0001', 's-02', 'main', worktreeRoot);
    await createWorktree(sub, info);
    await mkdir(path.join(sub, stateName, 'works', 'w'), { recursive: true });
    await writeFile(path.join(sub, stateName, 'works', 'w', 'log.jsonl'), '{}\n', 'utf8');

    expect((await worktreeDiff(sub, info)).baseDirty).toBe(false);
  });
});

describe.each(STATE_DIRS)('%s/ — не изменения проекта (тест 9)', (stateName) => {
  async function parleyLog(dir: string): Promise<void> {
    await mkdir(path.join(dir, stateName, 'works', 'w-01', 'events'), { recursive: true });
    await writeFile(path.join(dir, stateName, 'works', 'w-01', 'events', 's-01.jsonl'), '{}\n', 'utf8');
  }

  it('в files только a.txt; коммит без каталога состояния', async () => {
    await initProject();
    await parleyLog(project);
    await writeFile(path.join(project, 'a.txt'), 'a\n', 'utf8');

    expect((await projectChanges(project)).files.map((file) => file.path)).toEqual(['a.txt']);

    const { commit } = await commitProject(project, 'коммит папки');
    expect(commit).toMatch(/^[0-9a-f]{40}$/);
    expect((await git(project, ['rev-parse', 'HEAD'])).stdout.trim()).toBe(commit);
    const names = (await git(project, ['show', '--name-only', '--format=', commit])).stdout.trim();
    expect(names).toBe('a.txt');
    expect((await git(project, ['log', '-1', '--pretty=%s'])).stdout.trim()).toBe('коммит папки');
  });

  it('изменён только каталог состояния — NothingToCommitError, коммита нет', async () => {
    await initProject();
    await parleyLog(project);
    const head = (await git(project, ['rev-parse', 'HEAD'])).stdout;

    await expect(commitProject(project, 'пусто')).rejects.toBeInstanceOf(NothingToCommitError);
    await expect(commitProject(project, 'пусто')).rejects.toThrow(`nothing to commit in ${project}`);
    expect((await git(project, ['rev-parse', 'HEAD'])).stdout).toBe(head);
  });

  it('каталог состояния в .gitignore: коммит проходит, изменён только он — NothingToCommitError', async () => {
    await initProject();
    await writeFile(path.join(project, '.gitignore'), `${stateName}/\n`, 'utf8');
    await git(project, ['add', '.gitignore']);
    await git(project, ['commit', '-m', 'игнор']);
    await parleyLog(project);

    await expect(commitProject(project, 'пусто')).rejects.toBeInstanceOf(NothingToCommitError);

    await writeFile(path.join(project, 'a.txt'), 'a\n', 'utf8');
    const { commit } = await commitProject(project, 'с игнором');
    expect((await git(project, ['show', '--name-only', '--format=', commit])).stdout.trim()).toBe('a.txt');
  });

  it('каталог состояния сам себя прячет (`.gitignore` со строкой `*` внутри): коммит проходит, корневой .gitignore не нужен', async () => {
    await initProject();
    await parleyLog(project);
    await writeFile(path.join(project, stateName, '.gitignore'), '*\n', 'utf8');

    expect((await projectChanges(project)).files).toEqual([]);
    await expect(commitProject(project, 'пусто')).rejects.toBeInstanceOf(NothingToCommitError);

    await writeFile(path.join(project, 'a.txt'), 'a\n', 'utf8');
    const { commit } = await commitProject(project, 'с самоигнором');
    expect((await git(project, ['show', '--name-only', '--format=', commit])).stdout.trim()).toBe('a.txt');
  });

  it('проект — подкаталог: подготовленное человеком вне него в коммит не попало и осталось подготовленным', async () => {
    await initProject();
    const sub = path.join(project, 'sub');
    await mkdir(sub);
    await writeFile(path.join(sub, 'a.txt'), '1\n', 'utf8');
    await writeFile(path.join(project, 'top.txt'), 't\n', 'utf8');
    await git(project, ['add', '.']);
    await git(project, ['commit', '-m', 'sub']);
    await writeFile(path.join(sub, 'a.txt'), '2\n', 'utf8');
    await writeFile(path.join(project, 'top.txt'), 't2\n', 'utf8');
    await git(sub, ['add', '../top.txt']);
    await parleyLog(sub);

    const { commit } = await commitProject(sub, 'только sub');
    expect((await git(project, ['show', '--name-only', '--format=', commit])).stdout.trim()).toBe('sub/a.txt');
    expect((await git(project, ['diff', '--cached', '--name-only'])).stdout.trim()).toBe('top.txt');
  });
});

describe('чтение не трогает индекс (тест 10)', () => {
  it('после worktreeDiff и projectChanges индексы побайтно прежние, git diff --cached пуст', async () => {
    await initProject();
    const info = await freshWorktree();
    await writeFile(path.join(info.path, 'untracked.md'), 'u\n', 'utf8');
    await writeFile(path.join(project, 'untracked.md'), 'u\n', 'utf8');
    // Сдвинутое mtime отслеживаемого файла: git без --no-optional-locks
    // освежил бы stat-данные и переписал бы индекс.
    const future = new Date(Date.now() + 60_000);
    await utimes(path.join(project, 'README.md'), future, future);
    await utimes(path.join(info.path, 'README.md'), future, future);

    const indexOf = async (dir: string): Promise<string> =>
      path.resolve(dir, (await git(dir, ['rev-parse', '--git-path', 'index'])).stdout.trim());
    const projectIndex = await indexOf(project);
    const worktreeIndex = await indexOf(info.path);
    const projectBefore = await readFile(projectIndex);
    const worktreeBefore = await readFile(worktreeIndex);

    const diff = await worktreeDiff(project, info);
    const changes = await projectChanges(project);
    // Сдвинутый stat без правки содержимого — не изменение.
    expect(diff.files.map((file) => file.path)).toEqual(['untracked.md']);
    expect(changes.files.map((file) => file.path)).toEqual(['untracked.md']);

    expect((await readFile(projectIndex)).equals(projectBefore)).toBe(true);
    expect((await readFile(worktreeIndex)).equals(worktreeBefore)).toBe(true);
    expect((await git(project, ['diff', '--cached'])).stdout).toBe('');
    expect((await git(info.path, ['diff', '--cached'])).stdout).toBe('');
  });
});

describe('patch: false (тест 11)', () => {
  it('патч пуст, files и stats те же; без параметра — патч как раньше', async () => {
    await initProject();
    const info = await freshWorktree();
    await writeFile(path.join(info.path, 'README.md'), 'старт\nещё\n', 'utf8');
    await writeFile(path.join(info.path, 'new.md'), 'новое\n', 'utf8');

    const full = await worktreeDiff(project, info);
    const bare = await worktreeDiff(project, info, { patch: false });
    expect(full.patch).toContain('ещё');
    expect(full.patch).toContain('новое');
    expect(bare.patch).toBe('');
    expect(bare.files).toEqual(full.files);
    expect(bare.stats).toEqual(full.stats);

    await writeFile(path.join(project, 'README.md'), 'старт\nи тут\n', 'utf8');
    expect((await projectChanges(project, { patch: false })).patch).toBe('');
    expect((await projectChanges(project)).patch).toContain('и тут');
  });
});

describe('исполняемые ключи конфигурации и подложенный .git (раунд fix-final-a, C1)', () => {
  const exists = (file: string): Promise<boolean> =>
    access(file).then(
      () => true,
      () => false,
    );
  /** Маркеры — безвредная запись файла-признака во временном каталоге теста. */
  const fsmonMarker = (): string => path.join(root, 'fsmonitor-ran');
  const filterMarker = (): string => path.join(root, 'filter-ran');

  /** Хук fsmonitor и clean-фильтр: пишут файл-признак; фильтр отдаёт вход как есть. */
  async function markerScripts(): Promise<{ fsmon: string; filter: string }> {
    const fsmon = path.join(root, 'fsmon.sh');
    const filter = path.join(root, 'filter.sh');
    await writeFile(fsmon, `#!/bin/sh\necho "$@" >> '${fsmonMarker()}'\nexit 1\n`, 'utf8');
    await writeFile(filter, `#!/bin/sh\necho clean >> '${filterMarker()}'\nexec cat\n`, 'utf8');
    await chmod(fsmon, 0o755);
    await chmod(filter, 0o755);
    return { fsmon, filter };
  }

  /** Ключи в конфигурации gitdir: после них тест git-помощником не зовёт — он бы сам их исполнил. */
  async function armConfig(gitDirArgs: string[]): Promise<void> {
    const { fsmon, filter } = await markerScripts();
    await run('git', [...gitDirArgs, 'config', 'core.fsmonitor', fsmon]);
    await run('git', [...gitDirArgs, 'config', 'filter.m.clean', filter]);
    await run('git', [...gitDirArgs, 'config', 'filter.m.required', 'true']);
  }

  /** Атрибут фильтра на всё и сдвинутый mtime отслеживаемого файла: status и diff перечитали бы содержимое. */
  async function arm(dir: string): Promise<void> {
    await writeFile(path.join(dir, '.gitattributes'), '* filter=m\n', 'utf8');
    await writeFile(path.join(dir, 'new.md'), 'новое\n', 'utf8');
    const past = new Date('2020-01-01T00:00:00Z');
    await utimes(path.join(dir, 'README.md'), past, past);
  }

  it('чтения worktreeDiff, projectChanges, mergeCheck не исполняют core.fsmonitor и filter.clean проекта', async () => {
    await initProject();
    const info = await freshWorktree();
    await arm(project);
    await arm(info.path);
    await armConfig(['-C', project]);

    const diff = await worktreeDiff(project, info);
    const changes = await projectChanges(project);
    await mergeCheck(project, info);

    expect(await exists(fsmonMarker())).toBe(false);
    expect(await exists(filterMarker())).toBe(false);
    // Сдвинутый mtime без правки содержимого — не изменение; новые файлы — на месте.
    expect(diff.files.map((file) => file.path).sort()).toEqual(['.gitattributes', 'new.md']);
    expect(diff.baseDirty).toBe(true);
    expect(changes.files.map((file) => file.path).sort()).toEqual(['.gitattributes', 'new.md']);
  });

  /** Подложенный gitdir внутри worktree: агент пишет только в свою копию. */
  async function plantGitDir(dir: string): Promise<{ real: string; planted: string }> {
    const real = await readFile(path.join(dir, '.git'), 'utf8');
    const source = path.join(dir, 'evil');
    await run('git', ['init', '-q', '-b', 'main', source]);
    await armConfig(['-C', source]);
    const planted = `gitdir: ${path.join(source, '.git')}\n`;
    await arm(dir);
    await writeFile(path.join(dir, '.git'), planted, 'utf8');
    return { real, planted };
  }

  const corrupt = { reason: 'worktree-corrupt' };

  it('подложенный .git в worktree: diff, commit, merge и discard отказывают worktree-corrupt, git в нём не запущен', async () => {
    await initProject();
    const info = await freshWorktree();
    const { real } = await plantGitDir(info.path);

    await expect(worktreeDiff(project, info)).rejects.toMatchObject(corrupt);
    await expect(worktreeDiff(project, info)).rejects.toBeInstanceOf(GitStateError);
    await expect(worktreeDiff(project, info)).rejects.toThrow(
      `${info.path}: .git does not point to a worktree of the project ${project}`,
    );
    await expect(commitWorktree(project, info, 'сохранить')).rejects.toMatchObject(corrupt);
    await expect(mergeWorktree(project, info, 'влить')).rejects.toMatchObject(corrupt);
    await expect(discardWorktree(project, info)).rejects.toMatchObject(corrupt);
    await expect(discardWorktree(project, info, { force: true })).rejects.toMatchObject(corrupt);

    expect(await exists(fsmonMarker())).toBe(false);
    expect(await exists(filterMarker())).toBe(false);
    expect(await exists(info.path)).toBe(true);

    // Настоящий .git вернулся — всё как прежде.
    await writeFile(path.join(info.path, '.git'), real, 'utf8');
    const diff = await worktreeDiff(project, info, { patch: false });
    expect(diff.files.map((file) => file.path)).toContain('new.md');
  });

  it('.git worktree ведёт в gitdir чужого worktree проекта, стал каталогом или ссылкой — worktree-corrupt', async () => {
    await initProject();
    const info = await freshWorktree();
    const other = plannedWorktree(project, 'w-0001', 's-03', 'main', worktreeRoot);
    await createWorktree(project, other);
    const dotGit = path.join(info.path, '.git');
    const real = await readFile(dotGit, 'utf8');

    await writeFile(dotGit, await readFile(path.join(other.path, '.git'), 'utf8'), 'utf8');
    await expect(worktreeDiff(project, info)).rejects.toMatchObject(corrupt);

    await rm(dotGit);
    await symlink(real.replace(/^gitdir: /, '').trim(), dotGit);
    await expect(worktreeDiff(project, info)).rejects.toMatchObject(corrupt);

    await rm(dotGit);
    await mkdir(dotGit);
    await expect(worktreeDiff(project, info)).rejects.toMatchObject(corrupt);
  });

  it('подложенный .git в чекауте базы (worktree родителя) — ни isDirty, ни merge в нём не запускают git', async () => {
    await initProject();
    const parent = await freshWorktree();
    const child = plannedWorktree(project, 'w-0001', 's-03', parent.branch, worktreeRoot);
    await createWorktree(project, child);
    await writeFile(path.join(child.path, 'feature.md'), 'фича\n', 'utf8');
    await git(child.path, ['add', 'feature.md']);
    await git(child.path, ['commit', '-m', 'фича']);
    await plantGitDir(parent.path);

    await expect(worktreeDiff(project, child)).rejects.toMatchObject(corrupt);
    await expect(mergeWorktree(project, child, 'влить')).rejects.toMatchObject(corrupt);
    expect(await exists(fsmonMarker())).toBe(false);
    expect(await exists(filterMarker())).toBe(false);
  });
});

describe('подмодуль с подложенным gitdir и Commit окна (раунд fix-final-c, п. 5)', () => {
  const marker = (): string => path.join(root, 'sub-filter-ran');
  const exists = (file: string): Promise<boolean> =>
    access(file).then(
      () => true,
      () => false,
    );

  /** Репозиторий-источник подмодуля: один отслеживаемый файл. */
  async function libRepo(): Promise<string> {
    const lib = path.join(root, 'lib');
    await run('git', ['init', '-q', '-b', 'main', lib]);
    await setIdentity(lib);
    await writeFile(path.join(lib, 'f.txt'), 'lib\n', 'utf8');
    await git(lib, ['add', 'f.txt']);
    await git(lib, ['commit', '-m', 'lib']);
    return lib;
  }

  async function addSubmodule(dir: string, lib: string): Promise<void> {
    await git(dir, ['-c', 'protocol.file.allow=always', 'submodule', 'add', '-q', lib, 'sub']);
    await git(dir, ['commit', '-m', 'подмодуль']);
  }

  /**
   * Агент подкладывает `sub/.git` на свой клон с маркерным clean-фильтром и сдвигает mtime
   * отслеживаемого файла подмодуля: дочерний `git status` в подмодуле перечитал бы его фильтром.
   * После подкладки git-помощником теста в этой копии не зовём.
   */
  async function plantSubmoduleGitDir(dir: string, lib: string): Promise<void> {
    const evil = path.join(root, 'evil-sub');
    await run('git', ['clone', '-q', lib, evil]);
    const filter = path.join(root, 'sub-filter.sh');
    await writeFile(filter, `#!/bin/sh\necho clean >> '${marker()}'\nexec cat\n`, 'utf8');
    await chmod(filter, 0o755);
    await git(evil, ['config', 'filter.m.clean', filter]);
    await writeFile(path.join(dir, 'sub', '.gitattributes'), '* filter=m\n', 'utf8');
    await writeFile(path.join(dir, 'sub', '.git'), `gitdir: ${path.join(evil, '.git')}\n`, 'utf8');
    const past = new Date('2020-01-01T00:00:00Z');
    await utimes(path.join(dir, 'sub', 'f.txt'), past, past);
  }

  it('commitWorktree: фильтр подложенного gitdir подмодуля не исполняется, остальное закоммичено, подмодуль — нет', async () => {
    await initProject();
    const lib = await libRepo();
    await addSubmodule(project, lib);
    const info = await freshWorktree();
    await git(info.path, ['-c', 'protocol.file.allow=always', 'submodule', 'update', '--init', '-q']);
    const subHead = (await git(info.path, ['ls-files', '-s', 'sub'])).stdout;
    await plantSubmoduleGitDir(info.path, lib);
    await writeFile(path.join(info.path, 'top.txt'), 'верх\n', 'utf8');

    const commit = await commitWorktree(project, info, 'сохранить');

    expect(await exists(marker())).toBe(false);
    const names = (await git(project, ['show', '--name-only', '--format=', commit])).stdout.trim();
    expect(names).toBe('top.txt');
    // Запись подмодуля в индексе — прежняя: его изменения человек коммитит сам.
    expect((await run('git', ['--git-dir', path.join(project, '.git', 'worktrees', path.basename(info.path)), 'ls-files', '-s', 'sub'])).stdout).toBe(subHead);
  });

  it('commitProject: фильтр подложенного gitdir подмодуля в папке проекта не исполняется', async () => {
    await initProject();
    const lib = await libRepo();
    await addSubmodule(project, lib);
    await plantSubmoduleGitDir(project, lib);
    await writeFile(path.join(project, 'top.txt'), 'верх\n', 'utf8');

    const { commit } = await commitProject(project, 'папка');

    expect(await exists(marker())).toBe(false);
    const names = (await run('git', ['--git-dir', path.join(project, '.git'), 'show', '--name-only', '--format=', commit])).stdout.trim();
    expect(names).toBe('top.txt');
  });
});

describe('много неотслеживаемых (раунд fix-final-c, п. 1)', () => {
  const MANY = 5000;

  /** 5000 новых файлов по 50 в каталоге — как `npm install` без `.gitignore`, только меньше. */
  async function manyUntracked(dir: string): Promise<void> {
    for (let d = 0; d < MANY / 50; d += 1) {
      const sub = path.join(dir, 'pkg', `d${d}`);
      await mkdir(sub, { recursive: true });
      await Promise.all(Array.from({ length: 50 }, (_, f) => writeFile(path.join(sub, `f${f}.js`), `a\nb\n`, 'utf8')));
    }
  }

  /**
   * git через обёртку в PATH, которая считает запуски: число процессов на одно обновление.
   * Обёртка — во временном каталоге теста; настоящий git — тот, что нашёлся в PATH до неё.
   */
  async function countingGit<T>(action: () => Promise<T>): Promise<{ result: T; calls: number; ms: number }> {
    const real = (await run('sh', ['-c', 'command -v git'])).stdout.trim();
    const bin = path.join(root, 'counting-bin');
    const log = path.join(root, 'git-calls');
    await mkdir(bin, { recursive: true });
    await writeFile(path.join(bin, 'git'), `#!/bin/sh\necho x >> '${log}'\nexec '${real}' "$@"\n`, 'utf8');
    await chmod(path.join(bin, 'git'), 0o755);
    await writeFile(log, '', 'utf8');
    const saved = process.env.PATH;
    process.env.PATH = `${bin}${path.delimiter}${saved ?? ''}`;
    const started = performance.now();
    try {
      const result = await action();
      const ms = performance.now() - started;
      const calls = (await readFile(log, 'utf8')).split('\n').filter((line) => line !== '').length;
      return { result, calls, ms };
    } finally {
      process.env.PATH = saved;
    }
  }

  it('worktreeDiff: числа — у первых 500, остальным null и счёт в uncountedUntracked; вызовов git не больше 520', async () => {
    await initProject();
    const info = await freshWorktree();
    await manyUntracked(info.path);

    const { result: diff, calls, ms } = await countingGit(() => worktreeDiff(project, info, { patch: false }));
    console.info(`[замер] worktreeDiff, ${MANY} неотслеживаемых: ${Math.round(ms)} мс, ${calls} вызовов git`);

    expect(diff.files).toHaveLength(MANY);
    expect(diff.files.filter((file) => file.additions !== null)).toHaveLength(500);
    expect(diff.files.slice(0, 500).every((file) => file.additions === 2 && file.deletions === 0)).toBe(true);
    expect(diff.files.slice(500).every((file) => file.status === 'A' && file.additions === null && file.deletions === null)).toBe(true);
    expect(diff.uncountedUntracked).toBe(MANY - 500);
    expect(diff.stats).toEqual({ additions: 1000, deletions: 0 });
    expect(diff.uncommittedPaths).toHaveLength(MANY);
    // Бюджет процессов проверяет ограничение работы независимо от скорости машины.
    // Время выше оставляем диагностикой: загруженный CI выполнял те же 516 вызовов за 5,6 с.
    expect(calls).toBeLessThanOrEqual(520);
  }, 60_000);

  it('projectChanges: тот же предел; меньше 500 неотслеживаемых — все с числами, uncountedUntracked 0', async () => {
    await initProject();
    await manyUntracked(project);

    const { result: changes, calls } = await countingGit(() => projectChanges(project, { patch: false }));
    expect(changes.files.filter((file) => file.additions !== null)).toHaveLength(500);
    expect(changes.uncountedUntracked).toBe(MANY - 500);
    expect(calls).toBeLessThanOrEqual(520);

    await rm(path.join(project, 'pkg'), { recursive: true });
    await writeFile(path.join(project, 'one.txt'), 'x\n', 'utf8');
    const small = await projectChanges(project, { patch: false });
    expect(small.files).toEqual([{ path: 'one.txt', status: 'A', oldPath: null, additions: 1, deletions: 0 }]);
    expect(small.uncountedUntracked).toBe(0);
  }, 60_000);
});

/** Кусок патча одного файла ровно из `bytes` байт (заголовок + строка содержимого из `x`). */
function patchPiece(name: string, bytes: number): string {
  const head = `diff --git a/${name} b/${name}\n`;
  const filler = '+'.repeat(bytes - Buffer.byteLength(head) - 1);
  return `${head}${filler}\n`;
}

const NOTE = /^# parley: patch omitted, too large to show \(\d+ KiB\)$/;

describe('capPatch (C1b-7)', () => {
  it('кусок ровно PATCH_FILE_MAX_BYTES остаётся, на байт больше — заглушка с тем же заголовком', () => {
    const exact = patchPiece('exact.txt', PATCH_FILE_MAX_BYTES);
    expect(Buffer.byteLength(exact)).toBe(PATCH_FILE_MAX_BYTES);
    expect(capPatch(exact)).toBe(exact);

    const over = patchPiece('over.txt', PATCH_FILE_MAX_BYTES + 1);
    const lines = capPatch(over).split('\n');
    expect(lines[0]).toBe('diff --git a/over.txt b/over.txt');
    expect(lines[1]).toMatch(NOTE);
    expect(lines[1]).toBe('# parley: patch omitted, too large to show (401 KiB)');
    expect(lines[2]).toBe('');
  });

  it('сумма не превышает предел, а каждый заменённый файл виден заглушкой', () => {
    const names = Array.from({ length: 12 }, (_, i) => `f${i}.txt`);
    const patch = names.map((name, i) => patchPiece(name, 200 * 1024 + i * 1000)).join('');
    const capped = capPatch(patch);
    const headers = capped.split('\n').filter((line) => line.startsWith('diff --git '));
    expect(headers).toHaveLength(names.length);
    const notes = capped.split('\n').filter((line) => NOTE.test(line));
    expect(notes.length).toBeGreaterThan(0);
    // Всё, что не заглушка, — не больше предела суммы.
    const kept = capped.split(/(?=^diff --git )/m).filter((piece) => !NOTE.test(piece.split('\n')[1] ?? ''));
    const keptBytes = kept.reduce((sum, piece) => sum + Buffer.byteLength(piece), 0);
    expect(keptBytes).toBeLessThanOrEqual(PATCH_TOTAL_MAX_BYTES);
    expect(kept.length + notes.length).toBe(names.length);
  });

  it('префикс до первого заголовка и патч без заголовков остаются как есть', () => {
    expect(capPatch('')).toBe('');
    expect(capPatch('просто текст\n')).toBe('просто текст\n');
    const prefixed = `заметка\n${patchPiece('a.txt', 100)}`;
    expect(capPatch(prefixed)).toBe(prefixed);
  });

  it('строка, похожая на заголовок внутри содержимого, границей не считается', () => {
    const big = '+x'.repeat(PATCH_FILE_MAX_BYTES / 2 + 10);
    // «diff --git» в содержимом файла всегда с префиксом `+`/`-`/` `; \u2028 и \r строку не разделяют.
    const piece = `diff --git a/a.txt b/a.txt\n+diff --git a/fake b/fake\n-diff --git a/fake2 b/fake2\n diff --git a/fake3 b/fake3\n+x\u2028diff --git a/f b/f\r\n+${big}\n`;
    const capped = capPatch(piece);
    const kib = Math.ceil(Buffer.byteLength(piece) / 1024);
    expect(capped.split('\n')).toEqual([
      'diff --git a/a.txt b/a.txt',
      `# parley: patch omitted, too large to show (${kib} KiB)`,
      '',
    ]);
    // Малый файл с теми же строками остаётся целым.
    const small = 'diff --git a/a.txt b/a.txt\n+diff --git a/fake b/fake\n+x\u2028diff --git a/f b/f\r\n';
    expect(capPatch(`${small}${patchPiece('b.txt', 100)}`)).toBe(`${small}${patchPiece('b.txt', 100)}`);
  });

  it('имена с пробелами, кавычками, не-ASCII и переименование: заголовок заглушки целиком из заголовка куска', () => {
    const names = ['с пробелом и юникодом.txt', '"quoted".txt'];
    const rename = `diff --git a/old name.txt b/new name.txt\nsimilarity index 90%\nrename from old name.txt\nrename to new name.txt\n${'+'.repeat(PATCH_FILE_MAX_BYTES)}\n`;
    const patch = `${names.map((name) => patchPiece(name, PATCH_FILE_MAX_BYTES + 5)).join('')}${rename}`;
    const lines = capPatch(patch).split('\n');
    expect(lines.filter((line) => line.startsWith('diff --git '))).toEqual([
      'diff --git a/с пробелом и юникодом.txt b/с пробелом и юникодом.txt',
      'diff --git a/"quoted".txt b/"quoted".txt',
      'diff --git a/old name.txt b/new name.txt',
    ]);
    expect(lines.filter((line) => NOTE.test(line))).toHaveLength(3);
  });
});

describe('огромный неотслеживаемый файл (C1b-7)', () => {
  /** git через обёртку, которая пишет аргументы каждого запуска: был ли запущен git на большом файле. */
  async function loggedGitArgs<T>(action: () => Promise<T>): Promise<{ result: T; log: string }> {
    const real = (await run('sh', ['-c', 'command -v git'])).stdout.trim();
    const bin = path.join(root, 'args-bin');
    const log = path.join(root, 'git-args');
    await mkdir(bin, { recursive: true });
    await writeFile(path.join(bin, 'git'), `#!/bin/sh\necho "$@" >> '${log}'\nexec '${real}' "$@"\n`, 'utf8');
    await chmod(path.join(bin, 'git'), 0o755);
    await writeFile(log, '', 'utf8');
    const saved = process.env.PATH;
    process.env.PATH = `${bin}${path.delimiter}${saved ?? ''}`;
    try {
      const result = await action();
      return { result, log: await readFile(log, 'utf8') };
    } finally {
      process.env.PATH = saved;
    }
  }

  it('worktreeDiff: файл больше предела — в files без чисел, git на нём не запускается, в патче заглушка', async () => {
    await initProject();
    const info = await freshWorktree();
    await writeFile(path.join(info.path, 'big file.bin'), '', 'utf8');
    await truncate(path.join(info.path, 'big file.bin'), UNTRACKED_READ_MAX_BYTES + 1);
    await writeFile(path.join(info.path, 'small.txt'), 'a\nb\n', 'utf8');

    const { result: diff, log } = await loggedGitArgs(() => worktreeDiff(project, info, { patch: true }));

    const big = diff.files.find((file) => file.path === 'big file.bin');
    expect(big).toEqual({ path: 'big file.bin', status: 'A', oldPath: null, additions: null, deletions: null });
    expect(diff.files.find((file) => file.path === 'small.txt')?.additions).toBe(2);
    expect(log).not.toContain('big file.bin');
    expect(log).toContain('small.txt');
    expect(diff.patch).toContain('diff --git a/big file.bin b/big file.bin\n# parley: patch omitted, too large to show (8193 KiB)\n');
    expect(diff.patch).toContain('+a\n+b\n');
  });

  it('projectChanges: то же для папки проекта', async () => {
    await initProject();
    await writeFile(path.join(project, 'big.bin'), '', 'utf8');
    await truncate(path.join(project, 'big.bin'), UNTRACKED_READ_MAX_BYTES + 1);
    const { result: changes, log } = await loggedGitArgs(() => projectChanges(project, { patch: true }));
    expect(changes.files).toEqual([{ path: 'big.bin', status: 'A', oldPath: null, additions: null, deletions: null }]);
    expect(log).not.toContain('big.bin');
    expect(changes.patch).toContain('# parley: patch omitted');
  });

  it('закоммиченный файл больше предела патча: остаётся в files с числами, патч — заглушка', async () => {
    await initProject();
    const info = await freshWorktree();
    const name = 'большой файл.txt';
    await writeFile(path.join(info.path, name), 'строка\n'.repeat(80_000), 'utf8');
    await git(info.path, ['add', '-A']);
    await git(info.path, ['commit', '-m', 'большой']);
    const diff = await worktreeDiff(project, info, { patch: true });
    expect(diff.files.find((file) => file.path === name)).toMatchObject({ additions: 80_000, deletions: 0 });
    expect(diff.patch).toMatch(/# parley: patch omitted, too large to show \(\d+ KiB\)/);
    expect(Buffer.byteLength(diff.patch)).toBeLessThan(2000);
  }, 30_000);
});

describe('worktreeVersion и projectVersion', () => {
  async function versioned() {
    await initProject();
    const info = plannedWorktree(project, 'w-0001', 's-02', 'main', worktreeRoot);
    await createWorktree(project, info);
    return info;
  }

  it('повторный вызов без изменений даёт то же значение', async () => {
    const info = await versioned();
    await writeFile(path.join(info.path, 'a.txt'), 'один\n', 'utf8');
    expect(await worktreeVersion(project, info)).toBe(await worktreeVersion(project, info));
    expect(await projectVersion(project)).toBe(await projectVersion(project));
  });

  it('правка уже изменённого файла с тем же размером и тем же статусом меняет версию', async () => {
    const info = await versioned();
    const file = path.join(info.path, 'README.md');
    await writeFile(file, 'новое\n', 'utf8');
    const before = await worktreeVersion(project, info);
    await writeFile(file, 'иное!\n', 'utf8');
    await utimes(file, new Date(), new Date(Date.now() + 10_000));
    expect((await git(info.path, ['status', '--porcelain'])).stdout.trim()).toBe('M README.md');
    expect(await worktreeVersion(project, info)).not.toBe(before);
  });

  it('новый и удалённый неотслеживаемый файл, коммит меняют версию', async () => {
    const info = await versioned();
    const v0 = await worktreeVersion(project, info);
    await writeFile(path.join(info.path, 'new.txt'), 'x\n', 'utf8');
    const v1 = await worktreeVersion(project, info);
    expect(v1).not.toBe(v0);
    await rm(path.join(info.path, 'new.txt'));
    expect(await worktreeVersion(project, info)).toBe(v0);
    await writeFile(path.join(info.path, 'new.txt'), 'x\n', 'utf8');
    await git(info.path, ['add', 'new.txt']);
    const v2 = await worktreeVersion(project, info);
    expect(v2).not.toBe(v1);
    await git(info.path, ['commit', '-m', 'новый']);
    expect(await worktreeVersion(project, info)).not.toBe(v2);
  });

  it('изменение грязности базы меняет версию worktree', async () => {
    const info = await versioned();
    const clean = await worktreeVersion(project, info);
    await writeFile(path.join(project, 'README.md'), 'правка базы\n', 'utf8');
    expect(await worktreeVersion(project, info)).not.toBe(clean);
  });

  it('projectVersion: правка, новый файл и коммит меняют значение', async () => {
    await initProject();
    const v0 = await projectVersion(project);
    await writeFile(path.join(project, 'u.txt'), '1\n', 'utf8');
    const v1 = await projectVersion(project);
    expect(v1).not.toBe(v0);
    await git(project, ['add', 'u.txt']);
    await git(project, ['commit', '-m', 'u']);
    expect(await projectVersion(project)).not.toBe(v1);
  });

  it('больше VERSION_MAX_PATHS путей — летучая версия, два вызова различаются', async () => {
    const info = await versioned();
    const dir = path.join(info.path, 'many');
    await mkdir(dir);
    const names = Array.from({ length: VERSION_MAX_PATHS + 1 }, (_, index) => `f${index}.txt`);
    for (let from = 0; from < names.length; from += 200) {
      await Promise.all(names.slice(from, from + 200).map((name) => writeFile(path.join(dir, name), '', 'utf8')));
    }
    const first = await worktreeVersion(project, info);
    const second = await worktreeVersion(project, info);
    expect(first.startsWith('volatile:')).toBe(true);
    expect(second.startsWith('volatile:')).toBe(true);
    expect(first).not.toBe(second);
  }, 60_000);

  it('исчезнувшая папка worktree — летучая версия, а не стабильное значение', async () => {
    const info = await versioned();
    await rm(info.path, { recursive: true, force: true });
    expect((await worktreeVersion(project, info)).startsWith('volatile:')).toBe(true);
  });
});

describe('nestedRepoChanges — вложенные копии не-git проекта', () => {
  const exists = (file: string): Promise<boolean> =>
    access(file).then(
      () => true,
      () => false,
    );

  /** Репозиторий `<проект>/<name>` с одним коммитом на ветке `branch`. */
  async function nested(name: string, branch = 'main'): Promise<string> {
    const dir = path.join(project, name);
    await run('git', ['init', '-q', '-b', branch, dir]);
    await setIdentity(dir);
    await commitFile(dir, 'x.ts', 'раз\n');
    return dir;
  }

  async function commitFile(dir: string, name: string, text: string): Promise<void> {
    await writeFile(path.join(dir, name), text, 'utf8');
    await git(dir, ['add', name]);
    await git(dir, ['commit', '-q', '-m', name]);
  }

  const head = async (dir: string, revision = 'HEAD'): Promise<string> =>
    (await git(dir, ['rev-parse', revision])).stdout.trim();

  const only = async () => {
    const { repos } = await nestedRepoChanges(project);
    expect(repos).toHaveLength(1);
    return repos[0]!;
  };

  /** Маркерная программа: пишет файл-признак и отдаёт вход как есть. */
  async function markerScript(name: string, body = 'exec cat'): Promise<{ script: string; marker: string }> {
    const script = path.join(root, `${name}.sh`);
    const marker = path.join(root, `${name}-ran`);
    await writeFile(script, `#!/bin/sh\necho ran >> '${marker}'\n${body}\n`, 'utf8');
    await chmod(script, 0o755);
    return { script, marker };
  }

  it('ветка от main: коммиты, файлы и незакоммиченное с префиксом копии', async () => {
    const a = await nested('a');
    const base = await head(a);
    await git(a, ['checkout', '-q', '-b', 'feat']);
    await commitFile(a, 'done.ts', 'готово\n');
    await writeFile(path.join(a, 'x.ts'), 'раз\nдва\n', 'utf8');
    await writeFile(path.join(a, 'new.ts'), 'новое\n', 'utf8');

    const result = await nestedRepoChanges(project);

    expect(result.truncated).toBe(false);
    expect(result.repos).toHaveLength(1);
    const repo = result.repos[0]!;
    expect(repo).toMatchObject({
      path: 'a',
      kind: 'repo',
      worktreeOf: null,
      branch: 'feat',
      base: 'main',
      mergeBase: base,
      stats: { additions: 3, deletions: 0 },
      uncountedUntracked: 0,
      outsideWorktrees: 0,
      failed: false,
    });
    expect(repo.commits.map((commit) => commit.subject)).toEqual(['done.ts']);
    expect(repo.files.map((file) => [file.path, file.status]).sort()).toEqual([
      ['a/done.ts', 'A'],
      ['a/new.ts', 'A'],
      ['a/x.ts', 'M'],
    ]);
    expect(repo.uncommittedPaths.sort()).toEqual(['a/new.ts', 'a/x.ts']);
  });

  it('переименование: префикс и у oldPath', async () => {
    const a = await nested('a');
    await git(a, ['mv', 'x.ts', 'y.ts']);

    expect((await only()).files).toEqual([{ path: 'a/y.ts', oldPath: 'a/x.ts', status: 'R', additions: 0, deletions: 0 }]);
  });

  it('на самой основной ветке — только незакоммиченное', async () => {
    const a = await nested('a');
    await commitFile(a, 'second.ts', '2\n');
    await writeFile(path.join(a, 'x.ts'), 'правка\n', 'utf8');

    const repo = await only();

    expect(repo).toMatchObject({ branch: 'main', base: 'main', mergeBase: await head(a), commits: [] });
    expect(repo.files.map((file) => file.path)).toEqual(['a/x.ts']);
  });

  it('origin/HEAD главнее main: локальная ветка с тем же именем, без неё — origin/<имя>', async () => {
    const a = await nested('a', 'develop');
    await git(a, ['branch', 'main']);
    await git(a, ['update-ref', 'refs/remotes/origin/develop', 'HEAD']);
    await git(a, ['symbolic-ref', 'refs/remotes/origin/HEAD', 'refs/remotes/origin/develop']);
    await git(a, ['checkout', '-q', '-b', 'feat']);
    await commitFile(a, 'done.ts', 'готово\n');

    expect(await only()).toMatchObject({ base: 'develop', mergeBase: await head(a, 'develop') });

    await git(a, ['branch', '-q', '-D', 'develop']);
    const repo = await only();
    expect(repo.base).toBe('origin/develop');
    expect(repo.commits).toHaveLength(1);
  });

  it('origin/HEAD в никуда — дальше по порядку: master', async () => {
    const a = await nested('a', 'master');
    await git(a, ['symbolic-ref', 'refs/remotes/origin/HEAD', 'refs/remotes/origin/gone']);

    expect(await only()).toMatchObject({ base: 'master', failed: false });
  });

  it('без main, master и origin — base: null, mergeBase = HEAD', async () => {
    const a = await nested('a', 'trunk');
    await writeFile(path.join(a, 'x.ts'), 'правка\n', 'utf8');

    const repo = await only();

    expect(repo).toMatchObject({ branch: 'trunk', base: null, mergeBase: await head(a), commits: [], failed: false });
    expect(repo.files.map((file) => file.path)).toEqual(['a/x.ts']);
  });

  it('нет общего предка с основной веткой — mergeBase = HEAD', async () => {
    const a = await nested('a');
    await git(a, ['checkout', '-q', '--orphan', 'lone']);
    await git(a, ['commit', '-q', '-m', 'сирота']);

    expect(await only()).toMatchObject({ base: 'main', mergeBase: await head(a), commits: [], failed: false });
  });

  it('репозиторий без коммитов: файлы индекса и неотслеживаемые со статусом A', async () => {
    const a = path.join(project, 'a');
    await run('git', ['init', '-q', '-b', 'start', a]);
    await writeFile(path.join(a, 'staged.ts'), 'раз\nдва\n', 'utf8');
    await writeFile(path.join(a, 'removed.ts'), 'было\n', 'utf8');
    await git(a, ['add', 'staged.ts', 'removed.ts']);
    await rm(path.join(a, 'removed.ts'));
    await writeFile(path.join(a, 'loose.ts'), 'три\n', 'utf8');

    const repo = await only();

    expect(repo).toMatchObject({ branch: 'start', base: null, mergeBase: null, commits: [], failed: false });
    expect(repo.files.map((file) => [file.path, file.status, file.additions]).sort()).toEqual([
      ['a/loose.ts', 'A', 1],
      ['a/removed.ts', 'A', 0],
      ['a/staged.ts', 'A', 2],
    ]);
    expect(repo.stats).toEqual({ additions: 3, deletions: 0 });
    expect(repo.uncommittedPaths.sort()).toEqual(['a/loose.ts', 'a/removed.ts', 'a/staged.ts']);
  });

  it('отсоединённая голова — branch: null', async () => {
    const a = await nested('a');
    await git(a, ['checkout', '-q', '--detach']);

    expect(await only()).toMatchObject({ branch: null, base: 'main', failed: false });
  });

  it('worktree — свой пункт со своей веткой; у основной копии его каталог не числится изменением', async () => {
    const a = await nested('a');
    const w = path.join(a, '.worktrees', 'w');
    await git(a, ['worktree', 'add', '-q', '-b', 'fix', w]);
    await git(a, ['worktree', 'add', '-q', '-b', 'away', path.join(root, 'away')]);
    await writeFile(path.join(w, 'x.ts'), 'в копии\n', 'utf8');

    const { repos } = await nestedRepoChanges(project);

    expect(repos.map((repo) => [repo.path, repo.kind, repo.worktreeOf, repo.branch, repo.outsideWorktrees])).toEqual([
      ['a', 'repo', null, 'main', 1],
      ['a/.worktrees/w', 'worktree', 'a', 'fix', 0],
    ]);
    expect(repos[0]).toMatchObject({ files: [], uncommittedPaths: [] });
    expect(repos[1]!.files.map((file) => file.path)).toEqual(['a/.worktrees/w/x.ts']);
    expect(repos[1]!.uncommittedPaths).toEqual(['a/.worktrees/w/x.ts']);
  });

  it('сломанный .git/HEAD второй копии: у неё failed и одно предупреждение, первая отвечает полностью', async () => {
    const a = await nested('a');
    const b = await nested('b');
    await writeFile(path.join(a, 'x.ts'), 'правка\n', 'utf8');
    await writeFile(path.join(b, '.git', 'HEAD'), 'мусор\n', 'utf8');
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});

    try {
      const { repos } = await nestedRepoChanges(project);

      expect(repos[0]).toMatchObject({ path: 'a', failed: false, branch: 'main' });
      expect(repos[0]!.files.map((file) => file.path)).toEqual(['a/x.ts']);
      expect(repos[1]).toEqual({
        path: 'b',
        kind: 'repo',
        worktreeOf: null,
        branch: null,
        base: null,
        mergeBase: null,
        files: [],
        uncommittedPaths: [],
        commits: [],
        stats: { additions: 0, deletions: 0 },
        uncountedUntracked: 0,
        outsideWorktrees: 0,
        failed: true,
      });
      expect(warn).toHaveBeenCalledTimes(1);
      expect(String(warn.mock.calls[0]?.[0])).toContain(b);
    } finally {
      warn.mockRestore();
    }
  });

  it('git нет в PATH — весь вызов отказывает git-missing', async () => {
    await nested('a');
    const saved = process.env.PATH;
    process.env.PATH = path.join(root, 'no-bin');
    try {
      await expect(nestedRepoChanges(project)).rejects.toMatchObject({ name: 'GitStateError', reason: 'git-missing' });
    } finally {
      process.env.PATH = saved;
    }
  });

  it('подложенные core.fsmonitor, filter.clean, textconv, log.showSignature+gpg.program и core.pager не исполняются', async () => {
    const a = await nested('a');
    await git(a, ['checkout', '-q', '-b', 'feat']);
    // Подписанный коммит в диапазоне ветки: без подписи `log.showSignature` не звал бы gpg.
    const gpg = await markerScript(
      'gpg',
      `case "$*" in *-bsau*) echo '[GNUPG:] SIG_CREATED ' >&2; printf -- '-----BEGIN PGP SIGNATURE-----\\n\\nx\\n-----END PGP SIGNATURE-----\\n';; esac`,
    );
    await git(a, ['config', 'gpg.program', gpg.script]);
    await writeFile(path.join(a, 'signed.ts'), 'подпись\n', 'utf8');
    await git(a, ['add', 'signed.ts']);
    await git(a, ['commit', '-q', '-S', '-m', 'подписанный']);
    await git(a, ['config', 'log.showSignature', 'true']);
    await rm(gpg.marker, { force: true });
    await git(a, ['log', '-n', '1', '--format=%H']);
    expect(await exists(gpg.marker)).toBe(true); // обычный `log` gpg зовёт
    await rm(gpg.marker);

    const w = path.join(a, '.worktrees', 'w');
    await git(a, ['worktree', 'add', '-q', '-b', 'fix', w]);
    for (const dir of [a, w]) {
      await writeFile(path.join(dir, '.gitattributes'), '* filter=x diff=x\n', 'utf8');
      await writeFile(path.join(dir, 'x.ts'), 'правка\n', 'utf8');
      await writeFile(path.join(dir, 'new.ts'), 'новое\n', 'utf8');
      const past = new Date('2020-01-01T00:00:00Z');
      await utimes(path.join(dir, 'signed.ts'), past, past);
    }
    const fsmon = await markerScript('fsmon', 'exit 1');
    const filter = await markerScript('filter');
    const textconv = await markerScript('textconv', 'exec cat "$1"');
    const pager = await markerScript('pager');
    await git(a, ['config', 'filter.x.clean', filter.script]);
    await git(a, ['config', 'filter.x.required', 'true']);
    await git(a, ['config', 'diff.x.textconv', textconv.script]);
    await git(a, ['config', 'core.pager', pager.script]);
    await git(a, ['config', 'core.fsmonitor', fsmon.script]);

    const { repos } = await nestedRepoChanges(project);

    for (const { marker } of [gpg, fsmon, filter, textconv, pager]) expect(await exists(marker)).toBe(false);
    expect(repos.map((repo) => repo.failed)).toEqual([false, false]);
    expect(repos[0]!.commits.map((commit) => commit.subject)).toEqual(['подписанный']);
    expect(repos[0]!.files.map((file) => file.path)).toContain('a/x.ts');
  });

  it('фильтр с «=» в имени выключить нельзя: копия failed, а не исполнение; projectChanges такой копии отказывает', async () => {
    const a = await nested('a');
    await nested('b');
    const filter = await markerScript('eq-filter');
    await git(a, ['config', 'filter.x=y.clean', filter.script]);
    await writeFile(path.join(a, '.gitattributes'), '* filter=x=y\n', 'utf8');
    const past = new Date('2020-01-01T00:00:00Z');
    await utimes(path.join(a, 'x.ts'), past, past);
    // Выключатель через `-c` git режет по первому «=» — фильтр исполняется вопреки ему.
    await git(a, ['--no-optional-locks', '-c', 'filter.x=y.clean=', '-c', 'diff.autoRefreshIndex=false', 'diff', '--numstat', 'HEAD']);
    expect(await exists(filter.marker)).toBe(true);
    await rm(filter.marker);
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});

    try {
      const { repos } = await nestedRepoChanges(project);

      expect(repos.map((repo) => [repo.path, repo.failed])).toEqual([
        ['a', true],
        ['b', false],
      ]);
      await expect(projectChanges(a)).rejects.toThrow('cannot be disabled');
      expect(await exists(filter.marker)).toBe(false);
    } finally {
      warn.mockRestore();
    }
  });

  it('partial clone: дозагрузка объекта у подложенного promisor-remote ext:: не запускается', async () => {
    await initProject();
    await git(project, ['config', 'uploadpack.allowFilter', 'true']);
    const source = project;
    project = path.join(root, 'folder');
    const p = path.join(project, 'p');
    await mkdir(project);
    await run('git', ['clone', '-q', '--filter=blob:none', '--no-checkout', `file://${source}`, p]);
    await git(p, ['read-tree', 'HEAD']);
    const remote = await markerScript('remote', 'exit 1');
    await git(p, ['config', 'remote.origin.url', `ext::${remote.script}`]);
    await git(p, ['config', 'protocol.ext.allow', 'always']);
    await writeFile(path.join(p, 'README.md'), 'правка без старого объекта\n', 'utf8');
    await expect(git(p, ['diff', '--numstat', 'HEAD'])).rejects.toThrow();
    expect(await exists(remote.marker)).toBe(true); // обычный `diff` дозагрузку запускает
    await rm(remote.marker);
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});

    try {
      const repo = await only();

      expect(repo.failed).toBe(true);
      expect(await exists(remote.marker)).toBe(false);
    } finally {
      warn.mockRestore();
    }
  });
});
