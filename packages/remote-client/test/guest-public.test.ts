import { expect, it } from 'vitest';
import { readFileSync } from 'node:fs';

it('exposes an isolated guest entry without the phone administration API', async () => {
  const manifest = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'));
  expect(manifest.exports['./guest']).toEqual({ types: './dist/guest.d.ts', default: './dist/guest.js' });
  const guest = await import('../src/guest.js');
  expect(guest.connectGuest).toBeTypeOf('function');
  expect(guest.consumeGuestInvitation).toBeTypeOf('function');
  expect(guest.createGuestKeyStore).toBeTypeOf('function');
  expect(guest.createGuestAttachments).toBeTypeOf('function');
  expect(guest).not.toHaveProperty('createClient');
  expect(guest).not.toHaveProperty('pair');
});
