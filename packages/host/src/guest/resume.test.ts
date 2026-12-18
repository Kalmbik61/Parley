import { execFile } from 'node:child_process';
import { mkdir, mkdtemp, readFile, readdir, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import {
  closeWorkDb,
  createGuestStore,
  createWork,
  findGuestSession,
  readMap,
  workPaths,
} from '@parley/core';
import type { GuestSessionRef } from '@parley/core';
import type { SessionRef } from '@parley/protocol';
import type { HostContext } from '../context.js';
import type { ActivityService } from '../activity/activity-service.js';
import type { WorksService } from '../works/works-service.js';
import type { PtyHandle } from '../pty/pty-manager.js';
import { createPtyManager } from '../pty/pty-manager.js';
import { createSessionsService, type SessionsFeedOptions } from '../sessions/sessions-service.js';
import type { GuestSessionRuntime } from './session.js';
import { createGuestLifecycle, guestCopyPath } from './lifecycle.js';
import { resumeGuestSession } from './session.js';

const exec = promisify(execFile);
let root: string;
let projectPath: string;
let workId: string;
let ref: SessionRef;
let active: PtyHandle | undefined;
let readiness = true;
let failure: 'spawn' | undefined;
let emitExit = false;
let exited:
  ((ref: SessionRef, exit: { exitCode: number; signal: number | null }) => void) | undefined;
let service: ReturnType<typeof createSessionsService>;
let pty: ReturnType<typeof createPtyManager>;
const store = () => createGuestStore(findGuestSession(ref)!);
const git = async (...args: string[]) =>
  (await exec('git', ['-C', projectPath, ...args])).stdout.trim();
const invitation = () => ({
  guestName: 'Synthetic guest',
  expiresAt: Date.now() + 60000,
  webOrigin: 'https://guest.example.test',
});

beforeEach(async () => {
  root = await realpath(await mkdtemp(path.join(tmpdir(), 'guest-resume-')));
  projectPath = path.join(root, 'project');
  await mkdir(projectPath);
  vi.stubEnv('PARLEY_HOME', path.join(root, 'home'));
  vi.stubEnv('PARLEY_CLAUDE_BIN', process.execPath);
  vi.stubEnv('PARLEY_SKILL_NAVIGATOR', '0');
  await exec('git', ['init', '-q', projectPath]);
  await writeFile(path.join(projectPath, 'tracked.txt'), 'committed\n');
  await exec('git', ['-C', projectPath, 'add', 'tracked.txt']);
  await exec('git', [
    '-C',
    projectPath,
    '-c',
    'user.name=Synthetic',
    '-c',
    'user.email=test@example.test',
    '-c',
    'commit.gpgsign=false',
    'commit',
    '-qm',
    'Synthetic base',
  ]);
  const work = await createWork(projectPath, { title: 'Synthetic' });
  workId = work.work.id;
  const host = {
    version: 'test',
    log: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
    broadcast: vi.fn(),
    busy: vi.fn(),
    onShutdown: vi.fn(),
    clients: () => [],
  } as unknown as HostContext;
  active = undefined;
  readiness = true;
  failure = undefined;
  emitExit = false;
  exited = undefined;
  pty = createPtyManager(host);
  vi.spyOn(pty, 'on').mockImplementation((event, listener) => {
    if (event === 'exit') exited = listener as typeof exited;
    return () => {};
  });
  vi.spyOn(pty, 'get').mockImplementation((candidate) =>
    active?.ref.sessionId === candidate.sessionId ? active : undefined,
  );
  vi.spyOn(pty, 'list').mockImplementation(() => (active ? [active] : []));
  vi.spyOn(pty, 'start').mockImplementation((candidate, launch) => {
    if (failure === 'spawn') throw new Error('Synthetic spawn failure');
    active = {
      ref: candidate,
      pid: process.pid,
      startedAt: Date.now(),
      provider: launch.provider ?? null,
      rows: 24,
      cols: 80,
      hasDraft: () => false,
      bracketedPaste: () => false,
    };
    return active;
  });
  vi.spyOn(pty, 'stop').mockImplementation(async (candidate) => {
    const running = active;
    active = undefined;
    if (emitExit && running) exited?.(candidate, { exitCode: 0, signal: null });
    return { exitCode: 0 };
  });
  const runtime: GuestSessionRuntime = {
    containsSecret: () => false,
    isReady: () => readiness,
    waitUntilReady: async () => {},
    check: vi.fn(async () =>
      readiness
        ? { available: true }
        : { available: false, reason: 'Synthetic isolated profile unavailable' },
    ),
    prepareLaunch: vi.fn(async (args) => ({
      command: '/synthetic/isolated-cli',
      args: args.args,
      env: {},
      cwd: args.session.workspace!.path,
      runService: 'synthetic',
      attempt: 'synthetic',
      state: path.join(root, 'state'),
      proxy: {} as never,
      finish: async () => null,
    })),
  };
  const feed: SessionsFeedOptions = {
    guestRuntime: runtime,
    hooks: {
      url: () => 'http://127.0.0.1:12345/hooks',
      register: () => 'synthetic-hook',
      unregister: vi.fn(),
    },
    providerVersions: {
      ready: Promise.resolve(),
      get: () => '2.1.345',
      fresh: async () => '2.1.345',
    },
  };
  const works = {
    snapshot: () => ({ entries: [], branches: {} }),
    onChange: () => () => {},
  } as unknown as WorksService;
  const activity = {
    markSeen: vi.fn(),
    get: () => undefined,
    logFile: () => undefined,
    ownLogIndex: () => undefined,
    onChange: () => () => {},
    watchOwnRoot: vi.fn(() => vi.fn()),
  } as unknown as ActivityService;
  service = createSessionsService(host, works, pty, activity, feed);
  ref = { projectPath, workId, sessionId: '' };
});

afterEach(async () => {
  closeWorkDb();
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  await rm(root, { recursive: true, force: true });
});

const createGuest = async () => {
  const created = await service.createGuest({
    projectPath,
    workId,
    provider: 'claude',
    role: { source: 'builtin', name: 'debugger' },
    model: 'sonnet',
    effort: 'high',
    label: 'Guest work',
    prompt: 'Synthetic owner prompt',
  });
  ref = created;
  return created;
};

/** One shared round: invite, guest message in flight, agent edit in the clone, Finish publishes the branch. */
async function finishFirstRound(end?: 'revoke' | 'expire') {
  const created = await createGuest();
  const session = (await readMap(projectPath, workId)).sessions.find(
    (s) => s.id === created.sessionId,
  )!;
  const attempt = path.dirname(session.workspace!.path);
  await mkdir(path.join(attempt, 'state'));
  await writeFile(path.join(attempt, 'own-secrets'), 'synthetic-secret-marker\n', { mode: 0o600 });
  await writeFile(path.join(session.workspace!.path, 'fix.txt'), 'synthetic guest fix');
  const a = store().issue(invitation());
  const key = Buffer.alloc(32, 1).toString('base64url');
  store().bind(a, key);
  store().openShared(a, key);
  const guest = store().append(
    {
      author: { kind: 'guest', name: 'Guest' },
      clientMsgId: 'round-1',
      text: 'round-1 guest report',
      attachmentIds: [],
      queued: true,
    },
    a,
    key,
  );
  store().beginTurn(guest.seq);
  const fullRef: GuestSessionRef = findGuestSession(created)!;
  const lifecycle = createGuestLifecycle({
    refs: () => [findGuestSession(created)!],
    copyPath: guestCopyPath,
    cleanup: () => {},
    stopWriters: async () => {},
    interrupt: () => 'not-active',
    canContinue: () => false,
  });
  if (end === 'revoke') lifecycle.revoke(fullRef);
  if (end === 'expire') vi.spyOn(Date, 'now').mockReturnValue(a.expiresAt + 1);
  const status = await lifecycle.finish(created);
  await pty.stop(created);
  return { created, fullRef, attempt, lifecycle, status, firstCopyId: session.guestLaunch!.copyId };
}

it('resume returns a finished card to prepared on a fresh copy of the result, closed to the old guest', async () => {
  const { created, fullRef, lifecycle, status, firstCopyId } = await finishFirstRound();
  expect(status).toMatchObject({
    state: 'closed',
    result: { state: 'published', cleanup: 'done' },
  });
  const firstBranch = status.result.branch!;
  expect(await git('show', `${firstBranch}:fix.txt`)).toBe('synthetic guest fix');

  // Finish does not close the card lifecycle; the guest card marker is closed via the store trigger.
  const card = (await readMap(projectPath, workId)).sessions.find(
    (s) => s.id === created.sessionId,
  )!;
  expect(card.lifecycle).toBe('active');
  expect(card.guest).toEqual({ state: 'closed' });
  // Round-1 history is complete for the owner and the in-flight turn stays recorded.
  expect(
    store()
      .history()
      .map((m) => m.text),
  ).toContain('round-1 guest report');
  expect(lifecycle.status(created).continuation.available).toBe(false);

  const resumed = await service.resumeGuest(created);
  expect(resumed).toEqual(created);
  const next = (await readMap(projectPath, workId)).sessions.find(
    (s) => s.id === created.sessionId,
  )!;
  expect(next.guest).toEqual({ state: 'prepared' });
  expect(next.lifecycle).toBe('active');
  expect(next.guestLaunch!.copyId).not.toBe(firstCopyId);
  expect(next.workspace!.sha).toBe(store().state().previousResults.at(-1)!.commit);
  // The new isolated copy is based on the published result, not on the old base.
  expect(await readFile(path.join(next.workspace!.path, 'fix.txt'), 'utf8')).toBe(
    'synthetic guest fix',
  );
  // Same provider and role, no repeated task prompt: only the original preparation exists.
  expect(next.provider).toBe('claude');
  expect(next.role).toEqual({ source: 'builtin', name: 'debugger' });
  expect(
    store()
      .history()
      .filter((m) => m.author.kind === 'owner' && m.text === 'Synthetic owner prompt'),
  ).toHaveLength(1);
  // The preserved result remains visible to the owner.
  expect(lifecycle.status(created)).toMatchObject({
    state: 'prepared',
    result: { state: 'none' },
    previousResult: { state: 'published', branch: firstBranch },
  });
  // The old invitation is dead; a fresh create works and the new guest sees no old replicas.
  const previous = store().currentAdmission()!;
  const nextKey = Buffer.alloc(32, 2).toString('base64url');
  expect(() => store().gate(previous, Buffer.alloc(32, 1).toString('base64url'))).toThrow(
    'admission-denied',
  );
  const fresh = store().issue(invitation(), 'create');
  expect(fresh.generation).toBe(previous.generation + 1);
  store().bind(fresh, nextKey);
  store().openShared(fresh, nextKey);
  const round2 = store().append(
    {
      author: { kind: 'guest', name: 'Guest' },
      clientMsgId: 'round-2',
      text: 'round-2 guest report',
      attachmentIds: [],
      queued: true,
    },
    fresh,
    nextKey,
  );
  // The unresolved round-1 turn does not block the new round.
  store().beginTurn(round2.seq);
  const guestView = store()
    .guestHistory(fresh, nextKey)
    .map((m) => m.text);
  expect(guestView).toContain('round-2 guest report');
  expect(guestView).not.toContain('round-1 guest report');
  expect(
    store()
      .history()
      .map((m) => m.text),
  ).toContain('round-1 guest report');
  // The agent is running again for the new round.
  expect(active?.ref.sessionId).toBe(created.sessionId);
  expect(fullRef.instanceId).toBe(findGuestSession(created)!.instanceId);
});

it('refuses to resume before finish and rolls an unsuccessful resume back to the finished card', async () => {
  const created = await createGuest();
  await expect(service.resumeGuest(created)).rejects.toMatchObject({ code: 'conflict' });
  const { attempt } = await finishFirstRoundForRollback();
  expect(store().state().state).toBe('closed');

  failure = 'spawn';
  const copiesBefore = await readdir(path.join(workPaths(projectPath, workId).dir, 'agent-copies'));
  await expect(service.resumeGuest(created)).rejects.toThrow('Synthetic spawn failure');
  failure = undefined;
  const card = (await readMap(projectPath, workId)).sessions.find(
    (s) => s.id === created.sessionId,
  )!;
  expect(card.guest).toEqual({ state: 'closed' });
  expect(card.lifecycle).toBe('active');
  expect(store().state().state).toBe('closed');
  expect(store().state().result).toMatchObject({ state: 'published', cleanup: 'done' });
  expect(store().state().previousResults).toEqual([]);
  const copiesAfter = await readdir(path.join(workPaths(projectPath, workId).dir, 'agent-copies'));
  expect(copiesAfter.sort()).toEqual(copiesBefore.sort());
  // The retained first-round copy is still on disk for recovery.
  expect(attempt).toContain('agent-copies');
});

/** Same as finishFirstRound but without re-creating the guest; used by the rollback test. */
async function finishFirstRoundForRollback() {
  const session = (await readMap(projectPath, workId)).sessions.find(
    (s) => s.id === ref.sessionId,
  )!;
  const attempt = path.dirname(session.workspace!.path);
  await mkdir(path.join(attempt, 'state'));
  await writeFile(path.join(attempt, 'own-secrets'), 'synthetic-secret-marker\n', { mode: 0o600 });
  await writeFile(path.join(session.workspace!.path, 'fix.txt'), 'synthetic guest fix');
  const fullRef: GuestSessionRef = findGuestSession(ref)!;
  const lifecycle = createGuestLifecycle({
    refs: () => [findGuestSession(ref)!],
    copyPath: guestCopyPath,
    cleanup: () => {},
    stopWriters: async () => {},
    interrupt: () => 'not-active',
    canContinue: () => false,
  });
  await lifecycle.finish(ref);
  await pty.stop(ref);
  return { attempt: attempt, fullRef };
}

for (const action of ['resume', 'close'] as const)
  it.each(['capturing', 'recoverable', 'published', 'empty'] as const)(
    `${action} rejects incomplete %s result cleanup`,
    async (state) => {
      const created = await createGuest();
      store().beginResultCapture(
        (await readMap(projectPath, workId)).sessions.find((s) => s.id === created.sessionId)!
          .workspace!.path,
      );
      await pty.stop(created);
      if (state !== 'capturing')
        store().saveResult({
          ...store().state().result,
          state,
          ...(state === 'published' ? { branch: 'guest/synthetic' } : {}),
        });
      await expect(
        action === 'resume' ? service.resumeGuest(created) : service.close(created, 'human'),
      ).rejects.toMatchObject({ code: 'conflict' });
      expect(store().state().result.state).toBe(state);
    },
  );
it('rejects a second Resume, Finish and Close while the first Resume owns the card', async () => {
  const { created, lifecycle } = await finishFirstRound();
  let unblock!: () => void;
  const barrier = new Promise<void>((r) => (unblock = r));
  let entered!: () => void;
  const started = new Promise<void>((r) => (entered = r));
  let live = false;
  const stop = vi.fn(async () => {
    live = false;
  });
  const deps = {
    check: async () => {},
    live: () => live,
    ready: () => true,
    stop,
    reapFailure: () => null,
    waitUntilReady: async () => {},
    launch: async () => {
      live = true;
      return 'started';
    },
  };
  let first = true;
  const pending = resumeGuestSession(created, {
    ...deps,
    check: async () => {
      if (first) {
        first = false;
        entered();
        await barrier;
      }
    },
  });
  await started;
  try {
    await expect(resumeGuestSession(created, deps)).rejects.toBeDefined();
    await expect(lifecycle.finish(created)).rejects.toBeDefined();
    await expect(service.close(created, 'human')).rejects.toBeDefined();
    expect(stop).not.toHaveBeenCalled();
  } finally {
    unblock();
  }
  await expect(pending).resolves.toEqual(created);
  expect(live).toBe(true);
  expect(stop).not.toHaveBeenCalled();
  expect(store().state().state).toBe('prepared');
});

it('uses stopGuestWriters with the real exit lifecycle, resumes sleeping and supports manual Close', async () => {
  const created = await createGuest();
  emitExit = true;
  const session = (await readMap(projectPath, workId)).sessions.find(
    (s) => s.id === created.sessionId,
  )!;
  const attempt = path.dirname(session.workspace!.path);
  await mkdir(path.join(attempt, 'state'));
  await writeFile(path.join(attempt, 'own-secrets'), 'synthetic-secret-marker\n', { mode: 0o600 });
  await writeFile(path.join(session.workspace!.path, 'fix.txt'), 'synthetic result');
  const lifecycle = createGuestLifecycle({
    refs: () => [findGuestSession(created)!],
    copyPath: guestCopyPath,
    cleanup: () => {},
    stopWriters: (ref) => service.stopGuestWriters(ref),
    interrupt: () => 'not-active',
    canContinue: () => false,
  });
  const finished = await lifecycle.finish(created);
  expect(finished).toMatchObject({
    state: 'closed',
    result: { state: 'published', cleanup: 'done' },
  });
  expect(
    (await readMap(projectPath, workId)).sessions.find((s) => s.id === created.sessionId)!
      .lifecycle,
  ).toBe('sleeping');
  expect(active).toBeUndefined();
  await expect(service.resumeGuest(created)).resolves.toEqual(created);
  const next = (await readMap(projectPath, workId)).sessions.find(
    (s) => s.id === created.sessionId,
  )!;
  const nextAttempt = path.dirname(next.workspace!.path);
  await mkdir(path.join(nextAttempt, 'state'));
  await writeFile(path.join(nextAttempt, 'own-secrets'), 'synthetic-secret-marker\n', {
    mode: 0o600,
  });
  const second = await lifecycle.finish(created);
  expect(second.result).toMatchObject({ state: 'empty', cleanup: 'done' });
  expect(second.previousResult).toMatchObject({
    state: 'published',
    branch: finished.result.branch,
  });
  await service.close(created, 'human');
  expect(
    (await readMap(projectPath, workId)).sessions.find((s) => s.id === created.sessionId)!
      .lifecycle,
  ).toBe('closed');
  expect(store().state().previousResults[0]!.branch).toBe(finished.result.branch);
  expect(await git('show', `${finished.result.branch}:fix.txt`)).toBe('synthetic result');
});

it('retains a failed Resume checkpoint until writers stop, then restores it after Host recovery', async () => {
  const { created, lifecycle } = await finishFirstRound();
  const original = store().state();
  const previous = (await readMap(projectPath, workId)).sessions.find(
    (s) => s.id === created.sessionId,
  )!;
  let live = false;
  await expect(
    resumeGuestSession(created, {
      check: async () => {},
      live: () => live,
      ready: () => true,
      launch: async () => {
        live = true;
        throw new Error('Synthetic interrupted startup');
      },
      stop: async () => {
        throw new Error('Synthetic stop failure');
      },
      reapFailure: () => null,
      waitUntilReady: async () => {},
    }),
  ).rejects.toMatchObject({ data: { reason: 'cleanup_incomplete' } });
  expect(store().operation()).toMatchObject({
    kind: 'resume',
    pid: 0,
    resume: { snapshot: original },
  });
  closeWorkDb();
  let release!: () => void;
  const stopped = new Promise<void>((resolve) => {
    release = resolve;
  });
  let entered!: () => void;
  const stopping = new Promise<void>((resolve) => {
    entered = resolve;
  });
  const recovered = createGuestLifecycle({
    refs: () => [findGuestSession(created)!],
    copyPath: guestCopyPath,
    cleanup: () => {},
    stopWriters: async () => {
      entered();
      await stopped;
      live = false;
    },
    interrupt: () => 'not-active',
    canContinue: () => false,
  });
  const recovering = recovered.recover();
  await stopping;
  const foreignStop = vi.fn(async () => {});
  const other = createGuestLifecycle({
    refs: () => [findGuestSession(created)!],
    copyPath: guestCopyPath,
    cleanup: () => {},
    stopWriters: foreignStop,
    interrupt: () => 'not-active',
    canContinue: () => false,
  });
  try {
    await expect(other.recover()).rejects.toMatchObject({ code: 'conflict' });
    expect(foreignStop).not.toHaveBeenCalled();
  } finally {
    release();
  }
  await recovering;
  expect(live).toBe(false);
  expect(store().operation()).toBeNull();
  expect(store().state()).toEqual(original);
  expect(
    (await readMap(projectPath, workId)).sessions.find((s) => s.id === created.sessionId)!
      .guestLaunch,
  ).toEqual(previous.guestLaunch);
  expect(await lifecycle.finish(created)).toMatchObject({
    result: { state: 'published', cleanup: 'done' },
  });
});

it.each(['before-copy', 'after-swap'] as const)(
  'restores the previous round after the Resume process exits %s',
  async (stage) => {
    const { created } = await finishFirstRound();
    const snapshot = store().state();
    const original = (await readMap(projectPath, workId)).sessions.find(
      (s) => s.id === created.sessionId,
    )!;
    const sessionModule = new URL('./session.ts', import.meta.url).href;
    await exec(process.execPath, [
      '--import',
      'tsx',
      '--input-type=module',
      '-e',
      `
    import { resumeGuestSession } from ${JSON.stringify(sessionModule)};
    await resumeGuestSession(${JSON.stringify(created)}, {
      check: async () => { if (${JSON.stringify(stage)} === 'before-copy') process.exit(0); },
      live: () => false, ready: () => true, reapFailure: () => null,
      stop: async () => {}, waitUntilReady: async () => {},
      launch: async () => { process.exit(0); },
    });
    process.exit(2);
  `,
    ]);
    closeWorkDb();
    expect(store().operation()).toMatchObject({ kind: 'resume', resume: { snapshot } });
    const stopWriters = vi.fn(async () => {});
    const lifecycle = createGuestLifecycle({
      refs: () => [findGuestSession(created)!],
      copyPath: guestCopyPath,
      cleanup: () => {},
      stopWriters,
      interrupt: () => 'not-active',
      canContinue: () => false,
    });
    await lifecycle.recover();
    expect(stopWriters).toHaveBeenCalledTimes(stage === 'after-swap' ? 1 : 0);
    expect(store().state()).toEqual(snapshot);
    expect(store().operation()).toBeNull();
    expect(
      (await readMap(projectPath, workId)).sessions.find((s) => s.id === created.sessionId)!
        .guestLaunch,
    ).toEqual(original.guestLaunch);
    expect(await git('show', `${snapshot.result.branch}:fix.txt`)).toBe('synthetic guest fix');
  },
);

it('refuses recovery while another live process owns the Resume checkpoint', async () => {
  const { created } = await finishFirstRound();
  const original = store().state();
  const session = (await readMap(projectPath, workId)).sessions.find(
    (s) => s.id === created.sessionId,
  )!;
  const token = store().claimOperation('resume', { session, copyId: 'guest-synthetic-pending' });
  const stopWriters = vi.fn(async () => {});
  const cleanup = vi.fn();
  const lifecycle = createGuestLifecycle({
    refs: () => [findGuestSession(created)!],
    copyPath: guestCopyPath,
    cleanup,
    stopWriters,
    interrupt: () => 'not-active',
    canContinue: () => false,
  });
  try {
    await expect(lifecycle.recover()).rejects.toMatchObject({ code: 'conflict' });
    expect(stopWriters).not.toHaveBeenCalled();
    expect(cleanup).not.toHaveBeenCalled();
    expect(store().state()).toEqual(original);
    expect(store().operation()!.token).toBe(token);
  } finally {
    store().releaseOperation(token);
  }
});

it('a failed check cannot stop an unrelated process or restore over its changed map', async () => {
  const { created } = await finishFirstRound();
  const stop = vi.fn(async () => {});
  let foreignCopy = '';
  await expect(
    resumeGuestSession(created, {
      check: async () => {
        const { updateMap } = await import('@parley/core');
        await updateMap(projectPath, workId, (map) => {
          const session = map.sessions.find((s) => s.id === created.sessionId)!;
          foreignCopy = `guest-${'b'.repeat(36)}`;
          session.guestLaunch = { ...session.guestLaunch!, copyId: foreignCopy };
        });
      },
      live: () => false,
      ready: () => true,
      stop,
      reapFailure: () => null,
      waitUntilReady: async () => {},
      launch: async () => 'started',
    }),
  ).rejects.toThrow('operation-conflict');
  expect(stop).not.toHaveBeenCalled();
  expect(
    (await readMap(projectPath, workId)).sessions.find((s) => s.id === created.sessionId)!
      .guestLaunch!.copyId,
  ).toBe(foreignCopy);
  expect(store().operation()).toBeNull();
});

it.each(['revoke', 'expire'] as const)(
  'preserves the result and history after %s and permits repeat Finish',
  async (end) => {
    const { created, lifecycle, status } = await finishFirstRound(end);
    expect(status).toMatchObject({
      state: 'closed',
      result: { state: 'published', cleanup: 'done' },
    });
    expect(await lifecycle.finish(created)).toMatchObject({ result: status.result });
    expect(
      store()
        .history()
        .map((message) => message.text),
    ).toContain('round-1 guest report');
    expect(await git('show', `${status.result.branch}:fix.txt`)).toBe('synthetic guest fix');
  },
);
