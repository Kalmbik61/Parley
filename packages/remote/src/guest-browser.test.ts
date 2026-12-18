import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { expect, it } from 'vitest';
import { startBridge } from './bridge.js';

it('starts and removes the private browser socket with the real Bridge', async () => {
  const home = mkdtempSync(path.join(tmpdir(), 'gb-'));
  const bridge = await startBridge({ home });
  try {
    expect(existsSync(path.join(home, 'remote', 'guest.sock'))).toBe(true);
    expect(existsSync(path.join(home, 'remote', 'guest.token'))).toBe(true);
  } finally {
    await bridge.stop();
    expect(existsSync(path.join(home, 'remote', 'guest.sock'))).toBe(false);
    expect(existsSync(path.join(home, 'remote', 'guest.token'))).toBe(false);
    rmSync(home, { recursive: true, force: true });
  }
});
