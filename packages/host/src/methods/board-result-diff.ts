import { execFile } from 'node:child_process';
import { devNull } from 'node:os';
import path from 'node:path';
import { resolveSharedProjectContext, type DispatchRow } from '@parley/core';
import type { BoardDispatchMethodResults } from '@parley/protocol';
import { HostError } from '../errors.js';
import { hostText } from '../host-text.js';

const OBJECT_ID = /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/;
// Leave room for JSON escaping within the RPC frame. The list and patch have independent bounds.
const FILES_MAX_BYTES = 64 * 1024;
const PATCH_MAX_BYTES = 256 * 1024;

function readGit(cwd: string, args: string[], maxBuffer: number): Promise<{ stdout: Buffer; truncated: boolean }> {
  return new Promise((resolve, reject) => {
    execFile('git', [
      '--no-pager', '--no-optional-locks', '--no-replace-objects', '--git-dir=.git',
      '-c', 'core.fsmonitor=false', '-c', `core.hooksPath=${devNull}`, '-c', `core.attributesFile=${devNull}`,
      ...args,
    ], {
      cwd, encoding: 'buffer', timeout: 5000, maxBuffer, killSignal: 'SIGKILL', windowsHide: true,
      env: {
        PATH: process.env.PATH ?? '/usr/bin:/bin',
        ...(process.env.SystemRoot === undefined ? {} : { SystemRoot: process.env.SystemRoot }),
        GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: devNull, GIT_TERMINAL_PROMPT: '0',
        GIT_NO_LAZY_FETCH: '1', GIT_ALLOW_PROTOCOL: '', LC_ALL: 'C',
      },
    }, (error, stdout) => {
      if (!error) resolve({ stdout, truncated: false });
      else if (error.code === 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER' && stdout.length === maxBuffer) {
        resolve({ stdout, truncated: true });
      } else reject(error);
    });
  });
}

const unavailable = () => new HostError('not_found', hostText('boardResultUnavailable'));

export async function readBoardResultDiff(row: DispatchRow | null): Promise<BoardDispatchMethodResults['board.dispatch.resultDiff']> {
  if (row === null) throw new HostError('not_found', hostText('boardResultMissing'));
  if (row.state !== 'done' || row.copyPath === null || row.filesChanged === null) {
    throw new HostError('conflict', hostText('boardResultNotCaptured'));
  }
  if (!path.isAbsolute(row.workProjectPath) || !/^bd\d+$/.test(row.id) ||
    !Number.isSafeInteger(row.attempts) || row.attempts < 1) throw unavailable();
  const project = await resolveSharedProjectContext(row.workProjectPath);
  // publishBranch requires the root of a checkout. Its ref is shared with the main checkout.
  if (project.kind !== 'git' || project.projectPath !== row.cardProjectPath || project.projectPath !== project.mainRoot) {
    throw unavailable();
  }
  if (row.filesChanged === 0 && row.branch === null) return { files: [], patch: '', truncated: false };

  const git = (args: string[], limit = FILES_MAX_BYTES) => readGit(project.projectPath, args, limit);
  // Match publishBranch's ref for this attempt. Resolve once and use object IDs thereafter.
  const ref = `refs/parley/agent-copies/${row.id}-${row.attempts}`;
  try {
    const resolved = await git(['for-each-ref', '--count=1', '--format=%(refname)%00%(objectname)%00%(objecttype)%00%(symref)', ref]);
    const [name, commit, type, symref] = resolved.stdout.toString('utf8').trimEnd().split('\0');
    if (resolved.truncated || name !== ref || !commit || !OBJECT_ID.test(commit) || type !== 'commit' || symref !== '') {
      throw unavailable();
    }

    const commitObject = await git(['cat-file', 'commit', commit]);
    const headers = commitObject.stdout.toString('utf8').split('\n\n', 1)[0] ?? '';
    const parents = headers.split('\n').filter(line => line.startsWith('parent ')).map(line => line.slice(7));
    const base = parents[0];
    if (commitObject.truncated || parents.length !== 1 || !base || !OBJECT_ID.test(base) ||
      (row.copyBase !== null && row.copyBase !== base)) throw unavailable();

    const diff = (format: string[], limit: number) => git([
      'diff-tree', '-r', '--no-commit-id', '--no-ext-diff', '--no-textconv', '--no-renames', '--no-color',
      '--no-relative', '--ignore-submodules=none', '--submodule=short', `-O${devNull}`, ...format, base, commit, '--',
    ], limit);
    const [names, patch] = await Promise.all([
      diff(['--name-only', '-z'], FILES_MAX_BYTES),
      diff(['--patch', '--src-prefix=a/', '--dst-prefix=b/'], PATCH_MAX_BYTES),
    ]);
    const files = names.stdout.toString('utf8').split('\0');
    files.pop(); // Git terminates each path with NUL. Discard a partial last path on clipping.
    return {
      files,
      patch: new TextDecoder().decode(patch.stdout, { stream: patch.truncated }),
      truncated: names.truncated || patch.truncated,
    };
  } catch (error) {
    if (error instanceof HostError) throw error;
    throw new HostError('internal', hostText('boardResultDiffFailed'));
  }
}
