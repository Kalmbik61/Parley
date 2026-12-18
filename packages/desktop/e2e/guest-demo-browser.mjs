// Plain JS keeps tsx's __name helper out of callbacks serialized into Electron main.
import { chromium } from '@playwright/test';
import { cabinetResponse, CABINET_ORIGIN } from './guest-demo-network.mjs';

/** Install before the guest session's browser panel gets its profile; the hook lives only in this Electron process. */
export async function installGuestDemoCabinet(app) {
  await app.evaluate(({ app: electronApp, session }, fixture) => {
    const original = session.fromPartition;
    const installed = new WeakSet();
    let creatingGuest = false;
    const install = (profile) => {
      if (installed.has(profile)) return;
      installed.add(profile);
      profile.protocol.handle('https', async (request) => {
        const url = new globalThis.URL(request.url);
        if (url.origin !== fixture.origin) return profile.fetch(request, { bypassCustomProtocolHandlers: true });
        let response = fixture.missing;
        if (request.method === 'GET' && url.pathname === '/') response = fixture.page;
        if (request.method === 'POST' && url.pathname === '/api/login') response = fixture.login;
        if (request.method === 'POST' && url.pathname === '/api/profile') {
          // The synthetic login is stored in this exact profile, as in an ordinary site.
          const cookies = await profile.cookies.get({ url: fixture.origin });
          response = cookies.some((cookie) => cookie.name === 'guest_demo_login' && cookie.value === 'synthetic-only') ? fixture.save : fixture.unauthorized;
        }
        if (response === fixture.login) {
          await profile.cookies.set({ url: fixture.origin, name: 'guest_demo_login', value: 'synthetic-only', secure: true, httpOnly: true, sameSite: 'strict' });
        }
        return new globalThis.Response(response.body, { status: response.status, headers: response.headers });
      });
    };
    electronApp.on('session-created', (profile) => { if (creatingGuest) install(profile); });
    session.fromPartition = function (partition, options) {
      const previous = creatingGuest;
      creatingGuest = partition.startsWith('guest-panel:');
      try {
        const profile = original.call(session, partition, options);
        if (creatingGuest) install(profile);
        return profile;
      } finally { creatingGuest = previous; }
    };
  }, {
    origin: CABINET_ORIGIN,
    page: cabinetResponse(CABINET_ORIGIN + '/', 'GET'),
    login: cabinetResponse(CABINET_ORIGIN + '/api/login', 'POST'),
    save: cabinetResponse(CABINET_ORIGIN + '/api/profile', 'POST', 'guest_demo_login=synthetic-only'),
    unauthorized: cabinetResponse(CABINET_ORIGIN + '/api/profile', 'POST'),
    missing: cabinetResponse(CABINET_ORIGIN + '/missing', 'GET'),
  });
}

/** An independent ephemeral browser context, with a pin for exactly this run's certificate. */
export async function launchGuestDemoBrowser(network, options = {}) {
  const executablePath = options.executablePath ?? process.env.PARLEY_GUEST_DEMO_CHROMIUM;
  const browser = await chromium.launch({
    headless: options.headless ?? false,
    ...(executablePath ? { executablePath } : {}),
    args: [`--ignore-certificate-errors-spki-list=${network.spki}`],
    // Замер G53a: сеть участника идёт через прокси стенда (loopback Playwright тоже направляет в него).
    ...(options.proxy ? { proxy: { server: options.proxy } } : {}),
  });
  try {
    const context = await browser.newContext({ viewport: { width: 1100, height: 820 }, ...(options.locale ? { locale: options.locale } : {}) });
    const page = await context.newPage();
    return { browser, context, page, close: () => browser.close() };
  } catch (error) { await browser.close(); throw error; }
}
