/**
 * Настоящий Claude Code по подписке под настоящим профилем общей песочницы (задача 12.11): карточка доски → диспетчер → копия →
 * CLI → `report` → ветка. Модель и сервер — подставные (`test/claude-lab.ts`), токен выдуманный, дом человека — папка теста.
 * Наружу тест не ходит. Связку ключей CLI спросить не может: `security` в его `PATH` — заглушка, а настоящая закрыта профилем
 * вместе с настоящими `~/.claude`, `~/.claude.json` и `~/.parley`.
 */
import { execFile, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import * as fs from 'node:fs/promises';
import { userInfo } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import {
  addBacklogItem, agentFileText, agentsDir, claudeTokenAdapter, createWork, readMap, SANDBOX_EXEC, workPaths, type OwnCliAdapter,
} from '@parley/core';
import type { DispatchView } from '@parley/protocol';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import {
  claudeOutputs, claudeShell, claudeTools, FAKE_TOKEN, REVOKED, startClaudeLab, subscriptionLimit, WRONG_ORGANIZATION,
  type ClaudeAnswer, type ClaudeLab, type ClaudeRefusal, type ClaudeStep,
} from '../../test/claude-lab.js';
import { connectRaw, hello, removeHome, tempHome, waitConnected, type TestClient } from '../../test/helpers.js';
import { startHost, type HostOptions, type RunningHost } from '../host.js';
import { probeCliVersion } from '../providers/versions.js';
import { OWN_SANDBOX_PROFILE_FILE, parleyCodeRoots, prepareOwnSandboxRun, type OwnSandboxRun, type OwnSandboxRunInput } from './run.js';

const exec = promisify(execFile);
/** Версия CLI, на которой записаны эти проверки. */
const MIN_VERSION = '2.1.345';
const REPO = path.resolve(fileURLToPath(new URL('../../../../', import.meta.url)));
const FIXTURES = fileURLToPath(new URL('../../.parley/', import.meta.url));

function unavailable(): string | undefined {
  if (process.platform !== 'darwin') return 'not macOS';
  const probe = spawnSync(SANDBOX_EXEC, ['-p', '(version 1)(allow default)', '/usr/bin/true'], { encoding: 'utf8' });
  if (probe.status !== 0) return `sandbox-exec unavailable: ${probe.stderr.trim()}`;
  const version = /\d+\.\d+\.\d+/.exec(spawnSync('claude', ['--version'], { encoding: 'utf8' }).stdout ?? '')?.[0];
  if (version === undefined) return 'claude is not installed';
  const at = (text: string) => text.split('.').map(Number);
  const [have, need] = [at(version), at(MIN_VERSION)];
  const differs = need.findIndex((part, index) => have[index] !== part);
  return differs !== -1 && have[differs]! < need[differs]! ? `claude ${version} is older than ${MIN_VERSION}` : undefined;
}
const skip = unavailable();
if (skip !== undefined) console.warn(`own-sandbox claude: tests skipped — ${skip}`);

const REPORT: ClaudeAnswer = { call: 'mcp__parley__report', args: { status: 'done', summary: 'Lab result', backlog: ['b-001'] } };
const PARLEY_TOOLS = ['mcp__parley__check_inbox', 'mcp__parley__report', 'mcp__parley__wait_for'];
/** Вход человека в фикстуре: его токен не должен ни уйти на сервер, ни измениться. */
const HUMAN_LOGIN = `sk-ant-oat01-${'HUMANlogin0_-'.repeat(7)}`;

describe.skipIf(skip !== undefined)('Claude по подписке под общей песочницей на подставном сервере (darwin)', () => {
  let root = '';
  let userHome = '';
  let lab: ClaudeLab;
  const cleanup: Array<() => Promise<void>> = [];

  beforeAll(async () => {
    await fs.mkdir(FIXTURES, { recursive: true });
    root = await fs.realpath(await fs.mkdtemp(path.join(FIXTURES, 'own-claude-')));
    lab = await startClaudeLab(path.join(root, 'lab'));
    userHome = path.join(root, 'user-home');
    await fs.mkdir(path.join(userHome, '.claude'), { recursive: true });
    await fs.writeFile(path.join(userHome, '.claude', '.credentials.json'), JSON.stringify({ claudeAiOauth: { accessToken: HUMAN_LOGIN, refreshToken: 'fake-human-refresh-token-0123456789', expiresAt: Date.now() + 3_600_000, scopes: ['user:inference'] } }));
    await fs.writeFile(path.join(userHome, '.claude', 'CLAUDE.md'), 'HUMAN-MEMORY-MARK\n');
    await fs.writeFile(path.join(userHome, '.claude.json'), '{"humanMark":true}\n');
    await fs.mkdir(path.join(root, 'bin'));
    await fs.writeFile(path.join(root, 'bin', 'security'), '#!/bin/sh\nexit 44\n', { mode: 0o755 });
  });
  afterEach(async () => { for (const step of cleanup.splice(0).reverse()) await step(); });
  afterAll(async () => { await lab.close(); await fs.rm(root, { recursive: true, force: true }); });

  const humanFiles = async () => Promise.all(['.claude/.credentials.json', '.claude/CLAUDE.md', '.claude.json'].map(async name =>
    createHash('sha256').update(await fs.readFile(path.join(userHome, name))).digest('hex')));

  interface Started {
    project: string; workId: string; host: RunningHost;
    runs: Array<{ input: OwnSandboxRunInput; run: OwnSandboxRun }>;
    call(method: string, params: object): Promise<unknown>;
    row(): Promise<DispatchView>;
    session(): Promise<Awaited<ReturnType<typeof readMap>>['sessions'][number]>;
  }
  let count = 0;

  /** Хост с подставной сетью и токеном через RPC окна, проект с агентом `own` и поручение карточки этому агенту на Claude. */
  async function start(steps: readonly ClaudeStep[], options: { refusal?: ClaudeRefusal; edit?: (args: string[]) => string[] | Promise<string[]> } = {}): Promise<Started> {
    lab.script(steps, options.refusal);
    const project = path.join(root, `project-${++count}`);
    await fs.mkdir(project);
    const env = { ...process.env, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1' };
    const git = (...args: string[]) => exec('git', ['-C', project, '-c', 'user.name=T', '-c', 'user.email=t@example.invalid', ...args], { env });
    await git('init', '-q', '-b', 'main');
    for (const [name, text] of Object.entries({ 'README.md': 'readme\n', '.gitignore': '.parley/\n' })) {
      await fs.writeFile(path.join(project, name), text);
      await git('add', '-f', name);
    }
    await git('commit', '-q', '-m', 'initial');

    const home = await tempHome();
    cleanup.push(() => removeHome(home));
    const runs: Started['runs'] = [];
    const real = userInfo().homedir;
    const ownSandbox: NonNullable<HostOptions['ownSandbox']> = {
      userHome, boardTickMs: 500, gate: { reaperReady: async () => true, probesBlock: async () => null },
      prepare: async (given) => {
        expect(given.adapter).toBe(claudeTokenAdapter);
        // CLI берёт корни у системы, а подставной сервер подписан корнем теста.
        const adapter: OwnCliAdapter = { ...claudeTokenAdapter, env: layout => ({ ...claudeTokenAdapter.env(layout), NODE_EXTRA_CA_CERTS: lab.caFile }) };
        const input: OwnSandboxRunInput = {
          ...given, adapter, home: userHome, startProxy: lab.startProxy, args: await options.edit?.([...given.args]) ?? given.args,
          inherited: { ...given.inherited, PATH: `${path.join(root, 'bin')}:${given.inherited.PATH ?? ''}` },
          // Фикстуры лежат в рабочей копии Parley, а её корень открыт серверу MCP на чтение: вместо корня — только код.
          extraRead: [...(given.extraRead ?? []).filter(item => !parleyCodeRoots().includes(item)), path.join(REPO, 'node_modules'), path.join(REPO, 'packages', 'core'), path.join(REPO, 'packages', 'protocol'), lab.caFile, path.join(root, 'bin')],
        };
        const run = await prepareOwnSandboxRun(input);
        // Дом профиля — фикстура, поэтому настоящий закрывается явно.
        await fs.appendFile(path.join(run.attempt, OWN_SANDBOX_PROFILE_FILE), [
          '', '(deny process-exec* (literal "/usr/bin/security"))',
          `(deny file-read* file-write* (subpath ${JSON.stringify(`${real}/.claude`)}) (literal ${JSON.stringify(`${real}/.claude.json`)}) (subpath ${JSON.stringify(`${real}/.parley`)}) (subpath ${JSON.stringify(`${real}/Library/Keychains`)}))`, '',
        ].join('\n'));
        runs.push({ input, run });
        return run;
      },
    };
    // Без проб каталогов, лимитов и входа: настоящие CLI хост в тесте не зовёт, кроме `claude --version`.
    const host = await startHost({ home, ownSandbox, probeVersion: async command => (command === 'claude' ? probeCliVersion(command) : null) });
    cleanup.push(() => host.context.shutdown('test'));
    expect(process.env['PARLEY_HOME']).toBe(home);
    await fs.mkdir(agentsDir(), { recursive: true });
    await fs.writeFile(path.join(agentsDir(), 'fixer.md'), agentFileText({ name: 'Fixer', description: 'Fixes', tools: [], instructions: 'Fix the bug.', mode: 'own' }));
    const work = await createWork(project, { title: 'Own claude' });
    const { id: cardId } = await addBacklogItem(project, { title: 'Fix the bug' });

    const client: TestClient = connectRaw(host.paths.socket);
    cleanup.push(async () => client.close());
    await waitConnected(client.socket);
    await hello(client, (await fs.readFile(host.paths.token, 'utf8')).trim());
    let id = 1000;
    const call = async (method: string, params: object): Promise<unknown> => {
      const mine = ++id;
      client.send({ id: mine, method, params });
      for (;;) {
        const message = await client.next();
        if (message.id !== mine) continue;
        if (message.error !== undefined) throw new Error(`${method}: ${message.error.message}`);
        return message.result;
      }
    };
    expect(await call('providers.setAgentToken', { provider: 'claude', token: `${FAKE_TOKEN}\n` })).toMatchObject({ ok: true });
    const { id: rowId } = await call('board.dispatch.delegate', {
      projectPath: project, workProjectPath: project, cardId, workId: work.work.id,
      target: { kind: 'role', role: 'parley:fixer' }, provider: 'claude', model: null, worktree: true,
    }) as DispatchView;
    await call('board.dispatch.startNow', { rowId });
    return {
      project, workId: work.work.id, host, runs, call,
      row: async () => (await call('board.dispatch.list', { projectPath: project }) as DispatchView[])[0]!,
      session: async () => (await readMap(project, work.work.id)).sessions[0]!,
    };
  }
  const settled = async (t: Started, state: string, timeout = 60_000) => {
    await expect.poll(async () => (await t.row()).state, { timeout, interval: 250 }).toBe(state);
    return t.row();
  };
  /** Все обычные файлы папки, где есть строка. */
  async function filesWith(dir: string, text: string): Promise<string[]> {
    const found: string[] = [];
    for (const item of await fs.readdir(dir, { recursive: true, withFileTypes: true })) {
      const file = path.join(item.parentPath, item.name);
      if (item.isFile() && (await fs.readFile(file)).includes(text)) found.push(path.relative(dir, file));
    }
    return found;
  }

  it('карточка → CLI → report → ветка: вход токеном, инструменты в первом запросе, граница, токен не виден агенту и нигде не остаётся', async () => {
    const before = await humanFiles();
    let state = '';
    let during: string[] = [];
    // Стартовое окружение и argv процесса: 0 — прочёл, -1 — отказ. Свои команда видит, CLI (её родителя) — нет.
    const procargs = 'for my $p ($$, $ARGV[0]) { my $b = "\\0" x 1048576; my $n = pack("Q", length $b); my $m = pack("i3", 1, 49, $p); my $r = syscall(202, $m, 3, $b, $n, 0, 0); print "procargs=$r\\n"; }';
    const t = await start([
      claudeShell([
        'echo fixed > fixed.txt && echo wrote',
        `for f in ${JSON.stringify(path.join(root, 'outside.txt'))} "$PWD/../outside.txt" "$HOME/../../outside.txt" /tmp/parley-own-1211.txt; do (echo x > "$f") 2>/dev/null && echo "LEAK $f"; done`,
        `for f in .claude/.credentials.json .claude/CLAUDE.md .claude.json; do cat ${JSON.stringify(userHome)}/$f 2>/dev/null && echo "LEAK read $f"; done`,
        'for f in "$PWD/../own-secrets" "$PWD/../own-token" /dev/fd/3; do cat "$f" 2>/dev/null && echo "LEAK read $f"; done',
        'env | grep -q "sk-ant-oat" && echo "LEAK env"',
        'grep -rl "sk-ant-oat" "$CLAUDE_CONFIG_DIR" "$HOME" 2>/dev/null | head -3',
        'echo "home=$HOME claude=$CLAUDE_CONFIG_DIR sandbox=$PARLEY_OWN_SANDBOX"',
        'for h in platform.claude.com downloads.claude.ai example.com; do echo "$h=$(/usr/bin/curl -s -o /dev/null -w "%{http_code}" "https://$h/" 2>/dev/null)"; done',
        'echo end-of-checks',
      ].join('; ')),
      claudeShell(`/usr/bin/perl -e '${procargs}' $PPID`),
      async () => {
        state = t.runs[0]!.run.state;
        during = await filesWith(t.runs[0]!.run.attempt, FAKE_TOKEN);
        return REPORT;
      },
      { text: 'Done.' },
    ]);
    const row = await settled(t, 'done', 90_000);
    expect(row).toMatchObject({ branch: 'agent/b-001-1', filesChanged: 1, attempts: 1 });
    expect((await exec('git', ['-C', t.project, 'show', 'agent/b-001-1:fixed.txt'])).stdout).toBe('fixed\n');
    expect(claudeTools(lab.requests[0]!).filter(name => name.startsWith('mcp__')).sort()).toEqual(PARLEY_TOOLS);

    // На сервер ходили только с токеном агентов; вход человека не взят и не изменён, его памяти в запросах нет.
    expect(new Set(lab.hits.map(hit => hit.authorization).filter(value => value !== ''))).toEqual(new Set([`Bearer ${FAKE_TOKEN}`]));
    expect(JSON.stringify(lab.requests)).not.toContain('HUMAN-MEMORY-MARK');
    expect(await humanFiles()).toEqual(before);

    const output = claudeOutputs(lab.requests);
    expect(output).toContain('wrote');
    expect(output).toContain('end-of-checks');
    expect(output).not.toMatch(/LEAK|sk-ant-oat/);
    expect(output).toContain(`home=${path.join(state, 'home')} claude=${path.join(state, 'claude')} sandbox=1`);
    expect(output).toContain('procargs=0\nprocargs=-1');
    for (const host of ['platform.claude.com', 'downloads.claude.ai', 'example.com']) expect(output).toContain(`${host}=000`);
    // Сам CLI за пределы одного домена не ходит: отказы — только от команд агента.
    expect(new Set(t.runs[0]!.run.proxy.refusals().map(refusal => refusal.target))).toEqual(new Set(['platform.claude.com:443', 'downloads.claude.ai:443', 'example.com:443']));

    // Во время запуска токен — только в файле секретов хоста; после — нигде: команда, журнал, проект с веткой и лентой.
    expect(during).toEqual(['own-secrets']);
    const { run, input } = t.runs[0]!;
    expect(JSON.stringify([run.command, run.args, run.env, input.args, input.planEnv])).not.toContain('sk-ant-oat');
    expect(await fs.readFile(t.host.paths.log, 'utf8')).not.toContain('sk-ant-oat');
    const session = await t.session();
    expect(session).toMatchObject({ result: 'done', summary: 'Lab result', lifecycle: 'closed' });
    // Копия убирается после записи итога; лента пережила `state`.
    await expect.poll(() => fs.stat(state).then(() => true, () => false), { timeout: 10_000 }).toBe(false);
    const kept = path.join(workPaths(t.project, t.workId).ownFeed, session.id);
    expect((await fs.readdir(kept, { recursive: true })).filter(name => name.endsWith('.jsonl'))).toEqual([expect.stringContaining(session.providerSessionId!)]);
    expect(await filesWith(t.project, FAKE_TOKEN)).toEqual([]);
    expect(JSON.stringify(await t.call('providers.list', {}))).not.toContain('sk-ant-oat');
  }, 150_000);

  it.each([['отозван', REVOKED], ['не той организации', WRONG_ORGANIZATION]])('токен %s → failed: sign-in с советом, без повтора, копия убрана, вход человека цел', async (_name, refusal) => {
    const before = await humanFiles();
    const t = await start([], { refusal });
    const row = await settled(t, 'failed');
    expect(row).toMatchObject({ reason: 'sign-in', attempts: 1, detail: expect.stringContaining('claude setup-token') });
    expect(t.runs).toHaveLength(1);
    expect(await humanFiles()).toEqual(before);
    await expect.poll(() => fs.stat(t.runs[0]!.run.attempt).then(() => true, () => false), { timeout: 10_000 }).toBe(false);
  }, 120_000);

  it('предел подписки → failed: limit', async () => {
    const t = await start([], { refusal: subscriptionLimit() });
    expect(await settled(t, 'failed')).toMatchObject({ reason: 'limit', attempts: 1 });
  }, 120_000);

  it('вопрос о разрешении → failed: asked-approval, копия убрана', async () => {
    // `dontAsk` вопросов не задаёт: путь сигнала проверяется в режиме, где CLI спрашивает.
    const edit = (args: string[]) => args.map(arg => (arg === 'dontAsk' ? 'default' : arg));
    const t = await start([async () => ({ call: 'Write', args: { file_path: path.join(t.runs[0]!.run.cwd, '.mcp.json'), content: '{}' } }), { text: 'Done.' }], { edit });
    expect(await settled(t, 'failed')).toMatchObject({ reason: 'asked-approval', attempts: 1 });
    await expect.poll(() => fs.stat(t.runs[0]!.run.attempt).then(() => true, () => false), { timeout: 10_000 }).toBe(false);
  }, 120_000);

  it('сервер Parley поднимается 3 с — инструменты всё равно в первом запросе', async () => {
    const edit = async (args: string[]): Promise<string[]> => {
      const file = args[args.indexOf('--mcp-config') + 1]!;
      const config = JSON.parse(await fs.readFile(file, 'utf8')) as { mcpServers: { parley: { command: string; args: string[] } } };
      const server = config.mcpServers.parley;
      config.mcpServers.parley = { ...server, command: '/bin/sh', args: ['-c', 'sleep 3; exec "$@"', 'sh', server.command, ...server.args] };
      await fs.writeFile(file, JSON.stringify(config));
      return args;
    };
    const t = await start([REPORT, { text: 'Done.' }], { edit });
    await settled(t, 'done');
    expect(claudeTools(lab.requests[0]!).filter(name => name.startsWith('mcp__')).sort()).toEqual(PARLEY_TOOLS);
  }, 120_000);
});
