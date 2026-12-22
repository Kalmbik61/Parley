/**
 * Stand of session links: the built app with its own Host and Bridge, a hosted Relay with the built guest page behind a
 * temporary TLS front, and the real Claude CLI answering from a local scripted API. Nothing goes outside and nothing of
 * the human is read: HOME, PARLEY_HOME and the Claude settings live in one disposable folder.
 *
 * By hand (after the app and the guest page are built): node --import tsx packages/desktop/e2e/guest-demo.ts
 */
import { execFile } from 'node:child_process';
import { createInterface } from 'node:readline';
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { _electron as electron, expect, type BrowserContext, type ElectronApplication, type Page } from '@playwright/test';
import { findRunnerBinary } from '@parley/core';
import type { SessionRef } from '@parley/protocol';
import { createRelay } from '../../relay/dist/server.js';
import { Store } from '../../relay/dist/store.js';
import { claudeShell, FAKE_TOKEN, startClaudeLab, type ClaudeStep } from '../../host/test/claude-lab.js';
import { createGuestDemoNetwork } from './guest-demo-network.mjs';
import { installGuestDemoCabinet, launchGuestDemoBrowser } from './guest-demo-browser.mjs';
import { stopApp } from './stop-app.js';
import { stopHost } from './stop-host.js';

const run = promisify(execFile);
const mainEntry = fileURLToPath(new URL('../out/main/index.js', import.meta.url));
const guestPage = fileURLToPath(new URL('../out/guest', import.meta.url));

export interface GuestDemoOptions {
  headless?: boolean;
  cabinet?: boolean;
  /** Only the guest's browser goes through it (frame measurement). */
  proxy?: string;
}

type Parley = { parley: { call(method: string, params: unknown): Promise<unknown> } };

/** The owner's window speaks to Host the same way its own buttons do. */
export function hostCall<T>(window: Page, method: string, params: unknown): Promise<T> {
  return window.evaluate(([name, body]) => (globalThis as unknown as Parley).parley.call(name as string, body), [method, params] as const) as Promise<T>;
}

interface Turn { author: { name: string }; text: string }

/**
 * The scripted model. A message of a guest comes as one JSON line, a message of the owner as plain text, which the specs
 * begin with «Synthetic» (the CLI adds lines of its own around it); the word `SYNTHETIC_EDIT` makes the agent ask for a
 * permission the owner has to give.
 */
const answer = (lab: Awaited<ReturnType<typeof startClaudeLab>>): ClaudeStep => {
  const respond: ClaudeStep = async () => {
    const request = lab.requests.at(-1)!;
    // Every turn takes the script anew; `hits` stays, or tool call ids would repeat.
    const hits = lab.hits.slice();
    lab.script([respond]);
    lab.hits.push(...hits);
    const asked = request.messages.slice(request.messages.map(message => (message as { role?: string }).role).lastIndexOf('assistant') + 1)
      .flatMap(message => typeof message.content === 'string' ? [{ type: 'text', text: message.content }] : message.content)
      .filter(block => block.type === 'text').map(block => (block as { text?: string }).text ?? '').join('\n');
    const start = asked.lastIndexOf('{"type":"parley.guest.turn"');
    const turn = start < 0 ? undefined : JSON.parse(asked.slice(start).split('\n')[0]!) as Turn;
    const text = turn?.text ?? asked.match(/Synthetic [^\n<"]*/g)?.at(-1) ?? '';
    if (text.includes('SYNTHETIC_EDIT')) return claudeShell('printf synthetic >> tracked.txt');
    return { text: `Reply to ${turn?.author.name ?? 'the owner'}: ${text}` };
  };
  return respond;
};

export async function startGuestDemo(options: GuestDemoOptions = {}) {
  const cli = await realpath(await findRunnerBinary('claude'));
  // Short on purpose: the unix sockets of Host and Bridge live inside.
  const root = await realpath(await mkdtemp('/tmp/gs-'));
  const home = path.join(root, 'parley');
  const userHome = path.join(root, 'user');
  const projectPath = path.join(root, 'project');
  const closers: Array<() => Promise<unknown>> = [() => rm(root, { recursive: true, force: true })];
  let closing: Promise<void> | undefined;
  const close = (): Promise<void> => closing ??= (async () => {
    let failure: unknown;
    for (const closer of [...closers].reverse()) await closer().catch(error => { failure ??= error; });
    if (failure !== undefined) throw failure;
  })();
  try {
    const network = await createGuestDemoNetwork();
    closers.push(network.close);
    const relay = createRelay({ store: new Store(null), log: () => {}, guest: { mode: 'hosted', origins: [network.webOrigin], root: await realpath(guestPage) } });
    await new Promise<void>((resolve, reject) => { relay.server.once('error', reject); relay.server.listen(0, '127.0.0.1', () => resolve()); });
    closers.push(() => relay.close());
    const front = await network.frontRelay((relay.server.address() as { port: number }).port);
    const lab = await startClaudeLab(path.join(root, 'lab'));
    closers.push(() => lab.close());
    lab.script([answer(lab)]);
    const proxy = await lab.startProxy({ domains: ['api.anthropic.com'] });
    closers.push(() => proxy.close());

    await mkdir(path.join(userHome, '.claude'), { recursive: true });
    await mkdir(path.join(home, 'desktop'), { recursive: true });
    await mkdir(path.join(home, 'remote'), { recursive: true });
    await mkdir(projectPath);
    // A command always asks: the specs watch a guest wait for the owner's answer. A rule, not a default mode, which the
    // CLI would answer at start with a question of its own.
    await writeFile(path.join(userHome, '.claude', 'settings.json'), JSON.stringify({ permissions: { ask: ['Bash'] } }));
    await writeFile(path.join(userHome, '.claude', '.claude.json'), JSON.stringify({ hasCompletedOnboarding: true, theme: 'dark', projects: { [projectPath]: { hasTrustDialogAccepted: true } } }));
    await writeFile(path.join(home, 'desktop/ui.json'), JSON.stringify({ version: 1, locale: 'en', remoteAccess: true, remoteAccessEpoch: '' }));
    await writeFile(path.join(home, 'remote/devices.json'), '{"v":1,"devices":[]}\n');
    await writeFile(path.join(home, 'remote/remote.json'), JSON.stringify({ v: 1, relay: new URL(front.relay).host }));
    // One file for both: the Bridge trusts the TLS front, Claude the scripted API.
    const ca = path.join(root, 'ca.pem');
    await writeFile(ca, `${lab.ca}\n${await readFile(front.caFile, 'utf8')}`);
    await writeFile(path.join(projectPath, 'tracked.txt'), 'initial\n');
    await writeFile(path.join(projectPath, '.gitignore'), '.parley/\n');
    const git = (...args: string[]) => run('/usr/bin/git', ['-C', projectPath, '-c', 'user.name=Synthetic', '-c', 'user.email=synthetic@example.invalid', '-c', 'commit.gpgsign=false', ...args]);
    await git('init', '-q', '-b', 'main');
    await git('add', 'tracked.txt', '.gitignore');
    await git('commit', '-q', '-m', 'Synthetic fixture');

    const env: Record<string, string> = {
      PATH: [path.dirname(process.execPath), path.dirname(cli), '/usr/bin', '/bin', '/usr/sbin', '/sbin'].join(path.delimiter),
      HOME: userHome, PARLEY_HOME: home, CLAUDE_CONFIG_DIR: path.join(userHome, '.claude'), CODEX_HOME: path.join(userHome, '.codex'),
      XDG_CONFIG_HOME: path.join(userHome, '.config'), TMPDIR: root, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1',
      LANG: 'en_US.UTF-8', TERM: 'xterm-256color',
      HTTPS_PROXY: `http://127.0.0.1:${proxy.port}`, NO_PROXY: '127.0.0.1,localhost', NODE_EXTRA_CA_CERTS: ca,
      CLAUDE_CODE_OAUTH_TOKEN: FAKE_TOKEN, CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1', DISABLE_AUTOUPDATER: '1', DISABLE_TELEMETRY: '1',
      PARLEY_CLAUDE_BIN: cli, PARLEY_CODEX_BIN: '', PARLEY_GLM_BIN: '', PARLEY_QWEN_BIN: '', PARLEY_OPENCODE_BIN: '', PARLEY_GROK_BIN: '', PARLEY_KIMI_BIN: '',
      PARLEY_LOGIN_SHELL: 'skip', PARLEY_UPDATE_CHECK: 'off', PARLEY_ISLAND: 'off', PARLEY_TERMINAL_RENDERER: 'dom',
      PARLEY_NOTIFICATIONS: 'log', PARLEY_SHELL: 'log', PARLEY_DROPS: 'fake', PARLEY_DOWNLOADS: 'log', PARLEY_DIALOGS: 'log',
      ...(process.env.PARLEY_GUEST_PERF === '1' ? { PARLEY_GUEST_PERF: '1' } : {}),
    };
    // The Bridge and Host outlive the window: they are stopped by their pid files.
    closers.push(async () => {
      const pid = Number((await readFile(path.join(home, 'remote/bridge.pid'), 'utf8').catch(() => '')).trim());
      if (pid > 1) try { process.kill(pid, 'SIGTERM'); } catch { /* already gone */ }
      await stopHost(home);
    });
    const owner: ElectronApplication = await electron.launch({
      args: [`--ignore-certificate-errors-spki-list=${network.spki}`, mainEntry, ...(process.platform === 'darwin' ? ['-ApplePersistenceIgnoreState', 'YES'] : [])],
      env,
    });
    closers.push(() => stopApp(owner));
    if (options.cabinet === true) await installGuestDemoCabinet(owner);
    const window = await owner.firstWindow();
    const guest = await launchGuestDemoBrowser(network, { headless: options.headless ?? true, locale: 'en-US', ...(options.proxy === undefined ? {} : { proxy: options.proxy }) });
    closers.push(() => guest.close());

    const connected = (): Promise<void> => expect.poll(() => hostCall(window, 'works.list', {}).then(() => true, () => false), { timeout: 30_000 }).toBe(true);
    await connected();
    const { workId } = await hostCall<{ workId: string }>(window, 'works.create', { projectPath, title: 'Synthetic link work', goal: '' });

    return {
      root, home, projectPath, workId, owner, window, guest, network, close,
      /** A separate device: its own storage, so its own key. Never pass a link to output, screenshots or traces. */
      async person(): Promise<Page> {
        const context: BrowserContext = await guest.browser.newContext({ viewport: { width: 1100, height: 820 }, locale: 'en-US' });
        return context.newPage();
      },
      /** An ordinary session, opened in the owner's window as a chat. */
      async session(label: string): Promise<SessionRef> {
        const { ref } = await hostCall<{ ref: SessionRef }>(window, 'sessions.create', { projectPath, workId, provider: 'claude', label, task: '', parent: null });
        await window.locator(`[data-session-id="${ref.sessionId}"]`).click();
        await expect(window.getByTestId('chat-view')).toBeVisible({ timeout: 30_000 });
        return ref;
      },
      /** The Host process ends; the window starts it again, the Bridge reconnects. */
      stopHost: () => stopHost(home),
    };
  } catch (error) { await close(); throw error; }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const demo = await startGuestDemo({ headless: false });
  await demo.session('Synthetic demo session');
  // readline takes Ctrl+C from the terminal as input: as a signal, Playwright would end this process before the cleanup.
  const lines = createInterface({ input: process.stdin, output: process.stdout });
  lines.once('SIGINT', () => lines.close());
  lines.once('close', () => { void demo.close().finally(() => process.exit(0)); });
  lines.question(`Owner: the Parley window. Guest page: ${demo.network.webOrigin}\nPress «Share» in the session, create a link and open it in the guest browser. Press Enter to remove everything.\n`, () => lines.close());
}
