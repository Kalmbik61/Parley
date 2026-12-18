/** Локальный G19: node --import tsx packages/desktop/e2e/guest-stand.ts. Сначала закрыть Electron, затем stand.close(). */
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdir, mkdtemp, readFile, realpath, rm } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { createConnection } from 'node:net';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';
import { findRunnerBinary } from '@parley/core';
import { PROTOCOL_VERSION, type GuestOwnerMethodName, type GuestOwnerParams, type GuestOwnerResults, type MethodName, type Params, type Results, type SessionRef } from '@parley/protocol';

type StandMethod = MethodName | GuestOwnerMethodName;
type StandParams<M extends StandMethod> = M extends GuestOwnerMethodName ? GuestOwnerParams<M> : M extends MethodName ? Params<M> : never;
type StandResults = Results & GuestOwnerResults;
export interface GuestStandOptions {
  /** Русский ручной сценарий; не связан с locale гостевого браузера в регрессионных тестах. */
  manualDemo?: boolean;
  hostedGuest?: { root: string; origin: string };
  /** TLS forwarder принадлежит вызывающему: только loopback WSS и временный CA, доверенный дочерним Bridge. */
  frontRelay?: (targetPort: number) => Promise<{ relay: string; caFile: string }>;
}
export interface GuestStand {
  root: string;
  home: string;
  userHome: string;
  projectPath: string;
  workId: string;
  relay: string;
  electronEnv: Record<string, string>;
  rpc<M extends StandMethod>(method: M, params: StandParams<M>): Promise<StandResults[M]>;
  prepare(options?: { role?: 'debugger' | 'planner'; prompt?: string; label?: string }): Promise<SessionRef>;
  close(): Promise<void>;
}

/** Не меняет process.env вызывающего теста; реальные входы, proxy и настройки оболочки не наследуются. */
export async function startGuestStand(options: GuestStandOptions = {}): Promise<GuestStand> {
  if (process.platform !== 'darwin') throw new Error('Guest stand requires macOS Sandbox');
  const manualDemo = options.manualDemo === true;
  const cli = await realpath(await findRunnerBinary('claude'));
  // Короткий путь нужен для unix-сокетов Sandbox на macOS.
  const root = await realpath(await mkdtemp('/tmp/gs-'));
  const home = path.join(root, 'parley');
  const userHome = path.join(root, 'user');
  await mkdir(userHome);
  const electronEnv: Record<string, string> = {
    PATH: [path.dirname(process.execPath), path.dirname(cli), '/usr/bin', '/bin', '/usr/sbin', '/sbin'].join(path.delimiter),
    HOME: userHome, PARLEY_HOME: home, CLAUDE_CONFIG_DIR: path.join(userHome, '.claude'), CODEX_HOME: path.join(userHome, '.codex'),
    XDG_CONFIG_HOME: path.join(userHome, '.config'), TMPDIR: root,
    GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1',
    LANG: 'en_US.UTF-8', TERM: 'xterm-256color',
    PARLEY_CLAUDE_BIN: cli,
    PARLEY_CODEX_BIN: '', PARLEY_GLM_BIN: '', PARLEY_QWEN_BIN: '', PARLEY_OPENCODE_BIN: '', PARLEY_GROK_BIN: '', PARLEY_KIMI_BIN: '',
    PARLEY_LOGIN_SHELL: 'skip', PARLEY_UPDATE_CHECK: 'off', PARLEY_ISLAND: 'off', PARLEY_TERMINAL_RENDERER: 'dom',
    PARLEY_NOTIFICATIONS: 'log', PARLEY_SHELL: 'log', PARLEY_DROPS: 'fake', PARLEY_DOWNLOADS: 'log', PARLEY_DIALOGS: 'log',
    PARLEY_REMOTE_DEV_LOOPBACK: '1',
    // Замер потока кадров (G53a): Host, Bridge и Desktop пишут в `PARLEY_HOME/guest-perf.jsonl`.
    ...(process.env.PARLEY_GUEST_PERF === '1' ? { PARLEY_GUEST_PERF: '1' } : {}),
  };
  const child = spawn(process.execPath, ['--import', createRequire(import.meta.url).resolve('tsx'), fileURLToPath(new URL('./guest-stand-host.mjs', import.meta.url))], {
    cwd: root, env: { ...electronEnv, ...(manualDemo ? { PARLEY_GUEST_STAND_SCENARIO: 'manual-ru' } : {}), ...(options.hostedGuest ? { PARLEY_GUEST_STAND_HOSTED: JSON.stringify(options.hostedGuest) } : {}) }, stdio: ['ignore', 'pipe', 'pipe', 'ipc'],
  });
  let diagnostic = '';
  for (const stream of [child.stdout, child.stderr]) stream?.on('data', (bytes: Buffer) => { diagnostic = (diagnostic + bytes.toString()).slice(-16000); });
  const exited = once(child, 'exit');
  let owner: ReturnType<typeof createConnection> | undefined;
  let closing: Promise<void> | undefined;
  const close = (): Promise<void> => closing ??= (async () => {
    owner?.destroy();
    if (child.exitCode === null && child.signalCode === null) {
      child.kill('SIGTERM');
      const timer = setTimeout(() => child.kill('SIGKILL'), 30_000);
      try { await exited; } finally { clearTimeout(timer); }
    }
    await rm(root, { recursive: true, force: true });
  })();
  try {
    const ready = await new Promise<{ projectPath: string; workId: string; relay: string }>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error(`Guest stand startup timed out\n${diagnostic}`)), 90_000);
      child.once('error', reject);
      child.once('exit', code => { clearTimeout(timer); reject(new Error(`Guest stand exited (${code})\n${diagnostic}`)); });
      child.on('message', message => {
        const data = message as { type: string; port: number; projectPath: string; workId: string; relay: string };
        if (data.type === 'ready') { clearTimeout(timer); resolve(data); return; }
        if (data.type !== 'relay') return;
        void (async () => {
          const front = await options.frontRelay?.(data.port);
          if (front) {
            const url = new URL(front.relay.startsWith('wss://') ? front.relay : `wss://${front.relay}`);
            if (url.protocol !== 'wss:' || url.hostname !== '127.0.0.1' || !url.port || url.pathname !== '/' || url.search || url.hash || url.username || url.password) {
              throw new Error('Guest stand frontRelay must use wss://127.0.0.1:<port>');
            }
            const caFile = await realpath(front.caFile);
            const roots = ['/private/tmp', await realpath(tmpdir())];
            if (!roots.some(base => { const relative = path.relative(base, caFile); return relative !== '' && !relative.startsWith('..') && !path.isAbsolute(relative); })) {
              throw new Error('Guest stand frontRelay CA must be a temporary test file');
            }
            child.send({ relay: url.host, caFile });
            delete electronEnv.PARLEY_REMOTE_DEV_LOOPBACK;
          } else child.send({});
        })().catch(error => { clearTimeout(timer); reject(error); });
      });
    });
    owner = createConnection(path.join(home, 'host/host.sock'));
    const lines = createInterface({ input: owner });
    const pending = new Map<number, { resolve(value: unknown): void; reject(error: Error): void }>();
    let id = 0;
    lines.on('line', line => {
      const message = JSON.parse(line) as { id?: number; result?: unknown; error?: unknown };
      const waiter = message.id === undefined ? undefined : pending.get(message.id);
      if (!waiter) return;
      pending.delete(message.id!);
      if (message.error) waiter.reject(new Error(JSON.stringify(message.error))); else waiter.resolve(message.result);
    });
    owner.on('error', error => { for (const waiter of pending.values()) waiter.reject(error); pending.clear(); });
    owner.on('close', () => { lines.close(); for (const waiter of pending.values()) waiter.reject(new Error('Guest stand Host disconnected')); pending.clear(); });
    const rpc: GuestStand['rpc'] = (method, params) => new Promise((resolve, reject) => {
      const requestId = ++id;
      const timer = setTimeout(() => { pending.delete(requestId); reject(new Error(`Guest stand RPC timed out: ${method}`)); }, 45_000);
      pending.set(requestId, {
        resolve(value) { clearTimeout(timer); resolve(value as never); },
        reject(error) { clearTimeout(timer); reject(error); },
      });
      owner!.write(`${JSON.stringify({ id: requestId, method, params })}\n`);
    });
    await once(owner, 'connect');
    await rpc('hello', { token: await readFile(path.join(home, 'host/host.token'), 'utf8'), protocol: PROTOCOL_VERSION, client: 'desktop' });
    return { root, home, userHome, ...ready, electronEnv, rpc, close,
      async prepare(options = {}) {
        const choice = { projectPath: ready.projectPath, workId: ready.workId, provider: 'claude', role: { source: 'builtin' as const, name: options.role ?? 'debugger' }, model: 'sonnet', effort: 'medium' };
        const availability = await rpc('guest.sessions.availability', choice);
        if (!availability.available) throw new Error(`Guest stand unavailable: ${availability.reason}`);
        return (await rpc('guest.sessions.create', { ...choice, label: options.label ?? (manualDemo ? 'Учебная гостевая сессия' : 'Synthetic guest agent'), prompt: options.prompt ?? (manualDemo ? 'Приватная подготовка владельца. Подготовь локальную учебную пробу ошибки сохранения. Ответы формирует сценарный CLI, без анализа моделью. Дождись описания гостя; команду «исправь» проверим после его сообщения.' : 'SYNTHETIC_PRIVATE_OWNER_PROMPT: prepare for a guest conversation.') })).ref;
      },
    };
  } catch (error) { await close(); throw error; }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const stand = await startGuestStand();
  const ref = await stand.prepare();
  process.stdout.write(`${JSON.stringify({ root: stand.root, projectPath: stand.projectPath, workId: stand.workId, ref, electronEnv: stand.electronEnv }, null, 2)}\n`);
  process.stdout.write('Use electron.launch({ args: [mainEntry], env: electronEnv }). Ctrl+C closes the stand.\n');
  const stop = () => { void stand.close().then(() => process.exit(0)); };
  process.once('SIGINT', stop);
  process.once('SIGTERM', stop);
}
