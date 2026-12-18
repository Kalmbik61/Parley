import { mkdtemp, rm } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { _electron as electron, expect, test } from '@playwright/test';
import { build } from 'vite';
import { installGuestDemoCabinet } from './guest-demo-browser.mjs';
import { CABINET_ORIGIN } from './guest-demo-network.mjs';
import { stopApp } from './stop-app.js';
import type {} from './guest-isolation-main.js';

test('real guest profiles isolate owner storage, popups and disposed sessions', async () => {
  test.setTimeout(90_000);
  const directory = await mkdtemp(path.join(tmpdir(), 'parley-guest-isolation-'));
  const require = createRequire(import.meta.url);
  let app;
  try {
    // Build only this entry into tmp; never rebuild or load the shared Desktop entry.
    await build({
      configFile: false,
      logLevel: 'warn',
      build: {
        target: 'node22',
        outDir: path.join(directory, 'entry'),
        emptyOutDir: true,
        lib: { entry: fileURLToPath(new URL('guest-isolation-main.ts', import.meta.url)), formats: ['es'], fileName: () => 'main.mjs' },
        rollupOptions: {
          external: ['electron', '@parley/host', '@parley/protocol', /^node:/],
          output: { paths: Object.fromEntries(['@parley/host', '@parley/protocol'].map((name) => [name, pathToFileURL(require.resolve(name)).href])) },
        },
      },
    });
    app = await electron.launch({
      args: [path.join(directory, 'entry/main.mjs'),
        // AppKit must not restore windows after forced cleanup of a synthetic test process.
        ...(process.platform === 'darwin' ? ['-ApplePersistenceIgnoreState', 'YES'] : [])],
      env: { ...process.env, PARLEY_ISOLATION_HOME: directory, HOME: directory },
    });
    await installGuestDemoCabinet(app);
    const initial = await app.evaluate(() => globalThis.guestIsolation.create());
    expect(initial).toEqual({ distinct: true, persistent: [true, false, false], crossPages: [null, null] });
    const empty = { local: null, session: null, indexed: null, cookie: '', login: 401 };
    expect(await app.evaluate(() => globalThis.guestIsolation.read('a'))).toEqual(empty);
    expect(await app.evaluate(() => globalThis.guestIsolation.read('b'))).toEqual(empty);

    await app.evaluate(() => globalThis.guestIsolation.seed('owner', 'owner'));
    await app.evaluate(() => globalThis.guestIsolation.seed('a', 'guest-a'));
    expect(await app.evaluate(() => globalThis.guestIsolation.read('b'))).toEqual(empty);
    await app.evaluate(() => globalThis.guestIsolation.seed('b', 'guest-b'));
    const stored = (value: string) => ({ local: value, session: value, indexed: value, cookie: `isolation=${value}`, login: 500 });
    expect(await app.evaluate(() => globalThis.guestIsolation.read('owner'))).toEqual(stored('owner'));
    expect(await app.evaluate(() => globalThis.guestIsolation.read('a'))).toEqual(stored('guest-a'));
    expect(await app.evaluate(() => globalThis.guestIsolation.read('b'))).toEqual(stored('guest-b'));
    expect(await app.evaluate(() => globalThis.guestIsolation.cookies())).toEqual([
      ['guest_demo_login=synthetic-only', 'isolation=owner'],
      ['guest_demo_login=synthetic-only', 'isolation=guest-a'],
      ['guest_demo_login=synthetic-only', 'isolation=guest-b'],
    ]);

    await app.evaluate(() => globalThis.guestIsolation.popup('a'));
    await expect.poll(() => app!.evaluate(() => globalThis.guestIsolation.pageCounts())).toEqual([2, 1]);
    expect(await app.evaluate(() => globalThis.guestIsolation.popupState('a'))).toEqual({
      ownSession: true, foreignPage: null, local: 'guest-a', indexed: 'guest-a', cookie: 'isolation=guest-a', login: 500,
    });
    expect(await app.evaluate(() => globalThis.guestIsolation.read('owner'))).toEqual(stored('owner'));
    expect(await app.evaluate(() => globalThis.guestIsolation.read('b'))).toEqual(stored('guest-b'));

    const blocked = await app.evaluate(() => globalThis.guestIsolation.internalAccess());
    expect(blocked).toEqual({ api: 'The guest destination is not allowed.', renderer: true, fetch: true, requests: 0, url: CABINET_ORIGIN + '/' });
    const disposed = await test.step('dispose completes and the old session refuses access',
      () => app!.evaluate(() => globalThis.guestIsolation.disposeA()), { timeout: 10_000 });
    expect(disposed).toEqual({
      destroyed: [true, true], pages: [], oldPage: null, cookies: [],
      open: 'The guest profile is closed.', navigate: 'The guest profile is closed.', reload: 'The guest profile is closed.', network: true,
    });
    expect(await app.evaluate(() => globalThis.guestIsolation.read('owner'))).toEqual(stored('owner'));
    expect(await app.evaluate(() => globalThis.guestIsolation.read('b'))).toEqual(stored('guest-b'));
    expect(await app.evaluate(() => globalThis.guestIsolation.reenter())).toEqual(empty);
    await app.evaluate(() => globalThis.guestIsolation.seed('a', 'guest-new'));
    expect(await app.evaluate(() => globalThis.guestIsolation.read('a'))).toEqual(stored('guest-new'));
    expect(await app.evaluate(() => globalThis.guestIsolation.read('owner'))).toEqual(stored('owner'));
    expect(await app.evaluate(() => globalThis.guestIsolation.read('b'))).toEqual(stored('guest-b'));
  } finally {
    await stopApp(app ?? null);
    await rm(directory, { recursive: true, force: true });
  }
});
