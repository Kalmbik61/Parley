import { execFile } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  addSession,
  createWork,
  createWorktree,
  GitStateError,
  InvalidRevisionError,
  NothingToCommitError,
  plannedWorktree,
  readMap,
  sessionTag,
  updateMap,
} from '@parley/core';
import type { WorktreeInfo } from '@parley/core';
import type { SessionRef } from '@parley/protocol';
import type { SessionsService } from '../sessions/sessions-service.js';
import { HostError } from '../errors.js';
import { createChangesHandlers } from '../methods/changes.js';
import { createWorktreesHandlers } from '../methods/worktrees.js';
import { createWorktreesService, gitFailure } from './worktrees-service.js';

// Подставной stat: по умолчанию настоящий; тест «папка временно недоступна» велит отказать по пути
// кодом EACCES — на настоящем диске такой отказ стабильно не воспроизвести.
const statFailure = vi.hoisted(() => ({ path: '', code: '' }));
vi.mock('node:fs/promises', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs/promises')>();
  return {
    ...actual,
    stat: (target: string, ...rest: []) =>
      target === statFailure.path
        ? Promise.reject(Object.assign(new Error(`${statFailure.code}: stat ${target}`), { code: statFailure.code }))
        : actual.stat(target, ...rest),
  };
});

// Счётчики настоящих запусков git: дедупликация общего запроса считается по вызовам функций core, а не по ответам.
const coreCalls = vi.hoisted(() => ({ diff: 0, project: 0 }));
vi.mock('@parley/core', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@parley/core')>();
  return {
    ...actual,
    worktreeDiff: (...args: Parameters<typeof actual.worktreeDiff>) => {
      coreCalls.diff += 1;
      return actual.worktreeDiff(...args);
    },
    projectChanges: (...args: Parameters<typeof actual.projectChanges>) => {
      coreCalls.project += 1;
      return actual.projectChanges(...args);
    },
  };
});

const run = promisify(execFile);
const git = (dir: string, args: string[]) => run('git', ['-C', dir, ...args]);

// Машина теста может не иметь глобального user.email/name — коммит без identity
// падает, поэтому она задаётся на каждый репозиторий локально (тот же приём,
// что и в `work/worktree.test.ts` core).
async function setIdentity(dir: string): Promise<void> {
  await git(dir, ['config', 'user.email', 'тест@parley']);
  await git(dir, ['config', 'user.name', 'тест']);
}

let project = '';

beforeEach(async () => {
  project = await mkdtemp(path.join(tmpdir(), 'parley-worktrees-svc-project-'));
  await run('git', ['init', '-b', 'main', project]);
  await setIdentity(project);
  // `.parley/works/<id>/` живёт прямо в каталоге проекта (спецификация
  // 2026-09-02, координация, раздел про `.gitignore`) — без игнора он сделал бы
  // «чистую» базу «грязной» самим своим появлением, а не правкой теста.
  await writeFile(path.join(project, '.gitignore'), '.parley/\n', 'utf8');
  await writeFile(path.join(project, 'README.md'), 'старт\n', 'utf8');
  await git(project, ['add', '.gitignore', 'README.md']);
  await git(project, ['commit', '-m', 'первый']);
});

afterEach(async () => {
  statFailure.path = '';
  await rm(project, { recursive: true, force: true });
});

/** Заявка сессии на диске: карта с worktree, план создан и `createWorktree` уже отработал. */
async function sessionWithWorktree(label = 'бэкенд'): Promise<{ ref: SessionRef; info: WorktreeInfo }> {
  const work = await createWork(project, { title: 'Работа', goal: '' });
  const worktreeRoot = await mkdtemp(path.join(tmpdir(), 'parley-worktrees-svc-root-'));
  let sessionId = '';
  let info!: WorktreeInfo;
  await updateMap(project, work.work.id, (map) => {
    const session = addSession(map, { provider: 'claude', label, task: 'т' });
    sessionId = session.id;
    session.worktree = plannedWorktree(project, work.work.id, session.id, 'main', worktreeRoot);
    info = session.worktree;
  });
  await createWorktree(project, info);
  await updateMap(project, work.work.id, (map) => {
    const session = map.sessions.find((candidate) => candidate.id === sessionId);
    if (session?.worktree !== null && session?.worktree !== undefined) {
      session.worktree.createdAt = new Date().toISOString();
    }
  });
  return { ref: { projectPath: project, workId: work.work.id, sessionId }, info };
}

let stopped: SessionRef[] = [];

/** Сервису для `discard` нужен только `stop` — реального PTY в этих тестах нет. */
function stubSessions(): Pick<SessionsService, 'stop' | 'checkWorktreeGit' | 'afterSweep'> {
  return {
    checkWorktreeGit: async () => {},
    afterSweep: async () => {},
    stop: async (ref) => {
      stopped.push(ref);
    },
  };
}

beforeEach(() => {
  stopped = [];
  coreCalls.diff = 0;
  coreCalls.project = 0;
});

describe('available', () => {
  it('git-проект — true, обычный каталог — false', async () => {
    const service = createWorktreesService(stubSessions());
    expect(await service.available(project)).toBe(true);

    const plain = await mkdtemp(path.join(tmpdir(), 'parley-worktrees-svc-plain-'));
    expect(await service.available(plain)).toBe(false);
    await rm(plain, { recursive: true, force: true });
  });

  it('gitRoot: корень репозитория — true, его подкаталог и обычный каталог — false', async () => {
    const service = createWorktreesService(stubSessions());
    const sub = path.join(project, 'sub');
    await mkdir(sub);
    const plain = await mkdtemp(path.join(tmpdir(), 'parley-worktrees-svc-plain-'));
    try {
      expect({ available: await service.available(project), gitRoot: await service.gitRoot(project) }).toEqual({ available: true, gitRoot: true });
      expect({ available: await service.available(sub), gitRoot: await service.gitRoot(sub) }).toEqual({ available: true, gitRoot: false });
      expect({ available: await service.available(plain), gitRoot: await service.gitRoot(plain) }).toEqual({ available: false, gitRoot: false });
    } finally {
      await rm(plain, { recursive: true, force: true });
    }
  });

  it('метод worktrees.available отдаёт available и gitRoot', async () => {
    const service = createWorktreesService(stubSessions());
    const sub = path.join(project, 'sub');
    await mkdir(sub);
    const { worktreesAvailable } = createWorktreesHandlers({ worktrees: service });
    const call = (projectPath: string) => worktreesAvailable({ projectPath } as never, {} as never);
    expect(await call(project)).toEqual({ available: true, gitRoot: true });
    expect(await call(sub)).toEqual({ available: true, gitRoot: false });
  });
});

describe('метод changes.repos', () => {
  let plain = '';

  beforeEach(async () => {
    plain = await mkdtemp(path.join(tmpdir(), 'parley-worktrees-svc-nested-'));
    for (const name of ['a', 'b']) {
      const repo = path.join(plain, name);
      await run('git', ['init', '-b', 'main', repo]);
      await setIdentity(repo);
      await writeFile(path.join(repo, 'x.txt'), 'старт\n', 'utf8');
      await git(repo, ['add', 'x.txt']);
      await git(repo, ['commit', '-m', 'первый']);
    }
    await writeFile(path.join(plain, 'a', 'x.txt'), 'правка\n', 'utf8');
  });

  afterEach(async () => {
    await rm(plain, { recursive: true, force: true });
  });

  const call = () => {
    const { changesRepos } = createChangesHandlers({ worktrees: createWorktreesService(stubSessions()) });
    return changesRepos({ projectPath: plain } as never, {} as never);
  };

  it('папка с двумя репозиториями — NestedChanges по обоим', async () => {
    const result = await call();
    expect(result.truncated).toBe(false);
    expect(result.repos.map((repo) => ({ path: repo.path, branch: repo.branch, failed: repo.failed }))).toEqual([
      { path: 'a', branch: 'main', failed: false },
      { path: 'b', branch: 'main', failed: false },
    ]);
    expect(result.repos[0]?.uncommittedPaths).toEqual(['a/x.txt']);
    expect(result.repos[1]?.files).toEqual([]);
  });

  it('git нет в PATH — HostError с причиной git-missing', async () => {
    const before = process.env.PATH;
    process.env.PATH = plain;
    try {
      await expect(call()).rejects.toMatchObject({ code: 'internal', data: { reason: 'git-missing' } });
    } finally {
      process.env.PATH = before;
    }
  });
});

describe('diff → commit → merge (5)', () => {
  it('цепочка проходит: коммит убирает uncommitted, влить даёт merge-коммит с двумя родителями', async () => {
    const { ref, info } = await sessionWithWorktree();
    const service = createWorktreesService(stubSessions());

    await writeFile(path.join(info.path, 'draft.md'), 'черновик\n', 'utf8');

    const beforeCommit = await service.diff(ref);
    expect(beforeCommit.uncommitted).toBe(true);
    expect(beforeCommit.files.map((file) => file.path)).toContain('draft.md');

    const commit = await service.commit(ref, 'бэкенд: черновик');
    expect(commit).toMatch(/^[0-9a-f]{40}$/);

    const afterCommit = await service.diff(ref);
    expect(afterCommit.uncommitted).toBe(false);
    expect(afterCommit.patch).toContain('черновик');

    const result = await service.merge(ref);
    expect(result.ok).toBe(true);
    if (result.ok) {
      const parents = (
        await git(project, ['rev-list', '--parents', '-n', '1', result.commit])
      ).stdout.trim().split(' ');
      expect(parents).toHaveLength(3);
    }
    await expect(readFile(path.join(project, 'draft.md'), 'utf8')).resolves.toContain('черновик');
  });

  it('сообщение слияния — «parley: merge S<NN> (<ярлык>) from <ветка>»', async () => {
    const { ref, info } = await sessionWithWorktree('моя фича');
    const service = createWorktreesService(stubSessions());
    await writeFile(path.join(info.path, 'x.md'), 'x\n', 'utf8');
    await git(info.path, ['add', 'x.md']);
    await git(info.path, ['commit', '-m', 'x']);

    const result = await service.merge(ref);
    expect(result.ok).toBe(true);

    const message = (await git(project, ['log', '-1', '--pretty=%s'])).stdout.trim();
    expect(message).toBe(`parley: merge ${sessionTag(ref.sessionId)} (моя фича) from ${info.branch}`);
  });

  it('грязная база — merge отвечает base_dirty', async () => {
    const { ref, info } = await sessionWithWorktree();
    const service = createWorktreesService(stubSessions());
    await writeFile(path.join(info.path, 'x.md'), 'x\n', 'utf8');
    await git(info.path, ['add', 'x.md']);
    await git(info.path, ['commit', '-m', 'x']);
    await writeFile(path.join(project, 'грязь.md'), 'грязь\n', 'utf8');

    const result = await service.merge(ref);
    expect(result).toMatchObject({ ok: false, reason: 'base_dirty' });
  });
});

describe('discard (6)', () => {
  it('останавливает сессию, убирает каталог и ветку, переводит сессию в closed', async () => {
    const { ref, info } = await sessionWithWorktree();
    const service = createWorktreesService(stubSessions());

    await service.discard(ref, false);

    expect(stopped).toContainEqual(ref);
    expect(existsSync(info.path)).toBe(false);
    expect((await git(project, ['branch', '--list', info.branch])).stdout.trim()).toBe('');
    const map = await readMap(ref.projectPath, ref.workId);
    expect(map.sessions.find((s) => s.id === ref.sessionId)?.lifecycle).toBe('closed');
  });

  it('грязный worktree без force — conflict, каталог остаётся', async () => {
    const { ref, info } = await sessionWithWorktree();
    const service = createWorktreesService(stubSessions());
    await writeFile(path.join(info.path, 'черновик.md'), 'черновик\n', 'utf8');

    await expect(service.discard(ref, false)).rejects.toMatchObject({ code: 'conflict' });
    expect(existsSync(info.path)).toBe(true);
  });
});

describe('ветка карты — не ревизия (раунд исправлений 2 куска 8.1)', () => {
  it('merge и discard с веткой-флагом — bad_request, каталог worktree на месте', async () => {
    const { ref, info } = await sessionWithWorktree();
    await updateMap(project, ref.workId, (map) => {
      const session = map.sessions.find((candidate) => candidate.id === ref.sessionId);
      if (session?.worktree !== null && session?.worktree !== undefined) session.worktree.branch = '-c';
    });
    const service = createWorktreesService(stubSessions());

    await expect(service.merge(ref)).rejects.toMatchObject({ code: 'bad_request' });
    await expect(service.discard(ref, true)).rejects.toMatchObject({ code: 'bad_request' });
    expect(existsSync(info.path)).toBe(true);
  });
});

describe('worktree отсутствует (раунд исправлений 8, пункт 1)', () => {
  it('после discard diff/commit/merge/mergeCheck — bad_request с причиной worktree-missing', async () => {
    const { ref, info } = await sessionWithWorktree();
    const service = createWorktreesService(stubSessions());
    await service.discard(ref, false);

    const missing = {
      code: 'bad_request',
      message: `worktree of session ${ref.sessionId} is missing: ${info.path}`,
      data: { reason: 'worktree-missing' },
    };
    await expect(service.diff(ref, false)).rejects.toMatchObject(missing);
    await expect(service.commit(ref, 'm')).rejects.toMatchObject(missing);
    await expect(service.merge(ref)).rejects.toMatchObject(missing);
    await expect(service.mergeCheck(ref)).rejects.toMatchObject(missing);
  });

  it('убранная копия: diff и merge по ветке без папки', async () => {
    const { ref, info } = await sessionWithWorktree();
    const service = createWorktreesService(stubSessions());
    await writeFile(path.join(info.path, 'draft.md'), 'черновик\n', 'utf8');
    await service.commit(ref, 'бэкенд: черновик');
    await git(project, ['worktree', 'remove', '--force', info.path]);
    await updateMap(project, ref.workId, (map) => {
      const session = map.sessions.find((candidate) => candidate.id === ref.sessionId);
      if (session?.worktree) session.worktree.removedAt = new Date().toISOString();
    });

    const diff = await service.diff(ref);
    expect(diff.files.map((file) => file.path)).toContain('draft.md');
    expect(diff.commits).toHaveLength(1);

    const result = await service.merge(ref);
    expect(result.ok).toBe(true);
    await expect(readFile(path.join(project, 'draft.md'), 'utf8')).resolves.toContain('черновик');
  });

  it('Discard после идущей уборки берёт свежую запись', async () => {
    const { ref, info } = await sessionWithWorktree();
    const service = createWorktreesService({
      ...stubSessions(),
      // Уборка заканчивается во время ожидания: копия снята, removedAt записан.
      afterSweep: async () => {
        await git(project, ['worktree', 'remove', '--force', info.path]);
        await updateMap(project, ref.workId, (map) => {
          const session = map.sessions.find((candidate) => candidate.id === ref.sessionId);
          if (session?.worktree) session.worktree.removedAt = new Date().toISOString();
        });
      },
    });

    await expect(service.discard(ref, false)).resolves.toBeUndefined();
    expect((await git(project, ['branch', '--list', info.branch])).stdout.trim()).toBe('');
  });

  it('убранная копия: commit — worktree-missing', async () => {
    const { ref, info } = await sessionWithWorktree();
    const service = createWorktreesService(stubSessions());
    await git(project, ['worktree', 'remove', '--force', info.path]);
    await updateMap(project, ref.workId, (map) => {
      const session = map.sessions.find((candidate) => candidate.id === ref.sessionId);
      if (session?.worktree) session.worktree.removedAt = new Date().toISOString();
    });

    await expect(service.commit(ref, 'm')).rejects.toMatchObject({
      code: 'bad_request',
      data: { reason: 'worktree-missing' },
    });
  });

  it('папку worktree удалили мимо хоста (агент, руками) — diff с той же причиной', async () => {
    const { ref, info } = await sessionWithWorktree();
    const service = createWorktreesService(stubSessions());
    await rm(info.path, { recursive: true, force: true });

    await expect(service.diff(ref, false)).rejects.toMatchObject({
      code: 'bad_request',
      data: { reason: 'worktree-missing' },
    });
  });

  it('stat папки отказал не ENOENT (EACCES) — не worktree-missing, а прежняя ошибка хоста', async () => {
    const { ref, info } = await sessionWithWorktree();
    const service = createWorktreesService(stubSessions());
    Object.assign(statFailure, { path: info.path, code: 'EACCES' });

    const failure = await service.diff(ref, false).then(
      () => null,
      (error: unknown) => error,
    );
    expect(failure).not.toBeNull();
    expect(failure).not.toMatchObject({ data: { reason: 'worktree-missing' } });
  });

  it('на месте папки worktree — файл: worktree-missing', async () => {
    const { ref, info } = await sessionWithWorktree();
    const service = createWorktreesService(stubSessions());
    await rm(info.path, { recursive: true, force: true });
    await writeFile(info.path, 'не каталог\n', 'utf8');

    await expect(service.diff(ref, false)).rejects.toMatchObject({
      code: 'bad_request',
      data: { reason: 'worktree-missing' },
    });
  });
});

describe('подложенный .git в worktree (раунд fix-final-a, C1)', () => {
  it('diff, commit, merge и discard — bad_request с причиной worktree-corrupt; программа подложенного gitdir не запущена', async () => {
    const { ref, info } = await sessionWithWorktree();
    const service = createWorktreesService(stubSessions());
    // Агент пишет только в свою копию: gitdir с core.fsmonitor — внутри неё. Маркер — файл-признак
    // во временном каталоге теста.
    const marker = path.join(info.path, '..', 'fsmonitor-ran');
    const hook = path.join(info.path, 'hook.sh');
    await writeFile(hook, `#!/bin/sh\necho ran >> '${marker}'\nexit 1\n`, { mode: 0o755 });
    const planted = path.join(info.path, 'evil');
    await run('git', ['init', '-q', planted]);
    await git(planted, ['config', 'core.fsmonitor', hook]);
    await writeFile(path.join(info.path, '.git'), `gitdir: ${path.join(planted, '.git')}\n`, 'utf8');

    const corrupt = { code: 'bad_request', data: { reason: 'worktree-corrupt' } };
    await expect(service.diff(ref, false)).rejects.toMatchObject(corrupt);
    await expect(service.commit(ref, 'm')).rejects.toMatchObject(corrupt);
    await expect(service.merge(ref)).rejects.toMatchObject(corrupt);
    await expect(service.discard(ref, true)).rejects.toMatchObject(corrupt);
    expect(existsSync(marker)).toBe(false);
    expect(existsSync(info.path)).toBe(true);
  });
});

describe('без своего worktree', () => {
  it('diff/commit/merge/discard сессии без worktree — bad_request', async () => {
    const work = await createWork(project, { title: 'Работа', goal: '' });
    let sessionId = '';
    await updateMap(project, work.work.id, (map) => {
      sessionId = addSession(map, { provider: 'claude', label: 'a', task: 'т' }).id;
    });
    const ref: SessionRef = { projectPath: project, workId: work.work.id, sessionId };
    const service = createWorktreesService(stubSessions());

    const refusal = { code: 'bad_request', message: `session ${sessionId} has no worktree of its own` };
    await expect(service.diff(ref)).rejects.toMatchObject(refusal);
    await expect(service.commit(ref, 'm')).rejects.toMatchObject(refusal);
    await expect(service.merge(ref)).rejects.toMatchObject(refusal);
    await expect(service.discard(ref, false)).rejects.toMatchObject(refusal);
  });
});


/** Сессия без своего worktree — работает прямо в папке проекта. */
async function plainSession(projectPath = project): Promise<SessionRef> {
  const work = await createWork(projectPath, { title: 'Работа', goal: '' });
  let sessionId = '';
  await updateMap(projectPath, work.work.id, (map) => {
    sessionId = addSession(map, { provider: 'claude', label: 'a', task: 'т' }).id;
  });
  return { projectPath, workId: work.work.id, sessionId };
}

describe('ревью изменений (кусок 8.1)', () => {
  it('diff с patch: false — патч пуст, числа и файлы на месте', async () => {
    const { ref, info } = await sessionWithWorktree();
    const service = createWorktreesService(stubSessions());
    await writeFile(path.join(info.path, 'draft.md'), 'черновик\n', 'utf8');

    const bare = await service.diff(ref, false);
    expect(bare.patch).toBe('');
    expect(bare.files).toEqual([{ path: 'draft.md', status: 'A', oldPath: null, additions: 1, deletions: 0 }]);
    expect(bare.stats).toEqual({ additions: 1, deletions: 0 });
    expect((await service.diff(ref)).patch).toContain('черновик');
  });

  it('два параллельных diff с тем же ref и patch — один запуск worktreeDiff; после конца — новый', async () => {
    const { ref, info } = await sessionWithWorktree();
    const service = createWorktreesService(stubSessions());
    await writeFile(path.join(info.path, 'draft.md'), 'черновик\n', 'utf8');

    const [first, second] = await Promise.all([service.diff(ref, false), service.diff(ref, false)]);
    expect(coreCalls.diff).toBe(1);
    expect(second).toBe(first);
    await service.diff(ref, false);
    expect(coreCalls.diff).toBe(2);
    // Другой patch — другой запрос.
    await Promise.all([service.diff(ref, false), service.diff(ref, true)]);
    expect(coreCalls.diff).toBe(4);
  });

  it('отказавший общий запрос не запоминается: второй вызов стартует заново', async () => {
    const plain = await mkdtemp(path.join(tmpdir(), 'parley-worktrees-svc-plain-'));
    try {
      const ref = await plainSession(plain);
      const service = createWorktreesService(stubSessions());
      const results = await Promise.allSettled([service.projectChanges(ref, false), service.projectChanges(ref, false)]);
      expect(results.map((result) => result.status)).toEqual(['rejected', 'rejected']);
      expect(coreCalls.project).toBe(1);
      await expect(service.projectChanges(ref, false)).rejects.toMatchObject({ code: 'bad_request' });
      expect(coreCalls.project).toBe(2);
    } finally {
      await rm(plain, { recursive: true, force: true });
    }
  });

  it('version и projectVersion: стабильны без правок, меняются после правки', async () => {
    const { ref, info } = await sessionWithWorktree();
    const service = createWorktreesService(stubSessions());
    const before = await service.version(ref);
    expect(await service.version(ref)).toBe(before);
    await writeFile(path.join(info.path, 'draft.md'), 'черновик\n', 'utf8');
    expect(await service.version(ref)).not.toBe(before);
    await expect(service.projectVersion(ref)).rejects.toMatchObject({ code: 'bad_request' });

    const plain = await plainSession();
    const projectBefore = await service.projectVersion(plain);
    expect(await service.projectVersion(plain)).toBe(projectBefore);
    await writeFile(path.join(project, 'README.md'), 'старт\nещё\n', 'utf8');
    expect(await service.projectVersion(plain)).not.toBe(projectBefore);
    await expect(service.version(plain)).rejects.toMatchObject({ code: 'bad_request' });
  });

  it('mergeCheck сессии с worktree — clean; без worktree — bad_request', async () => {
    const { ref, info } = await sessionWithWorktree();
    const service = createWorktreesService(stubSessions());
    await writeFile(path.join(info.path, 'x.md'), 'x\n', 'utf8');
    await git(info.path, ['add', 'x.md']);
    await git(info.path, ['commit', '-m', 'x']);

    expect(await service.mergeCheck(ref)).toEqual({ status: 'clean' });
    await expect(service.mergeCheck(await plainSession())).rejects.toMatchObject({ code: 'bad_request' });
  });

  it('тест 12: changes.* для сессии с worktree — bad_request', async () => {
    const { ref } = await sessionWithWorktree();
    const service = createWorktreesService(stubSessions());

    const refusal = {
      code: 'bad_request',
      message: `session ${ref.sessionId} has its own worktree — see worktrees.diff`,
    };
    await expect(service.projectChanges(ref)).rejects.toMatchObject(refusal);
    await expect(service.commitProject(ref, 'm')).rejects.toMatchObject(refusal);
  });

  it('тест 12: projectChanges и commitProject сессии без worktree; без изменений — conflict', async () => {
    const ref = await plainSession();
    const service = createWorktreesService(stubSessions());

    await expect(service.commitProject(ref, 'пусто')).rejects.toMatchObject({
      code: 'conflict',
      message: 'nothing to commit',
    });

    await writeFile(path.join(project, 'README.md'), 'старт\nещё\n', 'utf8');
    const changes = await service.projectChanges(ref, false);
    expect(changes).toMatchObject({
      patch: '',
      branch: 'main',
      files: [{ path: 'README.md', status: 'M', oldPath: null, additions: 1, deletions: 0 }],
    });

    const { commit } = await service.commitProject(ref, 'папка');
    expect((await git(project, ['rev-parse', 'HEAD'])).stdout.trim()).toBe(commit);
  });

  it('папка не под git — bad_request с причиной not-a-repo', async () => {
    const plain = await mkdtemp(path.join(tmpdir(), 'parley-worktrees-svc-plain-'));
    try {
      const ref = await plainSession(plain);
      const service = createWorktreesService(stubSessions());
      await expect(service.projectChanges(ref)).rejects.toMatchObject({
        code: 'bad_request',
        data: { reason: 'not-a-repo' },
      });
    } finally {
      await rm(plain, { recursive: true, force: true });
    }
  });
});

describe('gitFailure (тест 13)', () => {
  it('git-missing — internal с причиной; not-a-repo и no-commits — bad_request', () => {
    const missing = gitFailure(new GitStateError('git-missing', 'нет git'));
    expect(missing).toBeInstanceOf(HostError);
    expect(missing).toMatchObject({ code: 'internal', data: { reason: 'git-missing' } });
    expect(gitFailure(new GitStateError('not-a-repo', 'x'))).toMatchObject({
      code: 'bad_request',
      data: { reason: 'not-a-repo' },
    });
    expect(gitFailure(new GitStateError('no-commits', 'x'))).toMatchObject({
      code: 'bad_request',
      data: { reason: 'no-commits' },
    });
  });

  it('NothingToCommitError — conflict; прочее — internal без data', () => {
    expect(gitFailure(new NothingToCommitError('пусто'))).toMatchObject({ code: 'conflict', message: 'nothing to commit' });
    const revision = gitFailure(new InvalidRevisionError('не имя ревизии: "-c"'));
    expect(revision).toMatchObject({ code: 'bad_request' });
    expect(revision.data).toBeUndefined();
    const other = gitFailure(new Error('сбой'));
    expect(other).toMatchObject({ code: 'internal', message: 'сбой' });
    expect(other.data).toBeUndefined();
  });
});
