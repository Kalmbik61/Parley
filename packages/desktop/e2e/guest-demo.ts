import { fork } from 'node:child_process';
import { realpath, stat } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { _electron as electron, type ElectronApplication } from '@playwright/test';
import { startGuestStand } from './guest-stand.js';
import { createGuestDemoNetwork } from './guest-demo-network.mjs';
import { installGuestDemoCabinet, launchGuestDemoBrowser } from './guest-demo-browser.mjs';
import { stopApp } from './stop-app.js';

export interface GuestDemoOptions { manualDemo?: boolean; cabinet?: boolean; guestDist?: string; headless?: boolean; executablePath?: string; locale?: string; proxy?: string }

/** Two real, independent clients. Session preparation and invitation remain explicit actions of the caller. */
export async function startGuestDemo(options: GuestDemoOptions = {}) {
  const main = fileURLToPath(new URL('../out/main/index.js', import.meta.url));
  await stat(main);
  const guestRoot = await realpath(options.guestDist ?? fileURLToPath(new URL('../out/guest', import.meta.url)));
  const network = await createGuestDemoNetwork();
  let stand: Awaited<ReturnType<typeof startGuestStand>> | undefined;
  let owner: ElectronApplication | undefined;
  let guest: Awaited<ReturnType<typeof launchGuestDemoBrowser>> | undefined;
  let closing: Promise<void> | undefined;
  const close = (): Promise<void> => closing ??= (async () => {
    try { await guest?.close(); } finally {
      try { await stopApp(owner ?? null); } finally {
        try { await stand?.close(); } finally { await network.close(); }
      }
    }
  })();
  try {
    stand = await startGuestStand({ frontRelay: network.frontRelay, hostedGuest: { root: guestRoot, origin: network.webOrigin }, manualDemo: options.manualDemo === true });
    // Ignore crash-restoration UI only in this disposable macOS process.
    owner = await electron.launch({
      args: [`--ignore-certificate-errors-spki-list=${network.spki}`, main, ...(process.platform === 'darwin' ? ['-ApplePersistenceIgnoreState', 'YES'] : [])],
      env: stand.electronEnv,
    });
    if (options.cabinet !== false) await installGuestDemoCabinet(owner);
    guest = await launchGuestDemoBrowser(network, { ...options, ...(options.manualDemo ? { locale: 'ru-RU' } : {}) });
    await guest.page.goto(network.webOrigin + '/demo');
    return {
      stand, owner, guest, network, close,
      /** Never pass an invitation to goto, output, screenshots, traces, or filesystem artifacts. */
      async openInvitation(invitation: string): Promise<void> {
        let url: URL;
        try { url = new URL(invitation); } catch { throw new Error('Invalid guest demo invitation'); }
        if (url.origin !== network.webOrigin || url.pathname !== '/' || url.search || !url.hash || url.username || url.password) {
          throw new Error('Invitation must belong to this isolated guest demo');
        }
        // A second invite from / is otherwise only a hash change; the entry module must run again.
        await guest!.page.goto(network.webOrigin + '/demo');
        const loaded = guest!.page.waitForEvent('domcontentloaded');
        await guest!.page.evaluate((value) => { window.location.replace(value); }, invitation);
        await loaded;
      },
    };
  } catch (error) { await close(); throw error; }
}

/** Manual lifecycle only; automated callers keep explicit control through demo.close(). */
export async function waitForGuestDemoClose(demo: Awaited<ReturnType<typeof startGuestDemo>>): Promise<void> {
  const ownerWindow = demo.owner.windows()[0];
  let remove = (): void => {};
  try {
    await new Promise<void>((resolve, reject) => {
      let stopping = false;
      const stop = (): void => {
        if (stopping) return;
        stopping = true;
        void demo.close().then(resolve, reject);
      };
      const observeOwner = (window: import('@playwright/test').Page): void => { window.once('close', stop); };
      if (ownerWindow) observeOwner(ownerWindow);
      else demo.owner.once('window', observeOwner);
      demo.owner.once('close', stop);
      demo.guest.page.once('close', stop);
      demo.guest.browser.once('disconnected', stop);
      process.once('SIGINT', stop);
      process.once('SIGTERM', stop);
      const control = (message: unknown): void => {
        if (message && typeof message === 'object' && 'type' in message && message.type === 'guest-demo-stop') stop();
      };
      if (process.env.PARLEY_GUEST_DEMO_WORKER === '1') {
        process.on('message', control);
        process.once('disconnect', stop);
      }
      remove = () => {
        ownerWindow?.off('close', stop);
        demo.owner.off('window', observeOwner);
        demo.owner.off('close', stop);
        demo.guest.page.off('close', stop);
        demo.guest.browser.off('disconnected', stop);
        process.off('SIGINT', stop);
        process.off('SIGTERM', stop);
        process.off('message', control);
        process.off('disconnect', stop);
      };
      if (ownerWindow?.isClosed() || demo.guest.page.isClosed() || !demo.guest.browser.isConnected()) stop();
    });
  } finally { remove(); }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const { values } = parseArgs({ options: { 'guest-dist': { type: 'string' }, chromium: { type: 'string' }, ready: { type: 'boolean' }, help: { type: 'boolean' } } });
  if (values.help) {
    process.stdout.write('Guest demo: node --import tsx packages/desktop/e2e/guest-demo.ts [--ready] [--guest-dist <build>] [--chromium <executable>]\n');
  } else if (process.env.PARLEY_GUEST_DEMO_WORKER !== '1') {
    // Playwright's Electron SIGINT handler exits its process; keep manual shutdown in the parent.
    const worker = fork(fileURLToPath(import.meta.url), process.argv.slice(2), { detached: true, stdio: ['ignore', 'inherit', 'inherit', 'ipc'], env: { ...process.env, PARLEY_GUEST_DEMO_WORKER: '1' } });
    let ready = false;
    let stopping = false;
    const stop = (): void => {
      stopping = true;
      if (ready && worker.connected) worker.send({ type: 'guest-demo-stop' });
    };
    worker.on('message', (message: unknown) => {
      if (message && typeof message === 'object' && 'type' in message && message.type === 'guest-demo-ready') { ready = true; if (stopping) stop(); }
    });
    process.once('SIGINT', stop);
    process.once('SIGTERM', stop);
    try {
      process.exitCode = await new Promise<number>((resolve, reject) => { worker.once('error', reject); worker.once('exit', (code) => resolve(code ?? 1)); });
    } finally { process.off('SIGINT', stop); process.off('SIGTERM', stop); }
  } else {
    const demo = await startGuestDemo({ ...(values['guest-dist'] ? { guestDist: values['guest-dist'] } : {}), ...(values.chromium ? { executablePath: values.chromium } : {}), ...(values.ready ? { manualDemo: true } : {}) });
    try {
      if (values.ready) {
        const ref = await demo.stand.prepare({ role: 'debugger', label: 'Демо · Ошибка сохранения', prompt: 'Приватная подготовка владельца. Помоги гостю показать ошибку сохранения в учебном Кабинете. Все данные вымышленные; ответы формирует локальный сценарный CLI без анализа моделью. Дождись сообщения гостя. Правку tracked.txt предложи только по его просьбе «исправь».' });
        const ownerWindow = await demo.owner.firstWindow();
        const row = ownerWindow.locator(`[data-session-id="${ref.sessionId}"]`);
        await row.waitFor({ state: 'visible', timeout: 15_000 });
        await row.click();
        const issued = await demo.stand.rpc('guest.invite.create', { ref, guestName: 'Гость', expiresAt: Date.now() + 2 * 60 * 60_000, webOrigin: demo.network.webOrigin, browser: { startUrl: 'https://shop.example.test/', allowedOrigins: ['https://shop.example.test'] } });
        await demo.openInvitation(issued.url);
      }
    const closed = waitForGuestDemoClose(demo);
    process.send?.({ type: 'guest-demo-ready' });
    if (!values.ready) process.stdout.write(`Владелец: Desktop, временный проект ${demo.stand.projectPath}\nГость: ${demo.network.webOrigin}/demo\nИсточник приглашения (webOrigin): ${demo.network.webOrigin}\nУчебный сайт: https://shop.example.test/ · вход demo / demo\nСоздайте гостевую сессию в Desktop, задайте роль/промпт и источник, выпустите ссылку. Вставьте её в поле гостевого окна, нажмите «Открыть приглашение», затем «Войти».\nСсылку стенд не печатает и не сохраняет. Ctrl+C закрывает оба окна и удаляет временные данные.\n`);
    if (values.ready) process.stdout.write(`Источник гостевой страницы: ${demo.network.webOrigin}\nГотовая проба: сессия открыта у владельца; в гостевом окне нажмите «Войти». Приглашение действует 2 часа. Учебный сайт https://shop.example.test/, вход demo / demo. Закрытие любого окна или Ctrl+C завершает стенд и удаляет тестовую копию.\n`);
    await closed;
    } finally {
      await demo.close();
      if (process.connected) process.disconnect();
    }
  }
}
