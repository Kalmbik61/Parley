import { spawn, type ChildProcess } from 'node:child_process';
import { createHash } from 'node:crypto';
import { constants } from 'node:fs';
import { lstat, mkdir, mkdtemp, open, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import path from 'node:path';
import {
  createGuestStore,
  findGuestSession,
  ownSandboxProfile,
  ownSandboxRunService,
  resolveRunnerBinary,
  viewMap,
  workPaths,
  writeOwnSandboxProfile,
} from '@parley/core';
import type { GuestSessionRef } from '@parley/core';
import type { GuestPreviewStatus, SessionRef } from '@parley/protocol';
import { HostError } from '../errors.js';
import {
  OWN_SANDBOX_DEFAULT_GATE,
  ownSandboxProblem,
  type OwnSandboxGate,
} from '../own-sandbox/run.js';
import { reapOwnSandbox } from '../pty/own-reaper.js';
import { guestCopyPath } from './lifecycle.js';
import { verifyPreparedGuestRecovery } from './session.js';
import {
  previewPreload,
  previewResponds,
  startPreviewBroker,
  type PreviewBroker,
} from './preview-broker.js';
import {
  copyPreviewDependencies,
  isPreviewDependencyLink,
  PreviewFailure,
  previewRuntimeFiles,
  readPreviewPackage,
} from './preview-files.js';

interface Receipt {
  version: 1;
  instanceId: string;
  copyId: string;
  link: boolean;
  socketDirectory: string;
}
interface Run {
  ref: GuestSessionRef;
  clone: string;
  status: GuestPreviewStatus;
  cancelled: boolean;
  child?: ChildProcess;
  broker?: PreviewBroker;
  socketDirectory?: string;
  prepared: Promise<void>;
  prepareDone(): void;
  stopping?: Promise<GuestPreviewStatus>;
}
const files = (clone: string) => {
  const attempt = path.dirname(clone);
  return {
    attempt,
    state: path.join(attempt, 'preview-state'),
    receipt: path.join(attempt, 'guest-preview.json'),
    profile: path.join(attempt, 'guest-preview.sb'),
    preload: path.join(attempt, 'guest-preview-preload.cjs'),
    service: ownSandboxRunService(
      `preview-${createHash('sha256').update(attempt).digest('hex').slice(0, 32)}`,
    ),
  };
};
const stopped: GuestPreviewStatus = { state: 'stopped' };
const readReceipt = async (file: string): Promise<Receipt | null> => {
  const handle = await open(file, constants.O_RDONLY | constants.O_NOFOLLOW).catch((error) => {
    if (error.code === 'ENOENT') return null;
    throw new PreviewFailure('cleanup_incomplete');
  });
  if (!handle) return null;
  try {
    const stat = await handle.stat();
    if (!stat.isFile() || stat.nlink !== 1 || stat.size > 2048)
      throw new PreviewFailure('cleanup_incomplete');
    return JSON.parse(await handle.readFile('utf8')) as Receipt;
  } finally {
    await handle.close();
  }
};
const delay = () => new Promise<void>((resolve) => setTimeout(resolve, 50));

/** No shell, provider credentials, inherited options or command/log surface is exposed by owner RPC. */
export function createGuestPreview(options: { gate?: OwnSandboxGate; home?: string } = {}) {
  const runs = new Map<string, Run>();
  const resolve = (target: SessionRef) => {
    const ref = findGuestSession(target);
    if (!ref) throw new HostError('not_found', 'Guest session not found');
    return ref;
  };
  const cleanup = async (ref: GuestSessionRef, clone: string) => {
    const f = files(clone);
    const receipt = await readReceipt(f.receipt);
    if (!receipt) return false;
    const copyId = path.basename(path.dirname(f.attempt));
    if (
      receipt.version !== 1 ||
      receipt.instanceId !== ref.instanceId ||
      receipt.copyId !== copyId ||
      typeof receipt.link !== 'boolean'
    )
      throw new PreviewFailure('cleanup_incomplete');
    if (!/^\/private\/tmp\/parley-preview-[A-Za-z0-9]{6}$/.test(receipt.socketDirectory))
      throw new PreviewFailure('cleanup_incomplete');
    const socketStat = await lstat(receipt.socketDirectory).catch(() => null);
    if (
      socketStat &&
      (!socketStat.isDirectory() ||
        socketStat.isSymbolicLink() ||
        socketStat.uid !== process.getuid?.() ||
        (socketStat.mode & 0o077) !== 0)
    )
      throw new PreviewFailure('cleanup_incomplete');
    const reaped = await reapOwnSandbox(f.service);
    if (!reaped.ok) throw new PreviewFailure('cleanup_incomplete');
    if (receipt.link) {
      const link = path.join(clone, 'node_modules');
      if (!(await isPreviewDependencyLink(link, path.join(f.state, 'node_modules'))))
        throw new PreviewFailure('cleanup_incomplete');
      await rm(link, { force: true });
    }
    await rm(f.state, { recursive: true, force: true });
    await rm(f.profile, { force: true });
    await rm(f.preload, { force: true });
    await rm(receipt.socketDirectory, { recursive: true, force: true });
    await rm(f.receipt);
    return true;
  };
  const stopRun = async (run: Run): Promise<GuestPreviewStatus> => {
    const ref = run.ref;
    if (run.stopping) return run.stopping;
    run.cancelled = true;
    run.status = { state: 'stopping' };
    run.stopping = (async () => {
      try {
        await run.prepared;
        await run.broker?.close();
        run.child?.kill('SIGKILL');
        const cleaned = await cleanup(ref, run.clone);
        if (!cleaned && run.socketDirectory)
          await rm(run.socketDirectory, { recursive: true, force: true });
        run.status = stopped;
        return run.status;
      } catch {
        run.status = { state: 'failed', reason: 'cleanup_incomplete' };
        throw new HostError(
          'conflict',
          'Guest preview processes could not be stopped; the copy was retained',
        );
      } finally {
        delete run.stopping;
      }
    })();
    return run.stopping;
  };
  const stop = async (target: SessionRef): Promise<GuestPreviewStatus> => {
    const ref = resolve(target);
    const run = runs.get(ref.instanceId);
    if (run) return stopRun(run);
    await cleanup(ref, guestCopyPath(ref));
    return stopped;
  };
  return {
    status(target: SessionRef): GuestPreviewStatus {
      return runs.get(resolve(target).instanceId)?.status ?? stopped;
    },
    stop,
    async recover(refs: readonly SessionRef[]): Promise<void> {
      let incomplete = false;
      for (const ref of refs) {
        try { await stop(ref); } catch { incomplete = true; }
      }
      if (incomplete) throw new HostError('conflict', 'Guest preview recovery incomplete; access remains closed');
    },
    async stopAll(): Promise<void> {
      await Promise.all([...runs.values()].map((run) => stopRun(run)));
    },
    async start(
      target: SessionRef,
      port: number,
      copyDependencies = false,
    ): Promise<GuestPreviewStatus> {
      const ref = resolve(target);
      const existing = runs.get(ref.instanceId);
      if (existing && !['stopped', 'failed'].includes(existing.status.state))
        throw new HostError('conflict', 'The guest preview is already starting or running');
      if (!Number.isInteger(port) || port < 1024 || port > 65535)
        throw new HostError('bad_request', 'Invalid preview port');
      // The sandbox profile has no here + preview shape: the owner runs the site from the folder.
      if (viewMap(ref.projectPath, ref.workId, (map) => map.sessions.find((session) => session.id === ref.sessionId)?.guestLaunch?.mode === 'here'))
        throw new HostError('conflict', 'In here mode the agent edits your folder directly; run the site from it yourself');
      const clone = guestCopyPath(ref);
      let prepareDone!: () => void;
      const run: Run = {
        ref,
        clone,
        status: { state: 'starting' },
        cancelled: false,
        prepared: new Promise<void>((resolve) => {
          prepareDone = resolve;
        }),
        prepareDone: () => prepareDone(),
      };
      runs.set(ref.instanceId, run);
      let checkedAt = 0;
      const current = (force = false) => {
        if (run.cancelled) throw new PreviewFailure('unavailable');
        const now = Date.now();
        if (!force && now - checkedAt < 50) return;
        checkedAt = now;
        const store = createGuestStore(ref);
        const active = viewMap(
          ref.projectPath,
          ref.workId,
          (map) =>
            map.work.status === 'active' &&
            map.sessions.find((session) => session.id === ref.sessionId)?.lifecycle !== 'closed',
        );
        if (
          !active ||
          run.cancelled ||
          guestCopyPath(ref) !== clone ||
          ['closed', 'revoked'].includes(store.state().state) ||
          store.operation()
        )
          throw new PreviewFailure('unavailable');
      };
      const f = files(clone);
      try {
        try {
          current();
          if (await ownSandboxProblem(options.gate ?? OWN_SANDBOX_DEFAULT_GATE))
            throw new PreviewFailure('unavailable');
          await verifyPreparedGuestRecovery(ref);
          await cleanup(ref, clone);
          const pkg = await readPreviewPackage(clone);
          current();
          const modules = path.join(clone, 'node_modules');
          const installed = await lstat(modules).catch((error) => {
            if (error.code !== 'ENOENT') throw error;
            return null;
          });
          if (installed && (!installed.isDirectory() || (await realpath(modules)) !== modules))
            throw new PreviewFailure('dependencies_unsafe', 'external_link');
          const link = pkg.needsDependencies && !installed;
          if (link && !copyDependencies) throw new PreviewFailure('dependencies_missing');
          const [node, npm] = await Promise.all([
            resolveRunnerBinary('node', { PATH: process.env['PATH'] }),
            resolveRunnerBinary('npm', { PATH: process.env['PATH'] }),
          ]);
          const nodePath = await realpath(node.path);
          const npmPath = await realpath(npm.path);
          if (path.basename(npmPath) !== 'npm-cli.js') throw new PreviewFailure('unavailable');
          run.socketDirectory = await mkdtemp('/private/tmp/parley-preview-');
          const socket = path.join(run.socketDirectory, 'site.sock');
          const receipt: Receipt = {
            version: 1,
            instanceId: ref.instanceId,
            copyId: path.basename(path.dirname(f.attempt)),
            link,
            socketDirectory: run.socketDirectory,
          };
          await writeFile(f.receipt, JSON.stringify(receipt), { flag: 'wx', mode: 0o600 });
          run.broker = await startPreviewBroker(port, socket);
          await mkdir(f.state, { mode: 0o700 });
          const home = path.join(f.state, 'home');
          await mkdir(home);
          if (link) {
            await copyPreviewDependencies(
              path.join(await realpath(ref.projectPath), 'node_modules'),
              path.join(f.state, 'node_modules'),
              () => current(),
            );
            current(true);
            await symlink(path.join(f.state, 'node_modules'), modules);
          }
          await writeFile(path.join(home, 'npm-user.conf'), '', { mode: 0o600 });
          await writeFile(path.join(home, 'npm-global.conf'), '', { mode: 0o600 });
          const args = [npmPath, 'run', 'dev'];
          // Keep a plain Astro script's fixed port internal; a duplicate --port becomes an array.
          const scriptPort = Number(
            /^[ \t]*astro[ \t]+dev[ \t]+--port(?:[ \t]+|=)(\d{1,5})[ \t]*$/.exec(pkg.script)?.[1],
          );
          const fixedPort = scriptPort > 0 && scriptPort <= 65535 ? scriptPort : undefined;
          if (/(?:^|\s)next\s+dev(?:\s|$)/.test(pkg.script))
            args.push('--', '--hostname', '127.0.0.1', '--port', String(port));
          else if (/(?:^|\s)(?:vite|astro)(?:\s|$)/.test(pkg.script)) {
            args.push('--', '--host', '127.0.0.1');
            if (fixedPort === undefined) args.push('--port', String(port));
          }
          await writeFile(f.preload, previewPreload(socket, port, fixedPort), {
            flag: 'wx',
            mode: 0o600,
          });
          const sandbox = await ownSandboxProfile({
            guest: { readOnly: false, previewPort: port, previewSocket: socket },
            copy: clone,
            state: f.state,
            attempt: f.attempt,
            profileFile: f.profile,
            runService: f.service,
            hostPort: 1,
            proxyPort: 1,
            project: ref.projectPath,
            parleyState: workPaths(ref.projectPath, ref.workId).dir,
            readAllow: [
              nodePath,
              path.dirname(path.dirname(npmPath)),
              ...(await previewRuntimeFiles(nodePath)),
            ],
            readDeny: [],
            cli: nodePath,
            args,
            ...(options.home === undefined ? {} : { home: options.home }),
          });
          await writeOwnSandboxProfile(sandbox);
          current(true);
          const url = `http://127.0.0.1:${port}`;
          run.child = spawn(sandbox.argv[0]!, sandbox.argv.slice(1), {
            cwd: clone,
            detached: true,
            stdio: 'ignore',
            env: {
              PATH: `${path.dirname(nodePath)}:/usr/bin:/bin:/usr/sbin:/sbin`,
              HOME: home,
              TMPDIR: f.state,
              LANG: 'en_US.UTF-8',
              HOST: '127.0.0.1',
              PORT: String(port),
              NODE_ENV: 'development',
              npm_config_cache: path.join(f.state, 'cache'),
              OPENSSL_CONF: '/dev/null',
              NODE_OPTIONS: `--require=${JSON.stringify(f.preload)}`,
              npm_config_userconfig: path.join(home, 'npm-user.conf'),
              npm_config_globalconfig: path.join(home, 'npm-global.conf'),
              npm_config_update_notifier: 'false',
              npm_config_audit: 'false',
              npm_config_fund: 'false',
            },
          });
          let exited = false;
          run.child.once('error', () => {
            exited = true;
          });
          run.child.once('exit', () => {
            exited = true;
            if (run.status.state === 'running')
              void stop(ref).then(
                () => {
                  run.status = { state: 'failed', reason: 'startup_failed' };
                },
                () => {},
              );
          });
          const deadline = Date.now() + 10_000;
          while (Date.now() < deadline) {
            current();
            if (exited) throw new PreviewFailure('startup_failed');
            if (await previewResponds(url)) {
              current(true);
              if (exited) throw new PreviewFailure('startup_failed');
              run.status = { state: 'running', url };
              return run.status;
            }
            await delay();
          }
          throw new PreviewFailure('startup_failed');
        } finally {
          run.prepareDone();
        }
      } catch (error) {
        const cancelled = run.cancelled;
        await stop(ref);
        run.status =
          cancelled && error instanceof PreviewFailure && error.reason === 'unavailable'
            ? stopped
            : {
                state: 'failed',
                reason: error instanceof PreviewFailure ? error.reason : 'startup_failed',
                ...(error instanceof PreviewFailure && error.detail
                  ? { detail: error.detail }
                  : {}),
              };
        return run.status;
      }
    },
  };
}
export type GuestPreview = ReturnType<typeof createGuestPreview>;
