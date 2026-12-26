/** Git флоу (7.3в): только настоящие временные репозитории. */
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { appendFileSync, chmodSync, existsSync, mkdirSync, readFileSync, renameSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { mkdtemp, readdir, realpath, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { createWorktree, plannedWorktree, type WorktreeInfo } from '@parley/core';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { claimCopy, copyLeftovers, discardFlowCopy, inspectCopy, issueBranch, mergePart, moveFlowHead, readCommit, readFlowHead, removeFlowCopy, removeUnclaimedCopy, saveArtifacts, takeSnapshot, trackedChanges, type SnapshotInput } from './git.js';

// Каждый тест запускает десятки процессов git.
vi.setConfig({ testTimeout: 30_000, hookTimeout: 30_000 });

let root = '';
let project = '';
let copy: WorktreeInfo;

const git = (cwd: string, ...args: string[]): string => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.invalid', '-c', 'protocol.file.allow=always', '-C', cwd, ...args],
  { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
const write = (dir: string, name: string, body: string): void => {
  mkdirSync(path.dirname(path.join(dir, name)), { recursive: true });
  writeFileSync(path.join(dir, name), body);
};
const files = (sha: string): string[] => git(project, 'ls-tree', '-r', '-z', '--name-only', sha).split('\0').filter(Boolean);
const show = (sha: string, name: string): string => execFileSync('git', ['-C', project, 'show', `${sha}:${name}`], { encoding: 'utf8' });

async function newCopy(session = 's-01', base = git(project, 'rev-parse', 'HEAD')): Promise<WorktreeInfo> {
  const info = plannedWorktree(project, 'w-01', session, base, path.join(root, 'copies'));
  await createWorktree(project, info);
  await claimCopy(project, info);
  return info;
}
const input = (over: Partial<SnapshotInput> = {}): SnapshotInput => ({
  projectPath: project, copy, runId: 'run-1', attemptId: 'dev-1', number: 1, head: over.head ?? git(copy.path, 'rev-parse', 'HEAD'),
  author: { name: 'Parley', email: 'agent@parley.local' }, date: '2026-12-25T10:00:00.000Z', message: 'Stage result', ...over,
});
const snapshot = { runId: 'run-1', attemptId: 'dev-1', number: 1 };
async function taken(over: Partial<SnapshotInput> = {}): Promise<string> {
  const result = await takeSnapshot(input(over));
  if (result.status !== 'taken') throw new Error(JSON.stringify(result));
  return result.sha;
}

beforeEach(async () => {
  root = await realpath(await mkdtemp(path.join(tmpdir(), 'parley flow-')));
  vi.stubEnv('HOME', root);
  project = path.join(root, 'проект 1');
  mkdirSync(project);
  git(project, 'init', '-q', '-b', 'main');
  write(project, 'a.txt', 'a\n');
  write(project, 'old name.txt', 'renamed content\n');
  write(project, 'gone.txt', 'gone\n');
  write(project, 'kept.txt', 'kept\n');
  write(project, '.gitignore', 'ignored/\n*.log\n');
  git(project, 'add', '-A');
  git(project, 'commit', '-q', '-m', 'base');
  copy = await newCopy();
});
afterEach(async () => {
  vi.unstubAllEnvs();
  await rm(root, { recursive: true, force: true });
});

describe('снимок', () => {
  it('собирает коммиты, индекс и файлы одним коммитом поверх базы; проект и копия не меняются, хуки не запускаются', async () => {
    write(project, 'human.txt', 'незакоммиченное человека');
    write(project, 'a.txt', 'правка человека\n');
    git(project, 'add', 'a.txt');
    const before = [git(project, 'status', '--porcelain'), git(project, 'rev-parse', 'HEAD'), git(project, 'branch', '--list', 'main')];
    for (const hook of ['pre-commit', 'post-index-change', 'reference-transaction']) {
      const file = path.join(project, '.git', 'hooks', hook);
      mkdirSync(path.dirname(file), { recursive: true });
      writeFileSync(file, `#!/bin/sh\ntouch '${root}/hook-ran'\n`, { mode: 0o755 });
    }

    write(copy.path, 'committed.txt', 'c\n');
    git(copy.path, '-c', 'core.hooksPath=/dev/null', 'add', 'committed.txt');
    git(copy.path, '-c', 'core.hooksPath=/dev/null', 'commit', '-q', '-m', 'agent commit');
    write(copy.path, 'x.log', 'forced\n');
    write(copy.path, 'a.txt', 'staged\n');
    git(copy.path, '-c', 'core.hooksPath=/dev/null', 'add', '-f', 'x.log', 'a.txt');
    write(copy.path, 'a.txt', 'final\n');
    write(copy.path, 'папка с пробелом/новый файл.txt', 'n\n');
    write(copy.path, 'ignored/build.txt', 'b\n');
    renameSync(path.join(copy.path, 'old name.txt'), path.join(copy.path, 'new name.txt'));
    rmSync(path.join(copy.path, 'gone.txt'));
    git(copy.path, '-c', 'core.hooksPath=/dev/null', 'rm', '-q', '--cached', 'kept.txt');
    const status = git(copy.path, 'status', '--porcelain');
    rmSync(path.join(root, 'hook-ran'), { force: true });

    const sha = await taken();
    expect(existsSync(path.join(root, 'hook-ran'))).toBe(false);
    expect(files(sha).sort()).toEqual(['.gitignore', 'a.txt', 'committed.txt', 'kept.txt', 'new name.txt', 'x.log', 'папка с пробелом/новый файл.txt'].sort());
    expect(show(sha, 'a.txt')).toBe('final\n');
    expect(git(project, 'rev-parse', `${sha}^`)).toBe(copy.base);
    expect(git(project, 'log', '-1', '--format=%an|%s', sha)).toBe('Parley|Stage result');
    expect(git(project, 'rev-parse', 'refs/parley/flow/run-1/dev-1/1-head')).toBe(git(copy.path, 'rev-parse', 'HEAD'));
    expect(show('refs/parley/flow/run-1/dev-1/1-index', 'a.txt')).toBe('staged\n');
    expect(git(copy.path, 'status', '--porcelain')).toBe(status);
    expect([git(project, 'status', '--porcelain'), git(project, 'rev-parse', 'HEAD'), git(project, 'branch', '--list', 'main')]).toEqual(before);
  });

  it('файлы хуков на любой глубине снимок не берёт; добавленное исполнителем в git называет, и копия ждёт человека', async () => {
    write(project, '.omc/tracked.json', 'v1\n');
    git(project, 'add', '-A');
    git(project, 'commit', '-q', '-m', 'hook file');
    copy = await newCopy('s-02');
    write(copy.path, '.omc/project-memory.json', '{}');
    write(copy.path, 'packages/core/.omc/state.json', '{}');
    write(copy.path, '.nx/workspace-data/cache.db', 'cache');
    appendFileSync(path.join(project, '.git/info/exclude'), '\n.omx/\n');
    write(copy.path, 'packages/.omx/state.json', '{}');
    symlinkSync(root, path.join(copy.path, 'packages/.omc'));
    expect(await taken()).toBe(copy.base);
    expect(await removeFlowCopy(project, copy, snapshot)).toEqual({ removed: true, branchDeleted: true });

    copy = await newCopy('s-03');
    write(copy.path, 'a.txt', 'one\n');
    write(copy.path, '.claude/commands/check.md', 'check\n');
    write(copy.path, 'sub/.omc/committed.md', 'committed\n');
    git(copy.path, 'add', '-A');
    git(copy.path, 'commit', '-q', '-m', 'agent');
    write(copy.path, '.omx/staged.json', '{}');
    write(copy.path, '.omc/gone.json', 'gone');
    git(copy.path, 'add', '-f', '.omx/staged.json', '.omc/gone.json');
    rmSync(path.join(copy.path, '.omc/gone.json'));
    write(copy.path, '.omc/tracked.json', 'v2\n');
    write(copy.path, '.omc/noise.json', '{}');
    const excluded = ['.omc/tracked.json', '.omx/staged.json', 'sub/.omc/committed.md'];
    const result = await takeSnapshot(input({ number: 2 }));
    expect(result).toMatchObject({ status: 'taken', excluded });
    expect(git(project, 'diff', '--name-only', copy.base, result.status === 'taken' ? result.sha : '').split('\n')).toEqual(['.claude/commands/check.md', 'a.txt']);
    // Отслеживаемый файл хука сохранён в ссылке и копию не держит.
    expect(show('refs/parley/flow/run-1/dev-1/2-tree', '.omc/tracked.json')).toBe('v2\n');
    expect(await removeFlowCopy(project, copy, { ...snapshot, number: 2 })).toEqual({ removed: false, reason: 'excluded', files: excluded.slice(1) });
    expect(await copyLeftovers(project, copy, { ...snapshot, number: 2 })).toEqual(excluded);
    const head = git(copy.path, 'rev-parse', 'HEAD');
    await discardFlowCopy(project, copy, { runId: 'run-1', attemptId: 'dev-1' });
    expect([existsSync(copy.path), await readCommit(project, `refs/heads/${copy.branch}`), await readCommit(project, 'refs/parley/flow/run-1/dev-1/left')]).toEqual([false, null, head]);

    copy = await newCopy('s-05');
    write(copy.path, '.omc/tracked.json', 'v3\n');
    expect(await takeSnapshot(input({ number: 3 }))).toMatchObject({ status: 'taken', sha: copy.base, excluded: ['.omc/tracked.json'] });
    expect(await removeFlowCopy(project, copy, { ...snapshot, number: 3 })).toEqual({ removed: true, branchDeleted: true });

    copy = await newCopy('s-04');
    write(copy.path, 'sub/.omc/project-memory.json', '{}');
    expect(await removeFlowCopy(project, copy, 'none')).toEqual({ removed: true, branchDeleted: true });
  });

  it('новое под .gitignore уборка называет и оставляет, а зависимости, сборку и журналы — нет', async () => {
    write(copy.path, '.gitignore', 'node_modules/\ndist/\n*.log\n.env\nlocal/\n.claude/\n.agents/\n');
    for (const name of ['node_modules/x/i.js', 'packages/new/node_modules/y.js', 'dist/new.js', 'debug.log', '.claude/settings.local.json', '.claude/skills/parley/SKILL.md', '.agents/skills/parley/SKILL.md']) write(copy.path, name, 'x');
    await taken();
    expect(await removeFlowCopy(project, copy, snapshot)).toEqual({ removed: true, branchDeleted: true });

    copy = await newCopy('s-02');
    appendFileSync(path.join(project, '.git/info/exclude'), '\n.env\nlocal/\n.claude/\n');
    write(copy.path, '.env', 'KEY=1');
    write(copy.path, 'local/data.json', '{}');
    write(copy.path, '.claude/commands/mine.md', 'mine');
    const kept = { removed: false, reason: 'excluded', files: ['.claude/commands/mine.md', '.env', 'local/data.json'] };
    expect(await removeFlowCopy(project, copy, 'none')).toEqual(kept);
    await taken({ number: 2 });
    expect(await removeFlowCopy(project, copy, { ...snapshot, number: 2 })).toEqual(kept);
    expect(await removeFlowCopy(project, copy, { ...snapshot, number: 2, discardExcluded: true })).toEqual({ removed: true, branchDeleted: true });
  });

  it('под .gitignore: принесённое из проекта без правок не называет, изменённое — называет; build под src — исходники', async () => {
    appendFileSync(path.join(project, '.git/info/exclude'), '\n.env\n.env.test\nlocal/\nbuild/\nout-tsc/\n');
    for (const at of [project, copy.path]) {
      write(at, '.env', 'KEY=1');
      write(at, '.env.test', 'KEY=1');
      write(at, 'local/deep/same.json', '{}');
      write(at, 'local/deep/edited.json', '{}');
    }
    write(copy.path, 'build/main.js', 'x');
    write(copy.path, 'packages/desktop/out-tsc/a.js', 'x');
    await taken();
    expect(await copyLeftovers(project, copy, snapshot)).toEqual([]);
    write(copy.path, '.env.test', 'KEY=2');
    write(copy.path, 'local/deep/edited.json', '[]');
    write(copy.path, 'src/build/plan.ts', 'x');
    const files = ['.env.test', 'local/deep/edited.json', 'src/build/plan.ts'];
    expect(await copyLeftovers(project, copy, snapshot)).toEqual(files);
    expect(await removeFlowCopy(project, copy, snapshot)).toMatchObject({ removed: false, reason: 'excluded' });
    for (const [name, text] of [['.env.test', 'KEY=1'], ['local/deep/edited.json', '{}']] as const) write(copy.path, name, text);
    rmSync(path.join(copy.path, 'src'), { recursive: true });
    expect(await removeFlowCopy(project, copy, snapshot)).toEqual({ removed: true, branchDeleted: true });
  });

  it('внутри закрытой папки данных называет и out, и журналы, кроме кэшей; непрочитанную папку — одной строкой', async () => {
    appendFileSync(path.join(project, '.git/info/exclude'), '\ndata/\nout/\n*.log\n');
    for (const name of ['data/out/result.csv', 'data/logs/run.jsonl', 'data/report.log', 'data/node_modules/x.js', 'data/closed/x', 'out/main.js', 'debug.log']) write(copy.path, name, 'x');
    const closed = path.join(copy.path, 'data/closed');
    chmodSync(closed, 0);
    const files = ['data/closed', 'data/logs/run.jsonl', 'data/out/result.csv', 'data/report.log'];
    expect(await copyLeftovers(project, copy, null)).toEqual(files);
    const kept = await removeFlowCopy(project, copy, 'none');
    chmodSync(closed, 0o755);
    expect(kept).toMatchObject({ removed: false, reason: 'excluded', files: expect.arrayContaining(files) });
  });

  it('сборку и журналы пропускает, только если их называет само правило', async () => {
    appendFileSync(path.join(project, '.gitignore'), '\ndata/*\n*.csv\n/packages/*/dist/*\n[Bb]in/\nnpm-debug.log*\nbuild/\n');
    git(project, 'commit', '-qam', 'rules');
    copy = await newCopy('s-02');
    for (const name of ['packages/a/dist/x.js', 'bin/app', 'npm-debug.log', 'lib/build/x.js']) write(copy.path, name, 'x');
    expect(await copyLeftovers(project, copy, null)).toEqual([]);
    const files = ['data/a.csv', 'data/out/result.csv', 'data/report.log', 'reports/out/a.csv'];
    for (const name of files) write(copy.path, name, 'x');
    expect(await copyLeftovers(project, copy, null)).toEqual(files);
  });

  it('повтор берёт ту же ссылку и копию не читает; без изменений снимок — сама база', async () => {
    write(copy.path, 'a.txt', 'one\n');
    const { head } = input();
    const sha = await taken();
    write(copy.path, 'a.txt', 'two\n');
    expect(await taken()).toBe(sha);
    rmSync(copy.path, { recursive: true });
    expect(await taken({ head })).toBe(sha);
    await expect(taken({ head: sha })).rejects.toMatchObject({ code: 'ref-taken' });

    copy = await newCopy('s-02');
    expect(await takeSnapshot(input({ attemptId: 'dev-2' }))).toEqual({ status: 'taken', sha: copy.base, changed: false, excluded: [] });
  });

  it('обрыв до ссылки на снимок: повтор даёт тот же коммит; копия изменилась — видны обе версии', async () => {
    write(copy.path, 'a.txt', 'one\n');
    git(copy.path, 'add', 'a.txt');
    const recorded = input();
    const sha = await taken();
    git(project, 'update-ref', '-d', 'refs/parley/flow/run-1/dev-1/1');
    expect(await taken()).toBe(sha);

    git(project, 'update-ref', '-d', 'refs/parley/flow/run-1/dev-1/1');
    // Правка только на диске: подготовленное дерево уже сохранено, чужой текст за работу агента не выдаём.
    const files = git(project, 'rev-parse', 'refs/parley/flow/run-1/dev-1/1-tree');
    write(copy.path, 'a.txt', 'human\n');
    expect(await takeSnapshot(recorded)).toMatchObject({ status: 'contested', items: [{ kind: 'changed', before: files }] });
    expect(show(files, 'a.txt')).toBe('one\n');
    expect(await removeFlowCopy(project, copy, snapshot)).toEqual({ removed: false, reason: 'changed', changed: ['files'] });

    const index = git(project, 'rev-parse', 'refs/parley/flow/run-1/dev-1/1-index');
    write(copy.path, 'a.txt', 'late\n');
    git(copy.path, 'add', 'a.txt');
    const result = await takeSnapshot(recorded);
    expect(result).toMatchObject({ status: 'contested', items: [{ kind: 'changed', before: index }] });
    expect(result.status === 'contested' && show(result.items[0]!.after!, 'a.txt')).toBe('late\n');
    git(copy.path, 'commit', '-q', '-m', 'late');
    expect(await takeSnapshot(recorded)).toMatchObject({ status: 'contested', items: [{ kind: 'changed', before: recorded.head, after: git(copy.path, 'rev-parse', 'HEAD') }] });
    expect(await readCommit(project, 'refs/parley/flow/run-1/dev-1/1')).toBeNull();
    // Новый номер — новый снимок.
    expect(show(await taken({ number: 2 }), 'a.txt')).toBe('late\n');
  });

  it('чужой коммит под ссылкой снимка не засчитывается, даже если он от той же базы', async () => {
    write(copy.path, 'a.txt', 'agent\n');
    const foreign = git(project, 'commit-tree', `${copy.base}^{tree}`, '-p', copy.base, '-m', 'foreign');
    git(project, 'update-ref', 'refs/parley/flow/run-1/dev-1/1', foreign);
    await expect(takeSnapshot(input())).rejects.toMatchObject({ code: 'ref-taken' });
    await expect(removeFlowCopy(project, copy, snapshot)).rejects.toMatchObject({ code: 'ref-taken' });
    git(project, 'update-ref', '-d', 'refs/parley/flow/run-1/dev-1/1');
    await taken();
    git(project, 'update-ref', 'refs/parley/flow/run-1/dev-1/1', foreign);
    await expect(takeSnapshot(input())).rejects.toMatchObject({ code: 'ref-taken' });
    expect(readFileSync(path.join(copy.path, 'a.txt'), 'utf8')).toBe('agent\n');
  });

  it('содержимое только в индексе — вопрос; обычные правка, создание, удаление и переименование — нет', async () => {
    write(copy.path, 'only.txt', 'nowhere else\n');
    write(copy.path, 'moved.txt', 'moved\n');
    git(copy.path, 'add', '-A');
    rmSync(path.join(copy.path, 'only.txt'));
    renameSync(path.join(copy.path, 'moved.txt'), path.join(copy.path, 'moved 2.txt'));
    rmSync(path.join(copy.path, 'gone.txt'));
    expect(await takeSnapshot(input())).toEqual({ status: 'contested', items: [{ kind: 'index-only', path: 'only.txt' }] });
    const sha = await taken({ accepted: [{ kind: 'index-only', path: 'only.txt' }] });
    expect(files(sha)).not.toContain('only.txt');
    expect(show('refs/parley/flow/run-1/dev-1/1-index', 'only.txt')).toBe('nowhere else\n');
  });

  it('чужая ветка, переписанная история и нечитаемый индекс — вопрос, а не потеря', async () => {
    write(copy.path, 'a.txt', 'x\n');
    git(copy.path, 'checkout', '-q', '-b', 'elsewhere');
    expect(await takeSnapshot(input())).toEqual({ status: 'contested', items: [{ kind: 'branch', path: null }] });

    copy = await newCopy('s-02');
    git(copy.path, 'checkout', '-q', '--orphan', 'tmp');
    git(copy.path, 'commit', '-q', '-m', 'rewritten');
    git(copy.path, 'branch', '-q', '-M', copy.branch);
    expect(await takeSnapshot(input({ attemptId: 'dev-2' }))).toEqual({ status: 'contested', items: [{ kind: 'history', path: null }] });

    copy = await newCopy('s-03');
    write(copy.path, 'a.txt', 'kept\n');
    writeFileSync(path.join(git(copy.path, 'rev-parse', '--absolute-git-dir'), 'index'), 'broken');
    expect(await takeSnapshot(input({ attemptId: 'dev-3' }))).toEqual({ status: 'contested', items: [{ kind: 'index', path: null }] });
    expect(show(await taken({ attemptId: 'dev-3', accepted: [{ kind: 'index', path: null }] }), 'a.txt')).toBe('kept\n');
  });

  it('незавершённое слияние и правки под assume-unchanged попадают в снимок', async () => {
    git(copy.path, 'checkout', '-q', '-b', 'side');
    write(copy.path, 'a.txt', 'side\n');
    git(copy.path, 'commit', '-qam', 'side');
    git(copy.path, 'checkout', '-q', copy.branch);
    write(copy.path, 'a.txt', 'ours\n');
    git(copy.path, 'commit', '-qam', 'ours');
    expect(() => git(copy.path, 'merge', '-q', 'side')).toThrow();
    git(copy.path, 'update-index', '--assume-unchanged', 'kept.txt');
    write(copy.path, 'kept.txt', 'hidden edit\n');
    const sha = await taken();
    expect(show(sha, 'a.txt')).toContain('<<<<<<<');
    expect(show(sha, 'kept.txt')).toBe('hidden edit\n');
  });

  it('фильтр проекта действует; упавший обязательный фильтр — ошибка без ссылки на снимок', async () => {
    write(copy.path, '.gitattributes', '*.big filter=fake\n');
    write(copy.path, 'data.big', 'payload\n');
    git(project, 'config', 'filter.fake.clean', "sed 's/payload/pointer/'");
    git(project, 'config', 'filter.fake.required', 'true');
    expect(show(await taken(), 'data.big')).toBe('pointer\n');

    write(copy.path, 'data.big', 'payload 2\n');
    git(project, 'config', 'filter.fake.clean', 'false');
    await expect(takeSnapshot(input({ number: 2 }))).rejects.toThrow();
    expect(await readCommit(project, 'refs/parley/flow/run-1/dev-1/2')).toBeNull();
    expect(existsSync(copy.path)).toBe(true);
  });

  it('вложенный репозиторий и изменённый подмодуль — вопрос; нетронутый подмодуль — нет, его программы не запускаются', async () => {
    const library = path.join(root, 'library');
    mkdirSync(library);
    git(library, 'init', '-q', '-b', 'main');
    write(library, 'lib.txt', 'v1\n');
    git(library, 'add', '-A');
    git(library, 'commit', '-q', '-m', 'v1');
    git(project, 'submodule', '--quiet', 'add', library, 'sub');
    git(project, 'commit', '-q', '-m', 'submodule');
    copy = await newCopy('s-02');
    write(copy.path, 'a.txt', 'x\n');
    const link = git(project, 'rev-parse', 'HEAD:sub');
    expect(git(project, 'rev-parse', `${await taken()}:sub`)).toBe(link);

    git(copy.path, 'submodule', '--quiet', 'update', '--init');
    const sub = path.join(copy.path, 'sub');
    git(sub, 'config', 'filter.evil.clean', `touch '${root}/evil'; cat`);
    write(git(sub, 'rev-parse', '--absolute-git-dir'), 'info/attributes', '* filter=evil\n');
    expect(git(project, 'rev-parse', `${await taken({ number: 2 })}:sub`)).toBe(link);

    // После снимка: своё есть только в индексе подмодуля, в его коммите или stash, либо индекс не читается.
    const second = { ...snapshot, number: 2 };
    const kept = { removed: false, reason: 'changed', changed: ['files'] };
    const subIndex = path.join(git(sub, 'rev-parse', '--absolute-git-dir'), 'index');
    const clean = readFileSync(subIndex);
    git(sub, 'config', '--unset', 'filter.evil.clean');
    write(sub, 'lib.txt', 'staged only\n');
    git(sub, 'add', 'lib.txt');
    write(sub, 'lib.txt', 'v1\n');
    expect(git(sub, 'status', '--porcelain')).toBe('MM lib.txt');
    expect(await removeFlowCopy(project, copy, second)).toEqual(kept);
    expect(await takeSnapshot(input({ number: 9 }))).toMatchObject({ status: 'contested', items: [{ kind: 'submodule', path: 'sub' }] });
    writeFileSync(subIndex, 'broken');
    expect(await removeFlowCopy(project, copy, second)).toEqual(kept);
    writeFileSync(subIndex, clean);
    git(sub, 'branch', 'mine', git(sub, 'commit-tree', 'HEAD^{tree}', '-p', 'HEAD', '-m', 'mine'));
    expect(await removeFlowCopy(project, copy, second)).toEqual(kept);
    git(sub, 'branch', '-D', 'mine');
    write(sub, 'lib.txt', 'stashed\n');
    git(sub, 'stash', '-q');
    expect(await removeFlowCopy(project, copy, second)).toEqual(kept);
    git(sub, 'stash', 'drop', '-q');
    git(sub, 'config', 'filter.evil.clean', `touch '${root}/evil'; cat`);
    expect(git(project, 'rev-parse', `${await taken({ number: 7 })}:sub`)).toBe(link);

    write(sub, 'lib.txt', 'v2\n');
    write(copy.path, 'nested/inner/file.txt', 'n\n');
    git(path.join(copy.path, 'nested/inner'), 'init', '-q');
    rmSync(path.join(root, 'evil'), { force: true });
    const items = [{ kind: 'submodule' as const, path: 'sub' }, { kind: 'repository' as const, path: 'nested/inner' }];
    expect(await takeSnapshot(input({ number: 3 }))).toEqual({ status: 'contested', items });
    expect(existsSync(path.join(root, 'evil'))).toBe(false);
    const sha = await taken({ number: 3, accepted: items });
    expect(files(sha)).not.toContain('nested/inner/file.txt');
    expect(git(project, 'rev-parse', `${sha}:sub`)).toBe(link);
    // Принятое человеком в снимок не вошло, поэтому копия остаётся.
    expect(await removeFlowCopy(project, copy, { ...snapshot, number: 3 })).toEqual({ removed: false, reason: 'changed', changed: ['files'] });

    git(sub, 'commit', '-qam', 'v2');
    expect(await takeSnapshot(input({ number: 4 }))).toMatchObject({ items: [{ kind: 'submodule', path: 'sub' }, { kind: 'repository' }] });
    git(copy.path, 'add', 'sub');
    expect(await takeSnapshot(input({ number: 5 }))).toMatchObject({ items: [{ kind: 'submodule', path: 'sub' }, { kind: 'repository' }] });
  });

  it('правки отслеживаемых файлов Parley: снимок называет их и сохраняет отдельно, копия ждёт человека; неотслеживаемое — шум', async () => {
    for (const name of ['.parley/memory.md', '.parley/agents/old.md', 'sub/.harnas/rules.md']) write(project, name, 'v1\n');
    git(project, 'add', '-A');
    git(project, 'commit', '-q', '-m', 'parley files');
    copy = await newCopy('s-02');
    write(copy.path, 'a.txt', 'x\n');
    write(copy.path, '.parley/sessions.json', 'noise');
    expect(await takeSnapshot(input())).toMatchObject({ status: 'taken', excluded: [] });
    write(copy.path, '.parley/more.json', 'noise');
    expect(await removeFlowCopy(project, copy, snapshot)).toEqual({ removed: true, branchDeleted: true });

    copy = await newCopy('s-03');
    write(copy.path, '.parley/memory.md', 'committed\n');
    git(copy.path, 'commit', '-qam', 'agent');
    write(copy.path, 'a.txt', 'x\n');
    write(copy.path, 'sub/.harnas/rules.md', 'edited\n');
    rmSync(path.join(copy.path, '.parley/agents/old.md'));
    write(copy.path, '.parley/agents/new.md', 'new\n');
    git(copy.path, 'add', '.parley/agents/new.md');
    write(copy.path, '.parley/sessions.json', 'noise');
    const excluded = ['.parley/agents/new.md', '.parley/agents/old.md', '.parley/memory.md', 'sub/.harnas/rules.md'];
    const result = await takeSnapshot(input({ number: 2 }));
    expect(result).toMatchObject({ status: 'taken', changed: true, excluded });
    expect(await takeSnapshot(input({ number: 2 }))).toEqual(result);
    const sha = result.status === 'taken' ? result.sha : '';
    expect(git(project, 'diff', '--name-only', copy.base, sha)).toBe('a.txt');
    expect(show('refs/parley/flow/run-1/dev-1/2-tree', 'sub/.harnas/rules.md')).toBe('edited\n');

    const second = { ...snapshot, number: 2 };
    expect(await removeFlowCopy(project, copy, second)).toEqual({ removed: false, reason: 'excluded', files: excluded });
    write(copy.path, '.parley/memory.md', 'after the snapshot\n');
    expect(await removeFlowCopy(project, copy, { ...second, discardExcluded: true })).toEqual({ removed: false, reason: 'changed', changed: ['files'] });
    write(copy.path, '.parley/memory.md', 'committed\n');
    expect(await removeFlowCopy(project, copy, { ...second, discardExcluded: true })).toEqual({ removed: true, branchDeleted: true });
  });

  it('подменённый .git копии: ни снимка, ни уборки', async () => {
    const other = path.join(root, 'other');
    mkdirSync(other);
    git(other, 'init', '-q');
    const recorded = input();
    writeFileSync(path.join(copy.path, '.git'), `gitdir: ${other}/.git\n`);
    expect(await inspectCopy(project, copy)).toEqual({ state: 'replaced' });
    await expect(takeSnapshot(recorded)).rejects.toMatchObject({ code: 'copy-replaced' });
    expect(await removeFlowCopy(project, copy, null)).toEqual({ removed: false, reason: 'replaced' });
    expect(existsSync(copy.path)).toBe(true);
  });
});

describe('внутренняя голова и выданная ветка', () => {
  it('голова движется только с ожидаемого значения, повтор проходит, третье значение — конфликт', async () => {
    const base = copy.base;
    write(copy.path, 'a.txt', 'x\n');
    const sha = await taken();
    write(copy.path, 'a.txt', 'y\n');
    const other = await taken({ number: 2 });
    expect(await readFlowHead(project, 'run-1')).toBeNull();
    expect(await moveFlowHead(project, 'run-1', base, sha)).toEqual({ status: 'conflict', current: null });
    for (let i = 0; i < 2; i += 1) expect(await moveFlowHead(project, 'run-1', null, base)).toEqual({ status: 'moved' });
    for (let i = 0; i < 2; i += 1) expect(await moveFlowHead(project, 'run-1', base, sha)).toEqual({ status: 'moved' });
    expect(await moveFlowHead(project, 'run-1', base, other)).toEqual({ status: 'conflict', current: sha });
    expect(await readFlowHead(project, 'run-1')).toBe(sha);

    // Следующий этап получает копию от головы.
    const next = await newCopy('s-02', sha);
    expect(await inspectCopy(project, next)).toEqual({ state: 'present', head: sha, ownBranch: true, fromBase: true });
  });

  it('каждый круг — новая ветка; открытая у человека и занятая чужим остаются как были', async () => {
    write(copy.path, 'a.txt', 'x\n');
    const sha = await taken();
    write(copy.path, 'a.txt', 'y\n');
    const second = await taken({ number: 2 });
    expect(await issueBranch(project, 'b-007', sha)).toBe('flow/b-007');
    expect(await issueBranch(project, 'b-007', sha)).toBe('flow/b-007');

    const human = path.join(root, 'human');
    git(project, 'worktree', 'add', '-q', human, 'flow/b-007');
    write(human, 'a.txt', 'правка человека\n');
    git(project, 'branch', 'flow/b-007-2', 'main');
    git(project, 'branch', 'flow/b-007-3/sub', 'main');
    expect(await issueBranch(project, 'b-007', second)).toBe('flow/b-007-4');
    expect(git(human, 'rev-parse', 'HEAD')).toBe(sha);
    expect(git(human, 'status', '--porcelain')).toBe('M a.txt');
    expect(git(project, 'rev-parse', 'flow/b-007-2')).toBe(git(project, 'rev-parse', 'main'));

    git(human, 'commit', '-qam', 'human');
    expect(await issueBranch(project, 'b-007', sha)).toBe('flow/b-007-5');
  });

  it('ветка «flow» не даёт создать «flow/…»: выдаётся «flow-…»', async () => {
    git(project, 'branch', 'flow');
    write(copy.path, 'a.txt', 'x\n');
    const sha = await taken();
    for (let i = 0; i < 2; i += 1) expect(await issueBranch(project, 'b-007', copy.base)).toBe('flow-b-007');
    git(project, 'branch', 'flow-b-007-2/sub', 'main');
    expect(await issueBranch(project, 'b-007', sha)).toBe('flow-b-007-3');
    expect(git(project, 'rev-parse', 'flow')).toBe(copy.base);
  });
});

describe('слияние части', () => {
  const at = { author: { name: 'Parley', email: 'agent@parley.local' }, date: '2026-12-25T10:00:00.000Z', message: 'Merge part' };

  it('разные файлы сходятся одним коммитом, повтор даёт его же; своя голова и уже слитое — без коммита', async () => {
    const other = await newCopy('s-02');
    write(copy.path, 'one.txt', '1\n');
    write(other.path, 'two.txt', '2\n');
    const head = await taken();
    const sha = await taken({ copy: other, attemptId: 'dev-2' });
    const before = [git(project, 'status', '--porcelain'), git(project, 'rev-parse', 'HEAD')];
    const merged = await mergePart(project, { head, sha, ...at });
    expect(await mergePart(project, { head, sha, ...at })).toEqual(merged);
    if (!('sha' in merged)) throw new Error('conflict');
    expect(files(merged.sha)).toEqual(expect.arrayContaining(['one.txt', 'two.txt']));
    expect(git(project, 'log', '-1', '--format=%P|%an|%s', merged.sha)).toBe(`${head} ${sha}|Parley|Merge part`);
    expect([git(project, 'status', '--porcelain'), git(project, 'rev-parse', 'HEAD')]).toEqual(before);
    expect(await mergePart(project, { head: merged.sha, sha, ...at })).toEqual(merged);
    expect(await mergePart(project, { head: before[1]!, sha, ...at })).toEqual({ sha });
  });

  it('одно место в файле и правка стёртого — названы все файлы, коммита нет', async () => {
    const other = await newCopy('s-02');
    write(copy.path, 'a.txt', 'one\n');
    rmSync(path.join(copy.path, 'old name.txt'));
    write(other.path, 'a.txt', 'two\n');
    write(other.path, 'old name.txt', 'changed\n');
    write(other.path, 'fine.txt', 'fine\n');
    const [head, sha] = [await taken(), await taken({ copy: other, attemptId: 'dev-2' })];
    expect(await mergePart(project, { head, sha, ...at })).toEqual({ conflicts: ['a.txt', 'old name.txt'] });
  });
});

describe('уборка', () => {
  const branches = (): string => git(project, 'for-each-ref', '--format=%(refname:short)', 'refs/heads/parley/');

  it('обычная незакоммиченная правка уже в снимке — копия и ветка убраны, коммиты исполнителя целы', async () => {
    write(copy.path, 'committed.txt', 'c\n');
    git(copy.path, 'add', '-A');
    git(copy.path, 'commit', '-q', '-m', 'agent');
    write(copy.path, 'a.txt', 'x\n');
    write(copy.path, 'new.txt', 'n\n');
    write(copy.path, 'x.log', 'forced\n');
    git(copy.path, 'add', '-f', 'x.log');
    write(copy.path, 'build.log', 'b\n');
    const head = git(copy.path, 'rev-parse', 'HEAD');
    await taken();
    expect(await removeFlowCopy(project, copy, snapshot)).toEqual({ removed: true, branchDeleted: true });
    expect(existsSync(copy.path)).toBe(false);
    expect(branches()).toBe('');
    expect(await readCommit(project, 'refs/parley/flow/run-1/dev-1/1-head')).toBe(head);
    // Повтор после уборки.
    expect(await removeFlowCopy(project, copy, snapshot)).toEqual({ removed: true, branchDeleted: true });
  });

  it('без снимка копия уходит, только пока в ней ничего не меняли: git удаляет её без --force', async () => {
    const kept = { removed: false, reason: 'unsaved' };
    write(copy.path, 'only-here.txt', 'o\n');
    expect(await removeFlowCopy(project, copy, 'none')).toEqual(kept);
    git(copy.path, 'add', '-A');
    git(copy.path, 'commit', '-q', '-m', 'agent');
    expect(await removeFlowCopy(project, copy, 'none')).toEqual(kept);
    expect(readFileSync(path.join(copy.path, 'only-here.txt'), 'utf8')).toBe('o\n');
    copy = await newCopy('s-02');
    expect(await removeFlowCopy(project, copy, 'none')).toEqual({ removed: true, branchDeleted: true });
  });

  it('уборка, оборванная после перехода ветки на снимок, доводится; поздний файл её останавливает', async () => {
    write(copy.path, 'a.txt', 'x\n');
    await taken();
    git(copy.path, 'reset', '-q', '--mixed', 'refs/parley/flow/run-1/dev-1/1-tree');
    write(copy.path, 'late.txt', 'l\n');
    expect(await removeFlowCopy(project, copy, snapshot)).toEqual({ removed: false, reason: 'changed', changed: ['files'] });
    rmSync(path.join(copy.path, 'late.txt'));
    expect(await removeFlowCopy(project, copy, snapshot)).toEqual({ removed: true, branchDeleted: true });
    expect(branches()).toBe('');
  });

  it('правка, подготовка или коммит после снимка оставляют копию', async () => {
    write(copy.path, 'a.txt', 'x\n');
    await taken();
    write(copy.path, 'a.txt', 'y\n');
    expect(await removeFlowCopy(project, copy, snapshot)).toEqual({ removed: false, reason: 'changed', changed: ['files'] });
    write(copy.path, 'a.txt', 'x\n');
    git(copy.path, 'add', 'a.txt');
    expect(await removeFlowCopy(project, copy, snapshot)).toEqual({ removed: false, reason: 'changed', changed: ['index'] });
    git(copy.path, 'commit', '-q', '-m', 'late');
    expect(await removeFlowCopy(project, copy, snapshot)).toEqual({ removed: false, reason: 'changed', changed: ['head', 'index'] });
    write(copy.path, 'late.txt', 'l\n');
    expect(await removeFlowCopy(project, copy, { ...snapshot, number: 9 })).toMatchObject({ removed: false, reason: 'changed' });
    expect(existsSync(path.join(copy.path, 'late.txt'))).toBe(true);
  });

  it('обрыв между удалением папки и ветки доубирается; ветка с новым коммитом остаётся', async () => {
    write(copy.path, 'a.txt', 'x\n');
    await taken();
    git(project, 'worktree', 'remove', '--force', copy.path);
    expect(await removeFlowCopy(project, copy, snapshot)).toEqual({ removed: true, branchDeleted: true });
    expect(branches()).toBe('');

    copy = await newCopy('s-02');
    await taken({ number: 2 });
    write(copy.path, 'a.txt', 'z\n');
    git(copy.path, 'commit', '-qam', 'late');
    git(project, 'worktree', 'remove', '--force', copy.path);
    expect(await removeFlowCopy(project, copy, { ...snapshot, number: 2 })).toEqual({ removed: true, branchDeleted: false });
    expect(branches()).toBe(copy.branch);
  });

  it('пропавшая папка остаётся за человеком, а регистрации других копий целы', async () => {
    const other = await newCopy('s-02');
    write(other.path, 'only-staged.txt', 'unique\n');
    git(other.path, 'add', '-A');
    const blob = git(other.path, 'rev-parse', ':only-staged.txt');
    write(copy.path, 'a.txt', 'x\n');
    await taken();
    // Обе папки временно недоступны, как на отключённом диске.
    for (const one of [copy, other]) renameSync(one.path, `${one.path}.away`);
    expect(await removeFlowCopy(project, copy, snapshot)).toEqual({ removed: false, reason: 'missing' });
    expect(await removeFlowCopy(project, copy, null)).toEqual({ removed: false, reason: 'missing' });
    for (const one of [copy, other]) renameSync(`${one.path}.away`, one.path);
    expect(git(other.path, 'rev-parse', ':only-staged.txt')).toBe(blob);
    expect(await removeFlowCopy(project, copy, snapshot)).toEqual({ removed: true, branchDeleted: true });
    expect(git(other.path, 'status', '--porcelain')).toBe('A  only-staged.txt');
  });

  it('оставленная копия: список называет всё, чего нет в результате; чужую папку на её месте не читает и не убирает', async () => {
    write(copy.path, 'a.txt', 'saved\n');
    await taken();
    write(copy.path, 'a.txt', 'late\n');
    write(copy.path, 'staged.txt', 'only in the index\n');
    git(copy.path, 'add', 'staged.txt');
    rmSync(path.join(copy.path, 'staged.txt'));
    write(copy.path, 'ignored/data.json', '{}');
    write(copy.path, 'ignored/node_modules/x.js', 'x');
    write(copy.path, 'nested/inner/work.txt', 'w');
    git(path.join(copy.path, 'nested/inner'), 'init', '-q');
    write(copy.path, '.omc/noise.json', '{}');
    expect(await copyLeftovers(project, copy, snapshot)).toEqual(['a.txt', 'ignored/data.json', 'nested/inner', 'nested/inner/.git', 'nested/inner/work.txt', 'staged.txt']);
    const owner = { runId: 'run-1', attemptId: 'dev-1' };
    rmSync(path.join(git(copy.path, 'rev-parse', '--absolute-git-dir'), 'parley-flow'));
    await expect(copyLeftovers(project, copy, snapshot)).rejects.toMatchObject({ code: 'copy-replaced' });
    await expect(discardFlowCopy(project, copy, owner)).rejects.toMatchObject({ code: 'copy-replaced' });
    expect(existsSync(path.join(copy.path, 'a.txt'))).toBe(true);
  });

  it('оставленная копия: версию, которая есть только в индексе, называет и тогда, когда сам файл на месте', async () => {
    write(copy.path, 'a.txt', 'staged before\n');
    git(copy.path, 'add', 'a.txt');
    write(copy.path, 'a.txt', 'saved\n');
    await taken();
    // Прежняя версия из индекса сохранена вместе со снимком.
    expect(await copyLeftovers(project, copy, snapshot)).toEqual([]);
    write(copy.path, 'a.txt', 'only in the index\n');
    git(copy.path, 'add', 'a.txt');
    write(copy.path, 'a.txt', 'saved\n');
    expect(await removeFlowCopy(project, copy, snapshot)).toEqual({ removed: false, reason: 'changed', changed: ['index'] });
    expect(await copyLeftovers(project, copy, snapshot)).toEqual(['a.txt']);
  });

  it('чужая копия на том же месте не удаляется, ветка в другой рабочей копии остаётся открытой', async () => {
    const human = path.join(root, 'human');
    // Ту же ветку открыли второй раз.
    git(project, 'worktree', 'add', '-q', '--force', human, copy.branch);
    expect(await removeFlowCopy(project, copy, null)).toEqual({ removed: false, reason: 'branch-in-use' });
    expect(existsSync(copy.path)).toBe(true);
    // Копию уже убрали, а ветка занята.
    git(project, 'worktree', 'remove', '--force', copy.path);
    expect(await removeFlowCopy(project, copy, null)).toEqual({ removed: true, branchDeleted: false });
    expect(git(human, 'rev-parse', '--abbrev-ref', 'HEAD')).toBe(copy.branch);

    // На прежнем пути — копия другой ветки.
    git(project, 'worktree', 'add', '-q', '-b', 'mine', copy.path, 'main');
    write(copy.path, 'human.txt', 'h\n');
    expect(await removeFlowCopy(project, copy, null)).toEqual({ removed: false, reason: 'replaced' });
    expect(existsSync(path.join(copy.path, 'human.txt'))).toBe(true);
  });

  it('копия с той же веткой и вершиной, но не наша: файлы человека целы', async () => {
    const foreign = async (): Promise<void> => {
      write(copy.path, 'human.txt', 'h\n');
      expect(await inspectCopy(project, copy)).toEqual({ state: 'replaced' });
      expect(await removeFlowCopy(project, copy, null)).toEqual({ removed: false, reason: 'replaced' });
      expect(existsSync(path.join(copy.path, 'human.txt'))).toBe(true);
    };
    // Нашу копию перенесли, а на её месте открыли ту же ветку.
    const moved = path.join(root, 'moved');
    git(project, 'worktree', 'move', copy.path, moved);
    git(project, 'worktree', 'add', '-q', '--force', copy.path, copy.branch);
    await foreign();
    // Нашу убрали совсем: новая регистрация получила тот же git-каталог.
    git(project, 'worktree', 'remove', '--force', copy.path);
    git(project, 'worktree', 'remove', '--force', moved);
    git(project, 'worktree', 'add', '-q', copy.path, copy.branch);
    await foreign();
  });

  it('своей копию признают только на её ветке и базе', async () => {
    const info = plannedWorktree(project, 'w-01', 's-09', copy.base, path.join(root, 'copies'));
    await createWorktree(project, info);
    expect(await inspectCopy(project, info)).toEqual({ state: 'replaced' });
    write(info.path, 'a.txt', 'x\n');
    git(info.path, 'commit', '-qam', 'someone');
    await expect(claimCopy(project, info)).rejects.toMatchObject({ code: 'copy-replaced' });
    git(info.path, 'reset', '-q', '--hard', copy.base);
    await claimCopy(project, info);
    await claimCopy(project, info);
    expect(await inspectCopy(project, info)).toMatchObject({ state: 'present', head: copy.base });
  });

  it('копию без метки убирает, только если она на базе и в ней ничего не меняли', async () => {
    const info = plannedWorktree(project, 'w-01', 's-10', copy.base, path.join(root, 'copies'));
    await createWorktree(project, info);
    appendFileSync(path.join(project, '.git/info/exclude'), '\nignored.txt\n');
    for (const name of ['new.txt', 'ignored.txt']) {
      write(info.path, name, 'x\n');
      expect(await removeUnclaimedCopy(project, info)).toBe(false);
      rmSync(path.join(info.path, name));
    }
    git(info.path, 'commit', '-q', '--allow-empty', '-m', 'someone');
    expect(await removeUnclaimedCopy(project, info)).toBe(false);
    git(info.path, 'reset', '-q', '--hard', copy.base);
    expect(await removeUnclaimedCopy(project, info)).toBe(true);
    expect([existsSync(info.path), await readCommit(project, `refs/heads/${info.branch}`)]).toEqual([false, null]);
    // Помеченную уборка ведёт сама: в ней мог работать агент.
    expect(await removeUnclaimedCopy(project, copy)).toBe(false);
  });

  it('проверочная копия с новым коммитом остаётся', async () => {
    write(copy.path, 'a.txt', 'x\n');
    git(copy.path, 'commit', '-qam', 'someone');
    expect(await removeFlowCopy(project, copy, null)).toEqual({ removed: false, reason: 'changed', changed: ['head'] });
    expect(branches()).toBe(copy.branch);
  });

  it('проверочная копия убирается с любыми правками, закрытая человеком на замок остаётся с причиной', async () => {
    write(copy.path, 'a.txt', 'x\n');
    git(project, 'worktree', 'lock', copy.path);
    expect(await removeFlowCopy(project, copy, null)).toMatchObject({ removed: false, reason: 'refused' });
    git(project, 'worktree', 'unlock', copy.path);
    expect(await removeFlowCopy(project, copy, null)).toEqual({ removed: true, branchDeleted: true });
  });
});

describe('код проверочной копии', () => {
  it('называет изменённое и стёртое, а новые файлы, файлы Parley и пустые места частичного чекаута — нет', async () => {
    write(copy.path, 'new.txt', 'new');
    git(copy.path, 'add', 'new.txt');
    expect(await trackedChanges(project, copy)).toEqual([]);
    git(copy.path, 'update-index', '--skip-worktree', 'gone.txt', 'kept.txt');
    rmSync(path.join(copy.path, 'gone.txt'));
    expect(await trackedChanges(project, copy)).toEqual([]);
    write(copy.path, 'kept.txt', 'hidden\n');
    write(copy.path, 'a.txt', 'changed\n');
    rmSync(path.join(copy.path, 'old name.txt'));
    expect(await trackedChanges(project, copy)).toEqual(['a.txt', 'kept.txt', 'old name.txt']);
    // Те же байты с другим временем — не правка.
    git(copy.path, 'checkout', '-q', 'HEAD', '--', 'a.txt', 'old name.txt');
    write(copy.path, 'kept.txt', 'kept\n');
    expect(await trackedChanges(project, copy)).toEqual([]);
  });

  it('отслеживаемые файлы Parley меняет сам Parley: в счёт они не идут', async () => {
    write(project, '.parley/notes.md', 'one\n');
    git(project, 'add', '-f', '.parley/notes.md');
    git(project, 'commit', '-q', '-m', 'notes');
    const other = await newCopy('s-02');
    write(other.path, '.parley/notes.md', 'two\n');
    expect(await trackedChanges(project, other)).toEqual([]);
  });
});

describe('артефакты', () => {
  const sha256 = (body: string): string => createHash('sha256').update(body).digest('hex');

  it('хэш считает сам и сохраняет под ним; чужой путь и пропавший файл — отказ по каждому', async () => {
    const dir = path.join(root, 'artifacts');
    write(root, 'secret.txt', 'secret');
    write(copy.path, 'ignored/отчёт.txt', 'report');
    write(copy.path, 'b.txt', 'b');
    symlinkSync(path.join(root, 'secret.txt'), path.join(copy.path, 'link.txt'));
    const [report, b] = [sha256('report'), sha256('b')];
    const result = await saveArtifacts(project, copy, dir, ['ignored/отчёт.txt', 'b.txt', path.join(root, 'secret.txt'), '../../../secret.txt', 'link.txt', '.git', 'none.txt', '.']);
    expect(result.stored).toEqual([{ path: 'ignored/отчёт.txt', sha256: report, file: report }, { path: 'b.txt', sha256: b, file: b }]);
    expect(result.failed.map((item) => item.reason)).toEqual(['outside', 'outside', 'outside', 'outside', 'missing', 'outside']);
    expect((await readdir(dir)).sort()).toEqual([report, b].sort());
    expect(readFileSync(path.join(dir, report), 'utf8')).toBe('report');
  });

  it('на месте корня копии ссылка наружу или чужая папка — ничего не читаем', async () => {
    const outside = path.join(root, 'outside');
    write(outside, 'secret.txt', 'secret');
    const wanted = ['secret.txt'];
    const dir = path.join(root, 'artifacts');
    renameSync(copy.path, `${copy.path}.away`);
    symlinkSync(outside, copy.path);
    await expect(saveArtifacts(project, copy, dir, wanted)).rejects.toMatchObject({ code: 'copy-replaced' });
    writeFileSync(path.join(outside, '.git'), readFileSync(path.join(`${copy.path}.away`, '.git')));
    await expect(saveArtifacts(project, copy, dir, wanted)).rejects.toMatchObject({ code: 'copy-replaced' });
    expect(await readdir(dir)).toEqual([]);
  });
});
