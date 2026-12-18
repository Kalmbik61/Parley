import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { lstat, mkdir, mkdtemp, readFile, realpath, rename, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { closeWorkDb, createGuestStore, createPendingSession, createWork, deleteSession, findGuestSession, readMap, registerPreparedGuestSession, updateMap, workPaths } from '@parley/core';
import type { GuestResult, GuestSessionRef } from '@parley/core';
import { captureCopy, makeCopy, OWN_SECRETS_FILE, publishBranch, removeCopy } from '../agents-copy/own-copy.js';
import { createGuestResultService } from './result.js';
import { recoverPreparedGuestSessions } from './session.js';
import { createGuestLifecycle, guestCopyPath } from './lifecycle.js';

const exec = promisify(execFile);
let temp: string;
let ref: GuestSessionRef;
let copy: Awaited<ReturnType<typeof makeCopy>>;
let root: string;
let copyId: string;
let attempt: string;
const store = () => createGuestStore(ref);
const git = async (...args: string[]) => (await exec('git', ['-C', ref.projectPath, ...args])).stdout.trim();
const gate = async (_ref: GuestSessionRef, capture: () => Promise<GuestResult>) => capture();
const service = (io = {}) => createGuestResultService({ withStoppedWriters: gate }, io);
const branch = () => `guest/${copyId.slice('guest-'.length)}`;
async function interruptedPreparation(runtime = false, changed = false) {
  closeWorkDb();
  const input = { projectPath: ref.projectPath, workId: ref.workId, provider: 'claude', label: 'Interrupted preparation', prompt: 'synthetic-private-preparation' };
  const script = `
    import { mkdir, writeFile } from 'node:fs/promises';
    import path from 'node:path';
    import { readMap } from '@parley/core';
    import { createGuestSession } from ${JSON.stringify(new URL('./session.ts', import.meta.url).href)};
    await createGuestSession(${JSON.stringify(input)}, {
      check: async () => {}, live: () => false, ready: () => false, waitUntilReady: async () => {},
      stop: async () => {}, reapFailure: () => null,
      launch: async ref => {
        const session = (await readMap(ref.projectPath, ref.workId)).sessions.find(s => s.id === ref.sessionId);
        const attempt = path.dirname(session.workspace.path);
        if (${runtime}) {
          await mkdir(path.join(attempt, 'state'));
          await writeFile(path.join(attempt, 'own-secrets'), 'synthetic-secret-marker\\n', { mode: 0o600 });
        }
        if (${changed}) await writeFile(path.join(session.workspace.path, 'fix.txt'), 'synthetic recovered fix');
        process.exit(73);
      },
    });
  `;
  await expect(exec(process.execPath, ['--import', 'tsx', '--input-type=module', '-e', script], {
    env: { ...process.env, HOME: path.join(temp, 'home'), USERPROFILE: path.join(temp, 'home') },
  })).rejects.toMatchObject({ code: 73 });
  const map = await readMap(ref.projectPath, ref.workId);
  const session = map.sessions.find(s => s.id !== ref.sessionId)!;
  ref = { ...ref, sessionId: session.id, instanceId: '' };
  copyId = session.guestLaunch!.copyId;
  copy = { clonePath: session.workspace!.path, base: session.guestLaunch!.base, gitDir: path.join(root, 'agent-copies', copyId, 'engine.git') };
  attempt = path.dirname(copy.clonePath);
  expect(findGuestSession(ref)).toBeNull();
  return [{ projectPath: ref.projectPath, map }];
}
beforeEach(async () => {
  temp = await realpath(await mkdtemp(path.join(tmpdir(), 'guest-result-')));
  const projectPath = path.join(temp, 'project');
  await mkdir(projectPath);
  vi.stubEnv('PARLEY_HOME', path.join(temp, 'home'));
  ref = { projectPath, workId: '', sessionId: '', instanceId: '' };
  await git('init', '-q');
  await writeFile(path.join(projectPath, 'tracked.txt'), 'base\n');
  await git('add', 'tracked.txt');
  await git('-c', 'user.name=Synthetic', '-c', 'user.email=test@example.test', '-c', 'commit.gpgsign=false', 'commit', '-qm', 'Synthetic base');
  const map = await createWork(projectPath, { title: 'Synthetic guest result' });
  root = workPaths(projectPath, map.work.id).dir;
  copyId = `guest-${randomUUID()}`;
  copy = await makeCopy({ projectPath, root, recordId: copyId, attempt: 1 });
  attempt = path.dirname(copy.clonePath);
  await mkdir(path.join(attempt, 'state'));
  await writeFile(path.join(attempt, OWN_SECRETS_FILE), 'synthetic-secret-marker\n', { mode: 0o600 });
  const sessionId = await createPendingSession(projectPath, map.work.id, {
    provider: 'claude', task: '', label: 'Synthetic guest',
    workspace: { kind: 'clone', path: copy.clonePath, sha: copy.base, branch: `parley/guest/${copyId}` },
  });
  await updateMap(projectPath, map.work.id, current => {
    const session = current.sessions.find(s => s.id === sessionId)!;
    session.guest = { state: 'prepared' };
    session.guestLaunch = { version: 1, copyId, base: copy.base };
  });
  ref = registerPreparedGuestSession({ projectPath, workId: map.work.id, sessionId });
});
afterEach(async () => {
  closeWorkDb();
  vi.unstubAllEnvs();
  await rm(temp, { recursive: true, force: true });
});

it('recovers an actual Host exit before registration and completes a never-started empty copy without secrets', async () => {
  const entries = await interruptedPreparation();
  await recoverPreparedGuestSessions(entries);
  ref = findGuestSession(ref)!;
  expect(store().state().state).toBe('closed');
  expect(() => store().issue({ guestName: 'Guest', expiresAt: Date.now() + 10000, webOrigin: 'https://guest.example.test' })).toThrow();
  expect(await service().finishGuestResult(ref)).toMatchObject({ state: 'empty', commit: null, cleanup: 'done' });
  expect(await git('for-each-ref', '--format=%(refname)', 'refs/heads/guest/')).toBe('');
  await deleteSession(ref.projectPath, ref.workId, ref.sessionId);
  expect(findGuestSession(ref)).toBeNull();
  // A receipt cannot recreate a deleted session from a stale startup snapshot.
  await expect(recoverPreparedGuestSessions(entries)).rejects.toThrow();
  expect(findGuestSession(ref)).toBeNull();
});

it('recovers an interrupted launched preparation into the normal stopped-writer result path', async () => {
  const entries = await interruptedPreparation(true, true);
  vi.stubEnv('GIT_DIR', path.join(temp, 'unrelated.git'));
  vi.stubEnv('GIT_CONFIG_COUNT', '1');
  vi.stubEnv('GIT_CONFIG_KEY_0', 'core.bare');
  vi.stubEnv('GIT_CONFIG_VALUE_0', 'false');
  await recoverPreparedGuestSessions(entries);
  vi.unstubAllEnvs();
  vi.stubEnv('PARLEY_HOME', path.join(temp, 'home'));
  ref = findGuestSession(ref)!;
  const stopped = vi.fn(async () => {});
  const lifecycle = createGuestLifecycle({
    refs: () => [ref], copyPath: guestCopyPath, cleanup: () => {}, stopWriters: stopped,
    interrupt: () => 'not-active', canContinue: () => true,
  });
  await lifecycle.recover();
  expect(lifecycle.status(ref)).toMatchObject({ state: 'closed', continuation: { available: false } });
  expect(await lifecycle.finish(ref)).toMatchObject({ state: 'closed', result: { state: 'published', branch: branch(), cleanup: 'done' } });
  expect(stopped).toHaveBeenCalledOnce();
  expect(await git('show', `${branch()}:fix.txt`)).toBe('synthetic recovered fix');
  expect(await lifecycle.finish(ref)).toMatchObject({ state: 'closed', result: { state: 'published', cleanup: 'done' } });
});

it.each([false, true])('never publishes recovered changes without secrets (runtime prepared: %s)', async runtime => {
  const entries = await interruptedPreparation(runtime, true);
  await rm(path.join(attempt, OWN_SECRETS_FILE), { force: true });
  await recoverPreparedGuestSessions(entries);
  ref = findGuestSession(ref)!;
  const publish = vi.fn(publishBranch);
  expect(await service({ publish }).finishGuestResult(ref)).toMatchObject({ state: 'recoverable', error: 'secrets-unavailable' });
  expect(publish).not.toHaveBeenCalled();
  expect((await lstat(copy.clonePath)).isDirectory()).toBe(true);
  expect(await git('for-each-ref', '--format=%(refname)', 'refs/heads/guest/')).toBe('');
});

it.each(['receipt', 'clone', 'state', 'engine.git', 'work-root', 'git-config', 'git-objects'] as const)('does not follow a substituted %s during preparation recovery', async target => {
  const entries = await interruptedPreparation(true);
  const original = target === 'receipt' ? path.join(path.dirname(copy.gitDir), 'guest-preparation.json')
    : target === 'clone' ? copy.clonePath : target === 'state' ? path.join(attempt, 'state')
    : target === 'work-root' ? root : target === 'git-config' ? path.join(copy.clonePath, '.git', 'config')
    : target === 'git-objects' ? path.join(copy.gitDir, 'objects') : copy.gitDir;
  const moved = path.join(temp, 'substituted');
  await rename(original, moved);
  await symlink(moved, original);
  await expect(recoverPreparedGuestSessions(entries)).rejects.toThrow();
  expect(findGuestSession(ref)).toBeNull();
  expect(await lstat(moved)).toBeDefined();
});

it.each(['missing-receipt', 'instance', 'base', 'origin', 'map-path', 'prompt', 'copy-id'] as const)('rejects an untrusted preparation with altered %s', async target => {
  const entries = await interruptedPreparation();
  const receiptFile = path.join(path.dirname(copy.gitDir), 'guest-preparation.json');
  if (target === 'missing-receipt') await rm(receiptFile);
  else if (target === 'instance') {
    const receipt = JSON.parse(await readFile(receiptFile, 'utf8'));
    receipt.ref.instanceId = 'invented';
    await writeFile(receiptFile, JSON.stringify(receipt));
  } else if (target === 'base') await writeFile(path.join(copy.gitDir, 'refs', 'heads', 'base-1'), 'a'.repeat(40) + '\n');
  else if (target === 'origin') await writeFile(path.join(copy.clonePath, '.git', 'config'), '[remote "origin"]\nurl = /synthetic/other\n');
  else await updateMap(ref.projectPath, ref.workId, map => {
    const session = map.sessions.find(s => s.id === ref.sessionId)!;
    if (target === 'map-path') session.workspace!.path = ref.projectPath;
    else if (target === 'copy-id') session.guestLaunch!.copyId = 'guest-' + '-'.repeat(36);
    else session.task = 'different synthetic prompt';
  });
  await expect(recoverPreparedGuestSessions(entries)).rejects.toThrow();
  expect(findGuestSession(ref)).toBeNull();
});

it('returns one local branch from the prepared base and preserves owner HEAD, worktree and saved materials', async () => {
  await writeFile(path.join(copy.clonePath, 'fix.txt'), 'synthetic fix\n');
  await mkdir(path.join(attempt, 'guest-input'));
  await writeFile(path.join(attempt, 'guest-input', 'upload.txt'), 'synthetic input');
  const saved = path.join(root, 'guest-attachments', ref.instanceId, 'saved.bin');
  await mkdir(path.dirname(saved), { recursive: true });
  await writeFile(saved, 'synthetic retained material');
  await writeFile(path.join(ref.projectPath, 'owner.txt'), 'owner committed later\n');
  await git('add', 'owner.txt');
  await git('-c', 'user.name=Synthetic', '-c', 'user.email=test@example.test', '-c', 'commit.gpgsign=false', 'commit', '-qm', 'Synthetic later owner commit');
  await writeFile(path.join(ref.projectPath, 'tracked.txt'), 'owner dirty\n');
  const before = { head: await git('rev-parse', 'HEAD'), branch: await git('symbolic-ref', 'HEAD'), status: await git('status', '--porcelain') };
  const finished = await service().finishGuestResult(ref);
  expect(finished).toMatchObject({ state: 'published', branch: branch(), cleanup: 'done' });
  expect(await git('rev-parse', `${branch()}^`)).toBe(copy.base);
  expect(await git('ls-tree', '-r', '--name-only', branch())).toBe('fix.txt\ntracked.txt');
  expect({ head: await git('rev-parse', 'HEAD'), branch: await git('symbolic-ref', 'HEAD'), status: await git('status', '--porcelain') }).toEqual(before);
  expect(await readFile(saved, 'utf8')).toBe('synthetic retained material');
  await expect(lstat(attempt)).rejects.toMatchObject({ code: 'ENOENT' });
  expect(await service().finishGuestResult(ref)).toEqual(finished);
});

it('does not create a branch for an empty edit', async () => {
  expect(await service().finishGuestResult(ref)).toMatchObject({ state: 'empty', commit: null, cleanup: 'done' });
  expect(await git('for-each-ref', '--format=%(refname)', 'refs/heads/guest/')).toBe('');
});

it('keeps the copy and captured commit when the target branch is occupied', async () => {
  await git('branch', branch());
  await writeFile(path.join(copy.clonePath, 'fix.txt'), 'fix');
  const result = await service().finishGuestResult(ref);
  expect(result).toMatchObject({ state: 'recoverable', error: 'branch-exists' });
  expect(result.commit).toMatch(/^[0-9a-f]{40}$/);
  expect(await git('rev-parse', branch())).toBe(copy.base);
  expect((await lstat(copy.clonePath)).isDirectory()).toBe(true);
  expect((await service().finishGuestResult(ref)).commit).toBe(result.commit);
});

it('refuses a leaked synthetic secret, retaining the commit without importing it into the owner repository', async () => {
  await writeFile(path.join(copy.clonePath, 'leak.txt'), 'synthetic-secret-marker');
  const result = await service().finishGuestResult(ref);
  expect(result).toMatchObject({ state: 'recoverable', error: 'secret' });
  expect(result.commit).toMatch(/^[0-9a-f]{40}$/);
  expect(JSON.stringify(result)).not.toContain('synthetic-secret-marker');
  expect(await git('for-each-ref', '--format=%(refname)', 'refs/heads/guest/', 'refs/parley/agent-copies/')).toBe('');
  expect((await lstat(copy.clonePath)).isDirectory()).toBe(true);
});

it('requires the Host secrets file even for an empty edit', async () => {
  await rm(path.join(attempt, OWN_SECRETS_FILE));
  const capture = vi.fn(captureCopy);
  expect(await service({ capture }).finishGuestResult(ref)).toMatchObject({ state: 'recoverable', error: 'secrets-unavailable' });
  expect(capture).not.toHaveBeenCalled();
  expect((await lstat(copy.clonePath)).isDirectory()).toBe(true);
});

it('shares two parallel attempts across service instances and captures only once', async () => {
  await writeFile(path.join(copy.clonePath, 'fix.txt'), 'fix');
  const capture = vi.fn(captureCopy);
  const a = service({ capture });
  const b = service({ capture });
  const results = await Promise.all([a.finishGuestResult(ref), b.finishGuestResult(ref)]);
  expect(results[0]).toEqual(results[1]);
  expect(results[0].state).toBe('published');
  expect(capture).toHaveBeenCalledTimes(1);
});

it('recovers after branch creation without recapturing or moving that branch', async () => {
  await writeFile(path.join(copy.clonePath, 'fix.txt'), 'fix');
  const publish = async (input: Parameters<typeof publishBranch>[0]) => {
    expect(store().state().result.commit).toBe(input.commit);
    await publishBranch(input);
    throw new Error('synthetic crash after branch write');
  };
  const interrupted = await service({ publish }).finishGuestResult(ref);
  expect(interrupted.state).toBe('recoverable');
  const sha = await git('rev-parse', branch());
  closeWorkDb();
  const capture = vi.fn(captureCopy);
  expect(await service({ capture }).finishGuestResult(ref)).toMatchObject({ state: 'published', commit: sha, cleanup: 'done' });
  expect(capture).not.toHaveBeenCalled();
  expect(await git('rev-parse', branch())).toBe(sha);
});

it.each(['capture', 'publish', 'cleanup'] as const)('recovers a process exit immediately after %s', async boundary => {
  await writeFile(path.join(copy.clonePath, 'fix.txt'), 'fix');
  closeWorkDb();
  const script = `
    import { createGuestResultService } from ${JSON.stringify(new URL('./result.ts', import.meta.url).href)};
    import { captureCopy, publishBranch, removeCopy } from ${JSON.stringify(new URL('../agents-copy/own-copy.ts', import.meta.url).href)};
    const boundary = ${JSON.stringify(boundary)};
    const io = {
      capture: async input => { const out = await captureCopy(input); if (boundary === 'capture') process.exit(73); return out; },
      publish: async input => { const out = await publishBranch(input); if (boundary === 'publish') process.exit(73); return out; },
      remove: async input => { await removeCopy(input); if (boundary === 'cleanup') process.exit(73); },
    };
    await createGuestResultService({ withStoppedWriters: async (_ref, capture) => capture() }, io)
      .finishGuestResult(${JSON.stringify(ref)});
  `;
  await expect(exec(process.execPath, ['--import', 'tsx', '--input-type=module', '-e', script], {
    env: { ...process.env, HOME: path.join(temp, 'home'), USERPROFILE: path.join(temp, 'home') },
  })).rejects.toMatchObject({ code: 73 });
  const checkpoint = store().state().result;
  expect(checkpoint.captureAt).toBeDefined();
  expect(checkpoint.state).toBe(boundary === 'cleanup' ? 'published' : 'capturing');
  const capture = vi.fn(captureCopy);
  const result = await service({ capture }).finishGuestResult(ref);
  expect(result).toMatchObject({ state: 'published', cleanup: 'done' });
  expect(capture).toHaveBeenCalledTimes(boundary === 'capture' ? 1 : 0);
  if (checkpoint.commit !== undefined) expect(result.commit).toBe(checkpoint.commit);
  expect(await git('rev-parse', branch())).toBe(result.commit);
  expect(await git('rev-list', '--count', `${copy.base}..${branch()}`)).toBe('1');
  const objects = (await exec('git', [`--git-dir=${copy.gitDir}`, 'cat-file', '--batch-all-objects', '--batch-check=%(objecttype)'])).stdout.trim().split('\n');
  expect(objects.filter(type => type === 'commit')).toHaveLength(2);
});

it('reuses the same commit after losing the capture return value', async () => {
  await writeFile(path.join(copy.clonePath, 'fix.txt'), 'fix');
  let first: string | null = null;
  const capture = async (input: Parameters<typeof captureCopy>[0]) => {
    first = (await captureCopy(input)).commit;
    throw new Error('synthetic crash before checkpoint');
  };
  expect((await service({ capture }).finishGuestResult(ref)).state).toBe('recoverable');
  closeWorkDb();
  expect(await service().finishGuestResult(ref)).toMatchObject({ state: 'published', commit: first });
});

it('recovers cleanup after deletion succeeded but its checkpoint was not saved', async () => {
  await writeFile(path.join(copy.clonePath, 'fix.txt'), 'fix');
  const remove = async (input: Parameters<typeof removeCopy>[0]) => {
    await removeCopy(input);
    throw new Error('synthetic crash after cleanup');
  };
  expect(await service({ remove }).finishGuestResult(ref)).toMatchObject({ state: 'published', cleanup: 'pending', error: 'cleanup-incomplete' });
  closeWorkDb();
  const capture = vi.fn(captureCopy);
  expect(await service({ capture }).finishGuestResult(ref)).toMatchObject({ state: 'published', cleanup: 'done' });
  expect(capture).not.toHaveBeenCalled();
});

it('does not begin capture when lifecycle cannot prove all writers stopped', async () => {
  const capture = vi.fn(captureCopy);
  const finish = createGuestResultService({ withStoppedWriters: async () => { throw new Error('writers remain'); } }, { capture });
  await expect(finish.finishGuestResult(ref)).rejects.toThrow('writers remain');
  expect(store().state().result).toEqual({ state: 'none' });
  expect(capture).not.toHaveBeenCalled();
});

it('rereads G08 after the lifecycle gate before starting capture', async () => {
  const capture = vi.fn(captureCopy);
  const finish = createGuestResultService({ withStoppedWriters: async (_ref, run) => {
    await updateMap(ref.projectPath, ref.workId, map => { map.sessions[0]!.guestLaunch!.copyId = `guest-${randomUUID()}`; });
    return run();
  } }, { capture });
  await expect(finish.finishGuestResult(ref)).rejects.toThrow();
  expect(capture).not.toHaveBeenCalled();
  expect(store().state().result).toEqual({ state: 'none' });
});

it('rejects a stale instance and map replacement instead of using client supplied paths', async () => {
  await expect(service().finishGuestResult({ ...ref, instanceId: randomUUID() })).rejects.toThrow();
  await updateMap(ref.projectPath, ref.workId, map => { map.sessions[0]!.workspace = { kind: 'clone', path: ref.projectPath, sha: copy.base, branch: `parley/guest/${copyId}` }; });
  await expect(service().finishGuestResult(ref)).rejects.toThrow();
  expect(await readFile(path.join(ref.projectPath, 'tracked.txt'), 'utf8')).toBe('base\n');
  expect(store().state().result).toEqual({ state: 'none' });
});

it.each(['clone', 'state', 'engine.git', 'record', 'copies', 'work-root'] as const)('rejects a linked %s root before capture or cleanup', async target => {
  const original = target === 'clone' ? copy.clonePath : target === 'state' ? path.join(attempt, 'state') : target === 'engine.git' ? copy.gitDir
    : target === 'record' ? path.dirname(copy.gitDir) : target === 'copies' ? path.join(root, 'agent-copies') : root;
  const moved = path.join(temp, 'moved');
  await rename(original, moved);
  await symlink(moved, original);
  const capture = vi.fn(captureCopy);
  const remove = vi.fn(removeCopy);
  await expect(service({ capture, remove }).finishGuestResult(ref)).rejects.toThrow();
  expect(capture).not.toHaveBeenCalled();
  expect(remove).not.toHaveBeenCalled();
  expect((await lstat(moved)).isDirectory()).toBe(true);
});
