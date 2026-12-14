import { execFile } from 'node:child_process';
import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import type { DispatchRow } from '@parley/core';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Handler, RequestInfo } from '../context.js';
import { createBoardDispatchHandlers, type BoardDispatchMethodDeps } from './board-dispatch.js';

const exec = promisify(execFile);
const ref = 'refs/parley/agent-copies/bd7-2';
const branch = 'refs/heads/agent/b-001-2';
let root: string;
let project: string;
let row: DispatchRow;

const git = async (...args: string[]) => (await exec('git', [
  '-c', 'user.name=Parley test', '-c', 'user.email=test@parley.local', '-c', 'commit.gpgsign=false', ...args,
], { cwd: project })).stdout.trim();
const write = (file: string, content: string) => writeFile(path.join(project, file), content);

beforeEach(async () => {
  root = await realpath(await mkdtemp(path.join(tmpdir(), 'parley-result-diff-')));
  project = path.join(root, 'project');
  await mkdir(project);
  await git('init', '-q');
  await write('.gitattributes', '*.txt diff=fixture\n');
  await write('sample.txt', 'original\n');
  await git('add', '.');
  await git('commit', '-qm', 'Base');
  const at = '2026-12-13T00:00:00.000Z';
  row = {
    id: 'bd7', cardProjectPath: project, workProjectPath: project, cardId: 'b-001', workId: 'w-0001',
    target: { kind: 'role', role: 'parley:test' }, provider: 'codex', model: null, worktree: false,
    trigger: 'run', state: 'done', reason: null, detail: '', prompt: '', startAt: at, attempts: 2, retries: 0,
    returnTo: null, returnTries: 0, seenResult: null, seenSummaryHash: null, label: null, runRef: 'w-0001/s-01',
    lastSeenAt: null, ackAt: null, doneAt: at, createdAt: at, updatedAt: at, captureAt: at,
    copyPath: path.join(root, 'removed-copy'), copyBase: await git('rev-parse', 'HEAD'), branch: 'agent/b-001-2', filesChanged: 1,
  };
});

afterEach(async () => {
  await rm(root, { recursive: true, force: true });
});

function resultDiff(dispatch: DispatchRow | null = row) {
  const dispatcher = { retry: vi.fn() } as unknown as BoardDispatchMethodDeps['dispatcher'];
  const handler = createBoardDispatchHandlers({ dispatcher, get: id => id === row.id ? dispatch : null })
    ['board.dispatch.resultDiff'] as Handler<'board.dispatch.resultDiff'>;
  return handler({ rowId: row.id }, {} as RequestInfo);
}

async function submit(content: string): Promise<string> {
  await write('sample.txt', content);
  await git('add', '.');
  await git('commit', '-qm', 'Captured');
  const commit = await git('rev-parse', 'HEAD');
  await git('update-ref', ref, commit);
  return commit;
}

describe('board.dispatch.resultDiff', () => {
  it('reads the saved attempt from its canonical project after the copy is removed', async () => {
    const commit = await submit('submitted result\n');
    await git('update-ref', branch, row.copyBase!);
    await git('update-ref', 'refs/parley/agent-copies/bd7-1', row.copyBase!);
    await git('config', 'diff.external', 'false');
    await git('config', 'diff.fixture.textconv', 'false');
    const checkout = path.join(root, 'linked');
    await git('worktree', 'add', '-q', '--detach', checkout, commit);
    await write('sample.txt', 'dirty checkout\n');

    const result = await resultDiff({ ...row, workProjectPath: checkout });
    expect(result).toMatchObject({ files: ['sample.txt'], truncated: false });
    expect(result.patch).toContain('-original\n+submitted result');
    expect(result.patch).not.toContain('dirty checkout');
    expect(await git('rev-parse', branch)).toBe(row.copyBase);
    expect(await git('status', '--porcelain')).toBe('M sample.txt');
  });

  it('distinguishes empty captures, unknown rows, and rows without a completed own capture', async () => {
    await expect(resultDiff({ ...row, filesChanged: 0, branch: null })).resolves.toEqual({ files: [], patch: '', truncated: false });
    await expect(resultDiff(null)).rejects.toMatchObject({ code: 'not_found' });
    await expect(resultDiff({ ...row, state: 'capturing' })).rejects.toMatchObject({ code: 'conflict' });
    await expect(resultDiff({ ...row, copyPath: null, filesChanged: null })).rejects.toMatchObject({ code: 'conflict' });
  });

  it('rejects a missing exact ref, a symbolic ref, a different project, and a parent different from copyBase', async () => {
    await git('update-ref', branch, row.copyBase!);
    await git('update-ref', `${ref}0`, row.copyBase!);
    await expect(resultDiff()).rejects.toMatchObject({ code: 'not_found' });
    await git('symbolic-ref', ref, branch);
    await expect(resultDiff()).rejects.toMatchObject({ code: 'not_found' });
    await git('symbolic-ref', '--delete', ref);
    const commit = await submit('submitted result\n');
    await expect(resultDiff({ ...row, cardProjectPath: root })).rejects.toMatchObject({ code: 'not_found' });
    await expect(resultDiff({ ...row, copyBase: commit })).rejects.toMatchObject({ code: 'not_found' });
    await git('update-ref', ref, row.copyBase!);
    await expect(resultDiff({ ...row, copyBase: null })).rejects.toMatchObject({ code: 'not_found' });
  });

  it('bounds both the patch and the complete UTF-8 paths returned to the client', async () => {
    const names = Array.from({ length: 320 }, (_, i) => `${String(i).padStart(3, '0')}-${'я'.repeat(110)}.txt`);
    await Promise.all(names.map(name => write(name, 'text\n')));
    await submit('ёж\n'.repeat(100_000));

    const result = await resultDiff();
    expect(result.truncated).toBe(true);
    expect(result.files.length).toBeGreaterThan(0);
    expect(result.files.length).toBeLessThan(names.length);
    expect(result.files.every(name => names.includes(name) || name === 'sample.txt')).toBe(true);
    expect(Buffer.byteLength(result.files.join('\0'))).toBeLessThanOrEqual(64 * 1024);
    expect(Buffer.byteLength(result.patch)).toBeLessThanOrEqual(256 * 1024);
    expect(result.patch).not.toContain('\uFFFD');
    expect(Buffer.byteLength(result.patch)).toBeGreaterThan(0);
  });
});
