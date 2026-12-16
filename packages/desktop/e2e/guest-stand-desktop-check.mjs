// Только готовая сборка: node --import tsx packages/desktop/e2e/guest-stand-desktop-check.mjs
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { fileURLToPath, URL } from 'node:url';
import { _electron as electron } from '@playwright/test';
import { createGuestDemoNetwork } from './guest-demo-network.mjs';
import { startGuestStand } from './guest-stand.ts';
import { stopApp } from './stop-app.ts';

const network = await createGuestDemoNetwork();
let stand;
let app;
try {
  stand = await startGuestStand({ frontRelay: network.frontRelay, hostedGuest: { root: fileURLToPath(new URL('../out/guest', import.meta.url)), origin: network.webOrigin } });
  assert.equal(stand.electronEnv.PARLEY_REMOTE_DEV_LOOPBACK, undefined);
  assert.equal(stand.electronEnv.NODE_EXTRA_CA_CERTS, undefined);
  const pids = async () => Promise.all(['host/host.pid', 'remote/bridge.pid'].map(file => readFile(`${stand.home}/${file}`, 'utf8')));
  const before = await pids();
  app = await electron.launch({ args: [fileURLToPath(new URL('../out/main/index.js', import.meta.url))], env: stand.electronEnv });
  const window = await app.firstWindow();
  await window.getByTestId('landing').or(window.getByTestId('app-shell')).waitFor({ timeout: 30_000 });
  const works = await window.evaluate(() => globalThis.parley.call('works.list', {}));
  assert.equal(works.entries.length, 1);
  assert.equal(works.entries[0].map.work.id, stand.workId);
  const state = await window.evaluate(() => globalThis.parley.remote.call('state', {}));
  assert.equal(state.enabled, true);
  assert.equal(state.status.relay, 'connected');
  assert.equal(state.status.relayUrl, stand.relay);
  assert.deepEqual(await pids(), before);
  process.stdout.write('Desktop saw the synthetic Workspace and existing WSS Bridge; Host/Bridge pids unchanged.\n');
} finally {
  try { await stopApp(app ?? null); } finally {
    try { await stand?.close(); } finally { await network.close(); }
  }
}
