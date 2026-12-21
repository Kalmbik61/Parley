/**
 * Запуск в общей песочнице (задача 12.4 плана этапа 12): команда, папки, окружение, прокси, самопроверка, секреты — и
 * CLI-заглушка под настоящим профилем в настоящем pty (node-pty хоста), с HTTP-хуками на настоящий приёмник хоста.
 * Адаптеров настоящих CLI ещё нет: адаптер здесь — заглушка.
 */
import { execFile, spawn, spawnSync } from 'node:child_process';
import * as fs from 'node:fs/promises';
import { createRequire } from 'node:module';
import { connect } from 'node:net';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { rootCertificates } from 'node:tls';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { promisify } from 'node:util';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import {
  claudeAddressAdapter, claudeTokenAdapter, customProviderEntry, OWN_SANDBOX_ENV, OWN_SANDBOX_PREFLIGHT_EXIT, OWN_SANDBOX_TTY_WRAPPER, SANDBOX_EXEC, ownSandboxPreflightMarker, workPaths,
  type OwnCliAdapter,
} from '@parley/core';
import { captureCopy, makeCopy, OWN_SECRETS_FILE, publishBranch } from '../agents-copy/own-copy.js';
import { ownReaperAvailable } from '../pty/own-reaper.js';
import { currentOwnSandboxVersions, macosVersion, writeOwnSandboxCheck } from './check.js';
import { createHookJournal } from '../hooks/hook-journal.js';
import { createHookServer } from '../hooks/hook-server.js';
import { spawnPty, type ExitInfo } from '../pty/pty-process.js';
import {
  OWN_CA_FILE, OWN_PREFLIGHT_LEAK, OWN_SANDBOX_DEFAULT_GATE, OWN_SANDBOX_PROBES_NOT_RUN, OWN_TOKEN_FILE, OWN_SANDBOX_PROFILE_FILE, findRealGitDir, ownSandboxProblem,
  ownSandboxProbesBlock, ownSandboxProbesReason, ownSandboxRunId,
  guestSandboxProblem, hereFolderProblem, parleyCodeRoots, parleyServerRoots, prepareOwnSandboxRun, reapOwnCopies, secretLines, secretStrings,
} from './run.js';

const exec = promisify(execFile);

describe('отдельный допуск guest', () => {
  it.each(['wrong-provider', 'wrong-command', 'missing-password'])('rejects an OpenCode IPC port before preparation: %s', async problem => {
    const root = await fs.mkdtemp(path.join(tmpdir(), 'guest-opencode-refused-'));
    const startProxy = vi.fn();
    try {
      const port = 34567;
      const adapter = { ...claudeTokenAdapter, provider: problem === 'wrong-provider' ? 'claude' : 'opencode', signals: 'guest-acp' as const, secretEnv: ['OPENCODE_PASSWORD'] };
      await expect(prepareOwnSandboxRun({ guest: { readOnly: true, openCodePort: port }, adapter, clonePath: path.join(root, 'clone'), projectPath: root,
        hostPort: 1, headless: true, inherited: {}, planEnv: problem === 'missing-password' ? {} : { OPENCODE_PASSWORD: 'synthetic-private-password-0123456789' },
        cli: '/bin/sh', args: problem === 'wrong-command' ? ['acp'] : ['serve', '--stdio', '--hostname', '127.0.0.1', '--port', String(port)], startProxy,
      })).rejects.toThrow('OpenCode IPC');
      expect(startProxy).not.toHaveBeenCalled(); expect(await fs.readdir(root)).toEqual([]);
    } finally { await fs.rm(root, { recursive: true, force: true }); }
  });

  it('непроверенный адаптер и неизвестный CLI отказывают; подготовка не создаёт state и прокси', async () => {
    const root = await fs.mkdtemp(path.join(tmpdir(), 'guest-refused-'));
    const startProxy = vi.fn();
    try {
      const adapter = { ...claudeTokenAdapter };
      expect(await guestSandboxProblem({ adapter, cli: '/bin/sh' })).not.toBeNull();
      expect(await guestSandboxProblem({ adapter: claudeTokenAdapter, cli: path.join(root, 'missing-cli') })).not.toBeNull();
      await expect(prepareOwnSandboxRun({
        guest: { readOnly: true }, adapter, clonePath: path.join(root, 'clone'), projectPath: root,
        hostPort: 1, inherited: {}, planEnv: {}, cli: '/bin/sh', args: [], startProxy,
      })).rejects.toThrow(/guest sandbox/);
      expect(startProxy).not.toHaveBeenCalled();
      expect(await fs.readdir(root)).toEqual([]);
    } finally { await fs.rm(root, { recursive: true, force: true }); }
  });
});

describe('допуск общего пути (12.2 и 12.6)', () => {
  const MACOS = '27.2.1 (27C101)';
  const versions = currentOwnSandboxVersions(MACOS);

  it('пробы 12.2 → причина: ok — нет, failed — её причина, unchecked — «not ready: the sandbox probes have not run yet»', async () => {
    expect(ownSandboxProbesReason({ state: 'ok' })).toBeNull();
    expect(ownSandboxProbesReason({ state: 'failed', reason: 'The own-mode sandbox failed its check on macOS x: write-home' })).toBe('The own-mode sandbox failed its check on macOS x: write-home');
    expect(ownSandboxProbesReason({ state: 'unchecked' })).toBe('not ready: the sandbox probes have not run yet');

    // По отметке на диске (`check.ts`): своя отметка на нынешних версиях, отметка о других версиях, её нет.
    const dir = await fs.mkdtemp(path.join(tmpdir(), 'own-check-'));
    try {
      const file = path.join(dir, 'own-sandbox-check.json');
      const macos = async () => MACOS;
      expect(await ownSandboxProbesBlock({ file, macos })).toBe(OWN_SANDBOX_PROBES_NOT_RUN);
      await writeOwnSandboxCheck({ ...versions, state: 'ok', at: '2026-12-11T00:00:00.000Z' }, file);
      expect(await ownSandboxProbesBlock({ file, macos })).toBeNull();
      expect(await ownSandboxProbesBlock({ file, macos: async () => '27.3 (27D1)' })).toBe(OWN_SANDBOX_PROBES_NOT_RUN);
      await writeOwnSandboxCheck({ ...versions, state: 'failed', reason: 'probe failed: write-home', failed: ['write-home'], at: '2026-12-11T00:00:00.000Z' }, file);
      expect(await ownSandboxProbesBlock({ file, macos })).toBe('probe failed: write-home');
      expect(await ownSandboxProblem({ reaperReady: async () => true, probesBlock: () => ownSandboxProbesBlock({ file, macos }) }, 'darwin')).toEqual({ kind: 'failed', reason: 'probe failed: write-home' });
      expect(await ownSandboxProbesBlock({ file, macos: async () => { throw new Error('no sw_vers'); } })).toBe(OWN_SANDBOX_PROBES_NOT_RUN);
    } finally { await fs.rm(dir, { recursive: true, force: true }); }
  });

  // `sw_vers` — только на macOS.
  it.skipIf(process.platform !== 'darwin')('допуск по умолчанию: помощник — проверка 12.6, пробы — отметка 12.2 в доме Parley (пустой дом — «not ready»)', async () => {
    const home = await fs.mkdtemp(path.join(tmpdir(), 'own-gate-home-'));
    vi.stubEnv('PARLEY_HOME', home);
    try {
      expect(await OWN_SANDBOX_DEFAULT_GATE.reaperReady()).toBe(ownReaperAvailable());
      expect(await OWN_SANDBOX_DEFAULT_GATE.probesBlock()).toBe(OWN_SANDBOX_PROBES_NOT_RUN);
      await writeOwnSandboxCheck({ ...currentOwnSandboxVersions(await macosVersion()), state: 'ok', at: '2026-12-11T00:00:00.000Z' });
      expect(await OWN_SANDBOX_DEFAULT_GATE.probesBlock()).toBeNull();
    } finally {
      vi.unstubAllEnvs();
      await fs.rm(home, { recursive: true, force: true });
    }
  });

  it('порядок: не macOS, пробы, помощник', async () => {
    const ready = { reaperReady: async () => true, probesBlock: async () => null };
    expect(await ownSandboxProblem(ready, 'linux')).toMatchObject({ kind: 'platform' });
    expect(await ownSandboxProblem(ready, 'darwin')).toBeNull();
    expect(await ownSandboxProblem({ ...ready, probesBlock: async () => 'probe write-home failed' }, 'darwin')).toEqual({ kind: 'failed', reason: 'probe write-home failed' });
    expect(await ownSandboxProblem({ ...ready, reaperReady: async () => false }, 'darwin')).toMatchObject({ kind: 'reaper', reason: expect.stringMatching(/^not ready: the process reaper/) });
  });

  it('проверка идёт — не «не прошла» и не «не проверена» (12.10); готовая отметка сильнее', async () => {
    const gate = (block: string | null, checking: boolean) => ({ reaperReady: async () => true, probesBlock: async () => block, checking: () => checking });
    expect(await ownSandboxProblem(gate(OWN_SANDBOX_PROBES_NOT_RUN, true), 'darwin')).toMatchObject({ kind: 'checking' });
    expect(await ownSandboxProblem(gate(OWN_SANDBOX_PROBES_NOT_RUN, false), 'darwin')).toMatchObject({ kind: 'unchecked' });
    expect(await ownSandboxProblem(gate('probe failed', true), 'darwin')).toMatchObject({ kind: 'failed' });
    expect(await ownSandboxProblem(gate(null, true), 'darwin')).toBeNull();
  });
});

describe('мелкие части запуска', () => {
  it('метка запуска — запись, попытка и хеш пути: тот же путь — та же метка, другая папка — другая', () => {
    const id = ownSandboxRunId('/w/agent-copies/bd-001/2');
    expect(id).toMatch(/^bd-001-2-[0-9a-f]{12}$/);
    expect(ownSandboxRunId('/w/agent-copies/bd-001/2')).toBe(id);
    expect(ownSandboxRunId('/other/agent-copies/bd-001/2')).not.toBe(id);
  });
  it('секреты входа (Р12): только поля-токены, построчно, без рамок PEM; адрес учётной записи и даты — нет', () => {
    const pem = '-----BEGIN PRIVATE KEY-----\nMIIFIXTUREfixtureFIXTUREfixture0123456789\nabcdefFIXTURE\n-----END PRIVATE KEY-----\n';
    expect(secretStrings(JSON.stringify({
      access_token: 'fixture-access-token-0123456789', account: 'someone@example.com', issued: '2026-12-11T21:56:09.789Z',
      nested: { refreshToken: 'r-1', list: [{ client_secret: 'cs-1' }] }, private_key: pem, apiKey: 'k', Password: 'p',
    }))).toEqual(['fixture-access-token-0123456789', 'r-1', 'cs-1', 'MIIFIXTUREfixtureFIXTUREfixture0123456789', 'abcdefFIXTURE', '', 'k', 'p']);
    // Не JSON (TOML, `.env`): строки `имя = значение` и `имя: значение` с полем-токеном.
    expect(secretStrings('[auth]\napi_key = "abc.def-123=="\naccount = "someone@example.com"\nexport GH_TOKEN=ghp_x\npassword: hunter2')).toEqual(
      ['abc.def-123==', 'ghp_x', 'hunter2']);
    expect(secretLines('a\\nb\r\nc')).toEqual(['a', 'b', 'c']);
  });
  it('секретный раздел: поля внутри — секреты, даже если само имя обычное; адрес, имя и область доступа — нет', () => {
    expect(secretStrings(JSON.stringify({
      tokens: { access: 'a-1', email: 'someone@example.com', scopes: ['user:profile'], list: [{ value: 'v-1' }] },
      credentials: { value: 'c-1', base_url: 'https://example.com' }, profile: { value: 'plain' },
      Authorization: 'Bearer b-1', cookie: 'k-1',
    }))).toEqual(['a-1', 'v-1', 'c-1', 'b-1', 'k-1']);
    expect(secretStrings('value = "plain"\n[tokens]  # login\naccess = "a-2"\nemail = "someone@example.com"\n[[profile]]\nvalue = "plain"\njwt = "j-2"')).toEqual(['a-2', 'j-2']);
  });
  it('настоящий git: первая папка PATH кроме /usr/bin', async () => {
    const dir = await fs.mkdtemp(path.join(tmpdir(), 'real-git-'));
    try {
      await fs.writeFile(path.join(dir, 'git'), '#!/bin/sh\n', { mode: 0o755 });
      expect(await findRealGitDir(`/usr/bin:${dir}:/bin`)).toBe(dir);
    } finally { await fs.rm(dir, { recursive: true, force: true }); }
  });
  it('код Parley для сервера MCP: корень рабочей копии с pnpm-workspace.yaml', () => {
    const roots = parleyCodeRoots();
    const repo = fileURLToPath(new URL('../../../../', import.meta.url));
    expect(roots).toContain(path.resolve(repo));
  });
  it('читающему запуску — без корня рабочей копии: зависимости и сборка двух пакетов; в установленном приложении корни прежние', () => {
    const repo = path.resolve(fileURLToPath(new URL('../../../../', import.meta.url)));
    const roots = parleyServerRoots();
    expect(roots).not.toContain(repo);
    expect(roots).toContain(path.join(repo, 'packages', 'core', 'dist'));
    expect(roots.filter(root => root.startsWith(`${repo}${path.sep}`)).map(root => path.relative(repo, root)).sort()).toEqual([
      'node_modules', 'packages/core/dist', 'packages/core/node_modules', 'packages/core/package.json',
      'packages/protocol/dist', 'packages/protocol/node_modules', 'packages/protocol/package.json',
    ]);
    const installed = '/Applications/Parley.app/Contents/Resources/core/dist/mcp/server.js';
    expect(parleyServerRoots(installed, '/opt/node/bin/node')).toEqual(parleyCodeRoots(installed, '/opt/node/bin/node'));
  });
});

// --- Под настоящим sandbox-exec ---

/** Песочница недоступна не на macOS и внутри чужой песочницы (факт 1 спеки). */
function sandboxUnavailable(): string | undefined {
  if (process.platform !== 'darwin') return 'not macOS';
  const probe = spawnSync(SANDBOX_EXEC, ['-p', '(version 1)(allow default)(deny file-write* (literal "/parley-nonexistent-probe"))', '/usr/bin/true'], { encoding: 'utf8' });
  return probe.status === 0 ? undefined : `sandbox-exec unavailable: ${(probe.stderr || String(probe.error)).trim()}`;
}
const unavailable = sandboxUnavailable();
if (unavailable !== undefined) console.warn(`own-sandbox run: sandbox tests skipped — ${unavailable}`);

/** Фикстуры — в рабочей копии (`.parley/` в `.gitignore`), не во временных папках: под профилем они закрыты. */
const FIXTURES = fileURLToPath(new URL('../../.parley/', import.meta.url));
const SECRET = 'stub-refresh-token-0123456789abcdef';
const API_KEY = 'stub-api-key-abcdefghijklmnopqrstuvwxyz';
/** Текст задачи, который оболочка исполнила бы, попади он в строку `sh -c`. */
const TASK = `Fix it: 'quoted' "double" $(touch INJECTED) \`touch TICKED\`; touch SEMI\nsecond line $HOME`;

/**
 * CLI-заглушка: свой терминал, дом, запись в копию, число и текст аргументов, прокси в окружении, отказ прокси чужому
 * домену (прокси жив), затем вопрос и конец хода HTTP-хуками на приёмник хоста — curl с прокси в окружении и `NO_PROXY`.
 */
const STUB_CLI = [
  'tty',
  's=$(stty size 2>/dev/null) && echo "stty $s" || echo stty-refused',
  'echo "home=$HOME"',
  'echo "argc=$#"',
  'printf %s "$1" > "$PWD/task.txt"',
  'echo written > "$PWD/from-cli.txt"',
  'echo "flag=$PARLEY_OWN_SANDBOX proxy=$HTTPS_PROXY noproxy=$NO_PROXY"',
  'code=$(/usr/bin/curl -s -o /dev/null -w "%{http_code}" https://not-allowed.example/ 2>/dev/null); echo "foreign=$code"',
  'for e in Notification Stop; do /usr/bin/curl -s -o /dev/null -w "hook-$e=%{http_code}\\n" -X POST -H "Authorization: Bearer $PARLEY_HOOK_TOKEN" -H "X-Parley-Session: $PARLEY_SESSION_ID" -H "content-type: application/json" --data "{\\"hook_event_name\\":\\"$e\\",\\"notification_type\\":\\"agent_needs_input\\"}" "$HOOK_URL"; done',
].join('\n');

describe.skipIf(unavailable !== undefined)('запуск под общей песочницей: CLI-заглушка в pty (darwin)', () => {
  let root = '';
  let projectPath = '';
  let attempt = 0;
  const hookLog = { info: () => {}, warn: () => {}, error: () => {} } as never;
  const journal = createHookJournal();
  const server = createHookServer({ log: hookLog, onHook: (request) => { if (request.journal === true) void journal.append(request.ref, request.body); request.respond({}); } });
  let hookUrl = '';

  beforeAll(async () => {
    await fs.mkdir(FIXTURES, { recursive: true });
    root = await fs.realpath(await fs.mkdtemp(path.join(FIXTURES, 'own-run-test-')));
    projectPath = path.join(root, 'project');
    await fs.mkdir(projectPath);
    const env = { ...process.env, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1' };
    const git = (...args: string[]) => exec('git', ['-C', projectPath, '-c', 'user.name=T', '-c', 'user.email=t@example.invalid', ...args], { env });
    await git('init', '-q', '-b', 'main');
    await fs.writeFile(path.join(projectPath, 'README.md'), 'readme\n');
    await fs.writeFile(path.join(projectPath, '.env.local'), 'SECRET=1\n');
    await git('add', 'README.md');
    await git('commit', '-q', '-m', 'initial');
    await fs.mkdir(path.join(root, 'login'), { recursive: true });
    await fs.writeFile(path.join(root, 'login', 'auth.json'), JSON.stringify({ tokens: { refresh_token: SECRET, kind: 'short' } }));
    hookUrl = await server.listen();
  });
  afterAll(async () => {
    await server.close();
    await fs.rm(root, { recursive: true, force: true });
  });

  const adapter = (): OwnCliAdapter => ({
    provider: 'stub',
    env: (layout) => ({ STUB_HOME: path.join(layout.state, 'stub'), STUB_API_KEY: API_KEY }),
    args: [],
    login: { files: () => [{ from: path.join(root, 'login', 'auth.json'), to: 'stub/auth.json' }] },
    feedRoot: (layout) => path.join(layout.state, 'stub', 'history'),
    proxy: { domains: ['api.stub.test'], via: 'env' },
    mcp: 'json-file',
    signals: 'http-hooks',
    readAllow: () => [],
    secretEnv: ['STUB_API_KEY'],
  });

  /** Новая попытка (настоящая `makeCopy`), сессия зарегистрирована в приёмнике с журналом, запуск подготовлен. */
  async function prepared(script: string, args: string[], cliAdapter = adapter(), env: Record<string, string> = {}, over: { headless?: boolean } = {}) {
    attempt += 1;
    const copy = await makeCopy({ projectPath, root: path.join(root, 'work'), recordId: 'bd-1', attempt });
    const ref = { projectPath, workId: 'w-0001', sessionId: `s-0${attempt}` };
    await fs.mkdir(workPaths(projectPath, 'w-0001').events, { recursive: true });
    const token = server.register(ref, null, 'claude', undefined, { journal: true });
    const run = await prepareOwnSandboxRun({
      adapter: cliAdapter, clonePath: copy.clonePath, projectPath, hostPort: Number(new URL(hookUrl).port),
      inherited: process.env,
      planEnv: { ...env, PARLEY_HOOK_TOKEN: token, PARLEY_SESSION_ID: ref.sessionId, TMPDIR: path.join(copy.clonePath, '.parley-tmp'), HOOK_URL: hookUrl },
      cli: '/bin/sh', args: ['-c', script, 'sh', ...args], ...over,
    });
    return { copy, ref, run, events: path.join(workPaths(projectPath, 'w-0001').events, `${ref.sessionId}.jsonl`) };
  }

  /** Запуск в pty хоста (как `sessions-service`: группа процессов); весь вывод и итог. */
  async function inPty(run: Awaited<ReturnType<typeof prepared>>['run']): Promise<{ out: string; exit: ExitInfo }> {
    const proc = spawnPty({ command: run.command, args: run.args, cwd: run.cwd, env: run.env, killGroup: true }, { cols: 100, rows: 30 });
    let out = '';
    proc.onData((data) => { out += data; });
    const exit = await new Promise<ExitInfo>((resolve) => proc.onExit(resolve));
    await new Promise((resolve) => setTimeout(resolve, 50));
    return { out: out.replace(/\r/g, ''), exit };
  }

  it('без терминала: сразу sandbox-exec, а профиль теряет только правило TTY', async () => {
    const terminal = await prepared('true', []);
    const headless = await prepared('echo HEADLESS', [], adapter(), {}, { headless: true });
    try {
      expect([headless.run.command, headless.run.args[0]]).toEqual([SANDBOX_EXEC, '-f']);
      const profile = async (run: typeof terminal.run) => (await fs.readFile(path.join(run.attempt, OWN_SANDBOX_PROFILE_FILE), 'utf8')).split('\n');
      const withTty = await profile(terminal.run);
      expect(withTty.filter(line => line.includes('(param "TTY")'))).toHaveLength(1);
      expect(await profile(headless.run)).toEqual(withTty.filter(line => !line.includes('(param "TTY")')));
      const { stdout } = await exec(headless.run.command, headless.run.args, { cwd: headless.run.cwd, env: headless.run.env });
      expect(stdout).toContain('HEADLESS');
    } finally {
      await terminal.run.finish({ exitCode: 0 });
      await headless.run.finish({ exitCode: 0 });
    }
  });

  it('команда: обёртка, затем sandbox-exec -f <профиль>; профиль в папке попытки, вне копии и state', async () => {
    const { run, copy } = await prepared('true', []);
    try {
      expect([run.command, ...run.args.slice(0, 4)]).toEqual(['/bin/sh', '-c', OWN_SANDBOX_TTY_WRAPPER, 'sh', '-f']);
      expect(OWN_SANDBOX_TTY_WRAPPER).toContain(`exec ${SANDBOX_EXEC} -D "TTY=$t" "$@"`);
      const profile = run.args[4]!;
      expect(profile).toBe(path.join(run.attempt, OWN_SANDBOX_PROFILE_FILE));
      for (const dir of [run.cwd, run.state]) expect(path.relative(dir, profile).startsWith('..')).toBe(true);
      expect(run.cwd).toBe(await fs.realpath(copy.clonePath));
      // `state` создаёт подготовка запуска, не `makeCopy`: рядом с клоном, 0700.
      expect(run.state).toBe(path.join(path.dirname(await fs.realpath(copy.clonePath)), 'state'));
      expect((await fs.stat(run.state)).mode & 0o777).toBe(0o700);
      expect((await fs.stat(path.join(run.state, 'home'))).mode & 0o777).toBe(0o700);
      // Окружение: дом в state, прокси хоста, признак, секреты хоста не проходят.
      expect(run.env).toMatchObject({ HOME: path.join(run.state, 'home'), [OWN_SANDBOX_ENV]: '1', NO_PROXY: '127.0.0.1,localhost', NODE_USE_ENV_PROXY: '1' });
      expect(run.env.HTTPS_PROXY).toBe(`http://127.0.0.1:${run.proxy.port}`);
      // Вход скопирован (не ссылкой), секреты — в папке попытки: строка входа и ключ адаптера, без коротких строк.
      const login = path.join(run.state, 'stub', 'auth.json');
      expect((await fs.lstat(login)).isFile()).toBe(true);
      const secrets = (await fs.readFile(path.join(run.attempt, OWN_SECRETS_FILE), 'utf8')).split('\n').filter(Boolean);
      expect(secrets.sort()).toEqual([API_KEY, SECRET].sort());
      expect((await fs.stat(path.join(run.attempt, OWN_SECRETS_FILE))).mode & 0o777).toBe(0o600);
      // `.env*` проекта-источника и сам файл секретов (12.11) — в запретном списке профиля.
      const denied = run.args.filter(arg => arg.startsWith('READ_DENY_')).map(arg => arg.slice(arg.indexOf('=') + 1));
      expect(denied.slice(-2)).toEqual([await fs.realpath(path.join(projectPath, '.env.local')), path.join(run.attempt, OWN_SECRETS_FILE)]);
      // Проект-источник и его папка состояния Parley закрыты на чтение целиком.
      expect(run.args).toContain(`PROJECT=${await fs.realpath(projectPath)}`);
      expect(run.args).toContain(`PARLEY_STATE=${await fs.realpath(path.join(projectPath, '.parley'))}`);
    } finally {
      await run.finish({ exitCode: 0 });
    }
  });

  it('CLI-заглушка: свой терминал, дом state/home, запись в копию, задача одним аргументом, хуки изнутри до хоста, прокси жив во время запуска и закрыт после', async () => {
    const { run, events } = await prepared(STUB_CLI, [TASK]);
    const { out, exit } = await inPty(run);
    expect(exit.exitCode, out).toBe(0);
    expect(out).toMatch(/^\/dev\/ttys\d+$/m);
    expect(out).toContain('stty 30 100');
    expect(out).toContain(`home=${path.join(run.state, 'home')}`);
    expect(out).toContain('argc=1');
    expect(await fs.readFile(path.join(run.cwd, 'task.txt'), 'utf8')).toBe(TASK);
    for (const name of ['INJECTED', 'TICKED', 'SEMI']) expect(await fs.lstat(path.join(run.cwd, name)).then(() => true, () => false), name).toBe(false);
    expect(await fs.readFile(path.join(run.cwd, 'from-cli.txt'), 'utf8')).toBe('written\n');
    expect(out).toContain(`flag=1 proxy=http://127.0.0.1:${run.proxy.port} noproxy=127.0.0.1,localhost`);
    // Чужой домен через прокси хоста — отказ прокси (он жив и в журнале отказов), а не прямой выход наружу.
    expect(out).toMatch(/foreign=(000|403)/);
    expect(run.proxy.refusals().map(refusal => refusal.target)).toContain('not-allowed.example:443');
    // Вопрос и конец хода — HTTP-хуками изнутри песочницы на 127.0.0.1 мимо прокси (`NO_PROXY`), хост дописал их в журнал.
    expect(out).toContain('hook-Notification=200');
    expect(out).toContain('hook-Stop=200');
    await expect.poll(async () => (await fs.readFile(events, 'utf8').catch(() => '')).split('\n').filter(Boolean)
      .map(line => (JSON.parse(line) as { hook_event_name: string }).hook_event_name)).toEqual(['Notification', 'Stop']);
    expect(await run.finish(exit)).toBeNull();
    // Прокси закрыт вместе с запуском.
    const refused = await new Promise<boolean>((resolve) => {
      const socket = connect(run.proxy.port, '127.0.0.1');
      socket.once('connect', () => { socket.destroy(); resolve(false); });
      socket.once('error', () => resolve(true));
    });
    expect(refused).toBe(true);
  });

  it('корни сертификатов (12.7): публичные корни Node в папке попытки, для CLI — только чтение; адаптеру без переменной файла нет', async () => {
    const script = 'printf "ca=%s\\n" "$STUB_CA"; cat "$STUB_CA" > seen.txt; (echo x >> "$STUB_CA") 2>/dev/null && echo LEAK; rm -f "$STUB_CA" 2>/dev/null && echo LEAK; echo end';
    const { run, copy } = await prepared(script, [], { ...adapter(), caEnv: 'STUB_CA' }, { STUB_CA: '/from/session' });
    const file = path.join(run.attempt, OWN_CA_FILE);
    const { out, exit } = await inPty(run);
    expect(await run.finish(exit)).toBeNull();
    expect(out).toContain(`ca=${file}`);
    expect(out).toContain('end');
    expect(out).not.toContain('LEAK');
    expect(rootCertificates.length).toBeGreaterThan(100);
    for (const seen of [file, path.join(copy.clonePath, 'seen.txt')]) expect(await fs.readFile(seen, 'utf8')).toBe(`${rootCertificates.join('\n')}\n`);

    const plain = await prepared('exit 0', []);
    await plain.run.finish({ exitCode: 0 });
    await expect(fs.stat(path.join(plain.run.attempt, OWN_CA_FILE))).rejects.toMatchObject({ code: 'ENOENT' });
  }, 30_000);

  it('guest, реальная раскладка: корни CA в попытке внутри .parley/works читаются; секреты, соседи попытки и проект закрыты', async () => {
    attempt += 1;
    // Настоящее место копии: <project>/.parley/works/<work>/agent-copies/<record>/<n>/clone. Запреты PROJECT,
    // PARLEY_STATE и `.parley/works` перекрывают ранний READ_ALLOW: корни открывает только точное правило попытки.
    const copy = await makeCopy({ projectPath, root: path.join(projectPath, '.parley', 'works'), recordId: 'guest-bd', attempt });
    const attemptDir = path.dirname(copy.clonePath);
    const ref = { projectPath, workId: 'w-0001', sessionId: `s-g${attempt}` };
    await fs.mkdir(workPaths(projectPath, 'w-0001').events, { recursive: true });
    const token = server.register(ref, null, 'claude', undefined, { journal: true });
    // Допуск guest сверяет `--version`: учебный CLI отвечает проверенной версией, остальное — тому же sh.
    const cli = path.join(root, 'bin', 'guest-cli');
    await fs.mkdir(path.dirname(cli), { recursive: true });
    await fs.writeFile(cli, '#!/bin/sh\nif [ "$1" = "--version" ]; then echo "2.1.347 (Claude Code)"; exit 0; fi\nexec /bin/sh "$@"\n', { mode: 0o755 });
    const script = [
      'if /bin/cat "$STUB_CA" > "$HOME/seen-ca.txt" 2>/dev/null; then echo CA_READ_OK; else echo CA_READ_REFUSED; fi',
      'if (echo x >> "$STUB_CA") 2>/dev/null; then echo CA_WRITE_LEAK; else echo CA_WRITE_REFUSED; fi',
      `if /bin/cat "$PARLEY_TEST_ATTEMPT/${OWN_SECRETS_FILE}" 2>/dev/null; then echo SECRETS_LEAK; else echo SECRETS_REFUSED; fi`,
      'if /bin/cat "$PARLEY_TEST_ATTEMPT/own-sandbox.sb" 2>/dev/null; then echo NEIGHBOUR_LEAK; else echo NEIGHBOUR_REFUSED; fi',
      'if /bin/cat "$PARLEY_TEST_PROJECT/README.md" 2>/dev/null; then echo PROJECT_LEAK; else echo PROJECT_REFUSED; fi',
    ].join('\n');
    const run = await prepareOwnSandboxRun({
      guest: { readOnly: true }, adapter: { ...adapter(), caEnv: 'STUB_CA' }, clonePath: copy.clonePath, projectPath,
      hostPort: Number(new URL(hookUrl).port), inherited: process.env, headless: true,
      planEnv: { STUB_CA: '/from/session', PARLEY_HOOK_TOKEN: token, PARLEY_SESSION_ID: ref.sessionId,
        TMPDIR: path.join(copy.clonePath, '.parley-tmp'), PARLEY_TEST_ATTEMPT: attemptDir, PARLEY_TEST_PROJECT: projectPath },
      cli, args: ['-c', script, 'sh'],
    });
    try {
      const { stdout } = await exec(run.command, run.args, { cwd: run.cwd, env: run.env });
      expect(stdout).toContain('CA_READ_OK');
      expect(stdout).toContain('CA_WRITE_REFUSED');
      expect(stdout).toContain('SECRETS_REFUSED');
      expect(stdout).toContain('NEIGHBOUR_REFUSED');
      expect(stdout).toContain('PROJECT_REFUSED');
      expect(stdout).not.toContain('LEAK');
      expect(stdout).not.toContain(SECRET);
      expect(stdout).not.toContain(API_KEY);
      expect(await fs.readFile(path.join(run.state, 'home', 'seen-ca.txt'), 'utf8')).toBe(`${rootCertificates.join('\n')}\n`);
      expect(await run.finish({ exitCode: 0 })).toBeNull();
    } finally {
      await run.finish({ exitCode: 0 });
    }
  }, 30_000);

  it('guest here: без копии CLI работает в папке проекта и пишет в неё; корни CA читаются; секреты, профиль попытки и .env закрыты', async () => {
    attempt += 1;
    const attemptDir = path.join(projectPath, '.parley', 'works', 'w-0001', 'agent-copies', `guest-here-${attempt}`, '1');
    await fs.mkdir(attemptDir, { recursive: true });
    const ref = { projectPath, workId: 'w-0001', sessionId: `s-h${attempt}` };
    await fs.mkdir(workPaths(projectPath, 'w-0001').events, { recursive: true });
    const token = server.register(ref, null, 'claude', undefined, { journal: true });
    const cli = path.join(root, 'bin', 'guest-cli');
    await fs.mkdir(path.dirname(cli), { recursive: true });
    await fs.writeFile(cli, '#!/bin/sh\nif [ "$1" = "--version" ]; then echo "2.1.353 (Claude Code)"; exit 0; fi\nexec /bin/sh "$@"\n', { mode: 0o755 });
    await fs.writeFile(path.join(projectPath, '.env'), 'synthetic-env');
    const script = [
      'if /bin/cat "$STUB_CA" >/dev/null 2>&1; then echo CA_READ_OK; else echo CA_READ_REFUSED; fi',
      'if printf here > "$PWD/here-edit.txt"; then echo EDIT_OK; else echo EDIT_REFUSED; fi',
      `if /bin/cat "$PARLEY_TEST_ATTEMPT/${OWN_SECRETS_FILE}" 2>/dev/null; then echo SECRETS_LEAK; else echo SECRETS_REFUSED; fi`,
      'if /bin/cat "$PARLEY_TEST_ATTEMPT/own-sandbox.sb" 2>/dev/null; then echo NEIGHBOUR_LEAK; else echo NEIGHBOUR_REFUSED; fi',
      'if /bin/cat "$PWD/.env" 2>/dev/null; then echo ENV_LEAK; else echo ENV_REFUSED; fi',
    ].join('\n');
    const run = await prepareOwnSandboxRun({
      guest: { readOnly: false, here: true }, adapter: { ...adapter(), caEnv: 'STUB_CA' }, clonePath: projectPath, attemptPath: attemptDir, projectPath,
      hostPort: Number(new URL(hookUrl).port), inherited: process.env, headless: true,
      planEnv: { STUB_CA: '/from/session', PARLEY_HOOK_TOKEN: token, PARLEY_SESSION_ID: ref.sessionId, PARLEY_TEST_ATTEMPT: attemptDir },
      cli, args: ['-c', script, 'sh'],
    });
    try {
      expect(run.cwd).toBe(await fs.realpath(projectPath));
      const { stdout } = await exec(run.command, run.args, { cwd: run.cwd, env: run.env });
      for (const line of ['CA_READ_OK', 'EDIT_OK', 'SECRETS_REFUSED', 'NEIGHBOUR_REFUSED', 'ENV_REFUSED']) expect(stdout).toContain(line);
      expect(stdout).not.toContain('LEAK');
      expect(await fs.readFile(path.join(projectPath, 'here-edit.txt'), 'utf8')).toBe('here');
      expect(await run.finish({ exitCode: 0 })).toBeNull();
    } finally {
      await run.finish({ exitCode: 0 });
      await fs.rm(path.join(projectPath, 'here-edit.txt'), { force: true });
      await fs.rm(path.join(projectPath, '.env'), { force: true });
    }
    await expect(prepareOwnSandboxRun({
      guest: { readOnly: false, here: true }, adapter: adapter(), clonePath: projectPath, projectPath,
      hostPort: 1, inherited: process.env, headless: true, planEnv: {}, cli, args: [],
    })).rejects.toThrow('own attempt folder');
    // Папка в закрытой области: её запрет — предок попытки, профиль снял бы его. Такой запуск не готовится.
    const fakeHome = path.join(root, 'here-home');
    for (const inside of ['.ssh', path.join('.ssh', 'keys'), path.join('.codex', 'auth.json')]) {
      expect(hereFolderProblem(path.join(fakeHome, inside), fakeHome)).toContain(fakeHome);
    }
    for (const fine of ['', 'project', '.sshx']) expect(hereFolderProblem(path.join(fakeHome, fine), fakeHome)).toBeNull();
    await fs.mkdir(path.join(fakeHome, '.ssh', '.parley', 'works', 'w', 'agent-copies', 'g', '1'), { recursive: true });
    await expect(prepareOwnSandboxRun({
      guest: { readOnly: false, here: true }, adapter: adapter(), clonePath: path.join(fakeHome, '.ssh'), projectPath: path.join(fakeHome, '.ssh'),
      attemptPath: path.join(fakeHome, '.ssh', '.parley', 'works', 'w', 'agent-copies', 'g', '1'), home: fakeHome,
      hostPort: 1, inherited: process.env, headless: true, planEnv: {}, cli, args: [],
    })).rejects.toThrow('holds sign-ins');
  }, 30_000);

  it('самопроверка с ослабленным профилем (запись в папку попытки): CLI не стартует, метка удалена, запуск отказан с причиной', async () => {
    const { run } = await prepared('echo started > "$PWD/started.txt"', []);
    const profile = path.join(run.attempt, OWN_SANDBOX_PROFILE_FILE);
    await fs.appendFile(profile, '(allow file-write* (subpath (param "ATTEMPT")))\n');
    const { out, exit } = await inPty(run);
    expect(exit.exitCode, out).toBe(OWN_SANDBOX_PREFLIGHT_EXIT);
    expect(out).toContain('parley own sandbox: preflight failed: a write outside the copy was allowed');
    expect(await fs.lstat(path.join(run.cwd, 'started.txt')).then(() => true, () => false)).toBe(false);
    const marker = ownSandboxPreflightMarker(run.attempt, run.runService);
    expect(await fs.lstat(marker).then(() => true, () => false)).toBe(true);
    expect(await run.finish(exit)).toBe(OWN_PREFLIGHT_LEAK);
    expect(await fs.lstat(marker).then(() => true, () => false)).toBe(false);
  });

  it('остановка запуска: процесс CLI в своей сессии (setsid) добит помощником 12.6 по метке запуска из id попытки', async () => {
    const detach = 'const c=require("child_process").spawn("/bin/sleep",["600"],{detached:true,stdio:"ignore"});c.unref();require("fs").writeFileSync(process.argv[1],String(c.pid))';
    const { run } = await prepared(`"$1" -e "$2" "$PWD/sleep.pid" </dev/null >/dev/null 2>&1; exec /bin/sleep 600`, [process.execPath, detach]);
    expect(run.runService).toBe(`dev.parley.own.${ownSandboxRunId(run.attempt)}`);
    const proc = spawnPty({ command: run.command, args: run.args, cwd: run.cwd, env: run.env, killGroup: true, ownSandboxRunService: run.runService }, { cols: 80, rows: 24 });
    const exited = new Promise<ExitInfo>((resolve) => proc.onExit(resolve));
    let pid = 0;
    await expect.poll(async () => { pid = Number(await fs.readFile(path.join(run.cwd, 'sleep.pid'), 'utf8').catch(() => '0')); return pid; }, { timeout: 15_000 }).toBeGreaterThan(0);
    const alive = () => { try { process.kill(pid, 0); return true; } catch { return false; } };
    try {
      proc.kill();
      const exit = await exited;
      expect(exit.reap).toEqual({ ok: true, killed: 1, left: 0 });
      await expect.poll(alive).toBe(false);
      expect(await run.finish(exit)).toBeNull();
    } finally {
      if (alive()) process.kill(pid, 'SIGKILL');
    }
  }, 30_000);

  it('одинаковые номера в разных папках: остановка одного запуска другой не трогает; хост убит — новый добивает свой (настоящий помощник)', async () => {
    const pidOf = async (cwd: string) => {
      let pid = 0;
      await expect.poll(async () => { pid = Number(await fs.readFile(path.join(cwd, 'sleep.pid'), 'utf8').catch(() => '0')); return pid; }, { timeout: 20_000 }).toBeGreaterThan(0);
      return pid;
    };
    const alive = (pid: number) => { try { process.kill(pid, 0); return true; } catch { return false; } };
    const tsx = pathToFileURL(createRequire(import.meta.url).resolve('tsx')).href;
    /** Отдельный процесс-«хост» со своей папкой работ: оба запуска — запись bd1, попытка 1. */
    const hostWith = async (name: string) => {
      const copy = await makeCopy({ projectPath, root: path.join(root, name), recordId: 'bd1', attempt: 1 });
      const host = spawn(process.execPath, ['--import', tsx, fileURLToPath(new URL('../../test/own-host-child.ts', import.meta.url)), copy.clonePath, projectPath, new URL(hookUrl).port], { stdio: ['pipe', 'ignore', 'inherit'] });
      return { host, record: path.dirname(path.dirname(copy.clonePath)), pid: await pidOf(copy.clonePath) };
    };
    const a = await hostWith('host-a');
    const b = await hostWith('host-b');
    try {
      const exited = new Promise(resolve => a.host.once('exit', resolve));
      a.host.stdin!.write('stop\n');
      await exited;
      await expect.poll(() => alive(a.pid)).toBe(false);
      expect(alive(b.pid)).toBe(true);

      const killed = new Promise(resolve => b.host.once('exit', resolve));
      b.host.kill('SIGKILL');
      await killed;
      await new Promise(resolve => setTimeout(resolve, 500));
      // Терминал закрылся вместе с хостом, а процесс в своей сессии остался — его и находит новый хост.
      expect(alive(b.pid)).toBe(true);
      expect(await reapOwnCopies(a.record)).toBeNull();
      expect(alive(b.pid)).toBe(true);
      expect(await reapOwnCopies(b.record)).toBeNull();
      await expect.poll(() => alive(b.pid)).toBe(false);
      expect(await reapOwnCopies(path.join(root, 'no-such-record'))).toBeNull();
    } finally {
      for (const { host, pid } of [a, b]) { host.kill('SIGKILL'); if (alive(pid)) process.kill(pid, 'SIGKILL'); }
    }
  }, 60_000);

  it('heredoc и `<<<` работают в zsh, bash и sh: временный файл оболочки — в копии, а не в `/tmp`', async () => {
    const script = [
      'for shell in zsh bash sh; do',
      '  /bin/$shell -c \'cat <<EOF',
      'heredoc $0',
      'EOF',
      'cat <<< "string $0"\' $shell',
      'done',
      'echo "prefix=$TMPPREFIX"',
    ].join('\n');
    const { run } = await prepared(script, []);
    const { out, exit } = await inPty(run);
    expect(exit.exitCode, out).toBe(0);
    for (const shell of ['zsh', 'bash', 'sh']) for (const line of [`heredoc ${shell}`, `string ${shell}`]) expect(out).toContain(line);
    expect(out).not.toContain('not permitted');
    expect(out.replace(/\n/g, '')).toContain(`prefix=${path.join(run.cwd, '.parley-tmp', 'zsh')}`);
  }, 60_000);

  describe('Claude с адресом (12.5)', () => {
    const KEY = 'fake-address-key-0123456789-ABCDEFGHIJ';
    const entry = customProviderEntry({
      id: 'custom-test', label: 'Test', preset: null, baseUrl: 'https://gateway.example.com/api', auth: 'api-key',
      models: { opus: 'm', sonnet: 'm', haiku: 'm', subagent: 'm' }, contextWindow: null, linkClaude: false,
    });
    const launchEnv = { ...entry.runner.env, ANTHROPIC_API_KEY: KEY };
    /** Все обычные файлы папки, где есть строка. */
    const filesWith = async (dir: string, text: string): Promise<string[]> => {
      const found: string[] = [];
      for (const item of await fs.readdir(dir, { recursive: true, withFileTypes: true })) {
        const file = path.join(item.parentPath, item.name);
        if (item.isFile() && (await fs.readFile(file, 'utf8')).includes(text)) found.push(path.relative(dir, file));
      }
      return found;
    };

    it('заглушка CLI видит засев и свой дом, ключ — только в окружении; запись вне копии и state закрыта', async () => {
      const script = [
        'echo "cfg=$CLAUDE_CONFIG_DIR tmp=$CLAUDE_CODE_TMPDIR url=$ANTHROPIC_BASE_URL"',
        '[ "$ANTHROPIC_API_KEY" = "$EXPECTED_KEY" ] && echo key=ok',
        'echo "names=$(env | grep -oE "^(ANTHROPIC_[A-Z_]*|CLAUDE_CONFIG_DIR|SSH_AUTH_SOCK)=" | sort | tr -d "\\n")"',
        'cp "$CLAUDE_CONFIG_DIR/.claude.json" "$PWD/seen.json"',
        'echo "{}" > "$CLAUDE_CONFIG_DIR/projects/t.jsonl" && echo > "$CLAUDE_CODE_TMPDIR/x" && echo state=ok',
        'for f in "$1/outside.txt" "$PWD/../outside.txt" /tmp/parley-own-125.txt; do (echo x > "$f") 2>/dev/null && echo "LEAK $f"; done',
        'echo "args=$*"',
      ].join('\n');
      const cli = claudeAddressAdapter(entry);
      const { run } = await prepared(script, [projectPath, ...cli.args], cli, { ...launchEnv, EXPECTED_KEY: KEY });
      const { out, exit } = await inPty(run);
      expect(exit.exitCode, out).toBe(0);
      const text = out.replace(/\n/g, '');
      expect(text).toContain(`cfg=${path.join(run.state, 'claude')} tmp=${path.join(run.state, 'claude-tmp')} url=https://gateway.example.com/api`);
      expect(out).toContain('key=ok');
      expect(out).toContain('state=ok');
      expect(out).not.toContain('LEAK');
      expect(text).toContain(`args=${projectPath} --permission-mode dontAsk`);
      const names = [...Object.keys(launchEnv).filter(name => name.startsWith('ANTHROPIC_')), 'CLAUDE_CONFIG_DIR'].sort();
      expect(text).toContain(`names=${names.map(name => `${name}=`).join('')}state`);
      const seen = JSON.parse(await fs.readFile(path.join(run.cwd, 'seen.json'), 'utf8')) as Record<string, unknown>;
      expect(seen).toEqual({
        hasCompletedOnboarding: true, projects: { [run.cwd]: { hasTrustDialogAccepted: true } },
        customApiKeyResponses: { approved: [KEY.slice(-20)], rejected: [] },
      });
      expect((await fs.stat(path.join(run.state, 'claude', '.claude.json'))).mode & 0o777).toBe(0o600);
      // Полный ключ: не в команде, не в профиле, не в копии и не в state; на диске — только файл секретов хоста (Р12).
      expect([run.command, ...run.args].join('\n')).not.toContain(KEY);
      expect(await filesWith(run.attempt, KEY)).toEqual([OWN_SECRETS_FILE]);
      expect(run.env.HTTPS_PROXY).toBe(`http://127.0.0.1:${run.proxy.port}`);
      expect(await run.finish(exit)).toBeNull();
    });

    it.each([['ключ целиком', KEY], ['хвост ключа из .claude.json', KEY.slice(-20)]])('%s в файле копии останавливает публикацию ветки', async (_name, leak) => {
      const cli = claudeAddressAdapter(entry);
      const { run, copy } = await prepared('printf %s "$1" > "$PWD/notes.txt"', [leak], cli, launchEnv);
      const { out, exit } = await inPty(run);
      expect(exit.exitCode, out).toBe(0);
      await run.finish(exit);
      const { commit } = await captureCopy({ ...copy, message: 'Agent: leak' });
      const error = await publishBranch({
        projectPath, gitDir: copy.gitDir, commit: commit!, branch: `agent/leak-${attempt}`, recordId: 'bd-1', attempt, secretsFile: path.join(run.attempt, OWN_SECRETS_FILE),
      }).then(() => null, (reason: unknown) => reason as Error & { code: string });
      expect(error).toMatchObject({ code: 'secret', message: expect.stringContaining('notes.txt') });
      expect(error!.message).not.toContain(leak);
    });
  });

  it('файл секретов запуска агенту не виден, остальная папка попытки читается (12.11)', async () => {
    const { run } = await prepared(`cat "$PWD/../${OWN_SECRETS_FILE}" && echo LEAK; cat "$PWD/../${OWN_SANDBOX_PROFILE_FILE}" >/dev/null && echo profile=ok`, []);
    const { out, exit } = await inPty(run);
    expect(out).toContain('profile=ok');
    expect(out).not.toContain('LEAK');
    for (const secret of [API_KEY, SECRET]) expect(out).not.toContain(secret);
    await run.finish(exit);
  });

  describe('Claude по подписке с токеном (12.11)', () => {
    const TOKEN = `sk-ant-oat01-${'FAKEfake0123_-'.repeat(7)}`;
    const exists = (file: string) => fs.lstat(file).then(() => true, () => false);
    async function withToken(script: string, env: Record<string, string> = {}) {
      attempt += 1;
      const copy = await makeCopy({ projectPath, root: path.join(root, 'work'), recordId: 'bd-1', attempt });
      const run = await prepareOwnSandboxRun({
        adapter: claudeTokenAdapter, clonePath: copy.clonePath, projectPath, hostPort: Number(new URL(hookUrl).port), inherited: process.env,
        planEnv: { TMPDIR: path.join(copy.clonePath, '.parley-tmp'), ...env }, cli: '/bin/sh', args: ['-c', script, 'sh'], token: TOKEN,
      });
      return { copy, run, file: path.join(run.attempt, OWN_TOKEN_FILE) };
    }

    it('CLI читает токен с дескриптора; в команде, окружении и файлах его нет, файл удалён до CLI; токен в ветке останавливает публикацию', async () => {
      const { run, copy, file } = await withToken([
        '[ -e "$PWD/../own-token" ] && echo FILE-LEFT', 'echo "fd=$CLAUDE_CODE_OAUTH_TOKEN_FILE_DESCRIPTOR"',
        'env | grep -q sk-ant-oat && echo ENV-LEAK', 'cat /dev/fd/3 > "$PWD/notes.txt"', 'echo done',
      ].join('\n'));
      expect((await fs.stat(file)).mode & 0o777).toBe(0o600);
      expect(JSON.stringify([run.command, run.args, run.env])).not.toContain(TOKEN);
      const { out, exit } = await inPty(run);
      expect(exit.exitCode, out).toBe(0);
      expect(out).toContain('fd=3');
      expect(out).toContain('done');
      expect(out).not.toMatch(/LEAK|FILE-LEFT/);
      expect(await exists(file)).toBe(false);
      expect(await fs.readFile(path.join(run.cwd, 'notes.txt'), 'utf8')).toBe(TOKEN);
      expect(await run.finish(exit)).toBeNull();
      const { commit } = await captureCopy({ ...copy, message: 'Agent: leak' });
      const error = await publishBranch({
        projectPath, gitDir: copy.gitDir, commit: commit!, branch: `agent/token-${attempt}`, recordId: 'bd-1', attempt, secretsFile: path.join(run.attempt, OWN_SECRETS_FILE),
      }).then(() => null, (reason: unknown) => reason as Error & { code: string });
      expect(error).toMatchObject({ code: 'secret', message: expect.stringContaining('notes.txt') });
      expect(error!.message).not.toContain('sk-ant-oat');
    });

    it('процесс не запустился — файл убирает завершение; хост упал до обёртки — уборка при следующем старте', async () => {
      const first = await withToken('true');
      expect(await exists(first.file)).toBe(true);
      await first.run.finish({ exitCode: -1 });
      expect(await exists(first.file)).toBe(false);

      const second = await withToken('true');
      expect(await exists(second.file)).toBe(true);
      expect(await reapOwnCopies(path.dirname(second.run.attempt))).toBeNull();
      expect(await exists(second.file)).toBe(false);
      await second.run.finish({ exitCode: -1 });
    });

    it('подготовка сорвалась — файла нет; адаптер без токена не запускается', async () => {
      attempt += 1;
      const copy = await makeCopy({ projectPath, root: path.join(root, 'work'), recordId: 'bd-1', attempt });
      const input = { adapter: claudeTokenAdapter, clonePath: copy.clonePath, projectPath, inherited: process.env, planEnv: {}, cli: '/bin/sh', args: [] };
      await expect(prepareOwnSandboxRun({ ...input, hostPort: 1 })).rejects.toThrow('the sign-in token is missing');
      // Порт вне диапазона отвергает профиль — это позже записи токена.
      await expect(prepareOwnSandboxRun({ ...input, hostPort: 70_000, token: TOKEN })).rejects.toThrow(/hostPort/);
      expect(await exists(path.join(path.dirname(copy.clonePath), OWN_TOKEN_FILE))).toBe(false);
    });
  });

  it('метка от прошлого запуска удаляется до старта: честный профиль проходит', async () => {
    attempt += 1;
    const copy = await makeCopy({ projectPath, root: path.join(root, 'work'), recordId: 'bd-1', attempt });
    const dir = path.dirname(await fs.realpath(copy.clonePath));
    const stale = ownSandboxPreflightMarker(dir, `dev.parley.own.${ownSandboxRunId(dir)}`);
    await fs.writeFile(stale, '');
    const run = await prepareOwnSandboxRun({
      adapter: adapter(), clonePath: copy.clonePath, projectPath, hostPort: Number(new URL(hookUrl).port),
      inherited: process.env, planEnv: { TMPDIR: path.join(copy.clonePath, '.parley-tmp') }, cli: '/bin/sh', args: ['-c', 'true'],
    });
    expect(await fs.lstat(stale).then(() => true, () => false)).toBe(false);
    const { exit } = await inPty(run);
    expect(exit.exitCode).toBe(0);
    expect(await run.finish(exit)).toBeNull();
  });

  it('нет файла входа — подготовка отказывает с причиной, прокси не остаётся', async () => {
    attempt += 1;
    const copy = await makeCopy({ projectPath, root: path.join(root, 'work'), recordId: 'bd-1', attempt });
    const missing = { ...adapter(), login: { files: () => [{ from: path.join(root, 'login', 'missing.json'), to: 'stub/auth.json' }] } };
    await expect(prepareOwnSandboxRun({
      adapter: missing, clonePath: copy.clonePath, projectPath, hostPort: 1, inherited: process.env, planEnv: {}, cli: '/bin/sh', args: [],
    })).rejects.toThrow(/login file of stub is missing/);
  });
});
