import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { loadConfig } from '../src/main.js';
import { createRelay, type RelayOptions } from '../src/server.js';
import { Store } from '../src/store.js';

describe('guest configuration', () => {
  it('defaults to off and keeps explicit off closed despite stale origins and root', () => {
    expect(loadConfig({}, []).guest).toBeUndefined();
    expect(loadConfig({ RELAY_GUEST_MODE: 'off', RELAY_GUEST_ORIGINS: '*', RELAY_GUEST_ROOT: '/missing' }, []).guest).toBeUndefined();
  });
  it('loads external origins in order and hosted root relative to the entrypoint', () => {
    const origins = 'https://relay.example.test:8443,https://guest.example.test';
    expect(loadConfig({ RELAY_GUEST_MODE: 'external', RELAY_GUEST_ORIGINS: origins }, []).guest).toEqual({ mode: 'external', origins: origins.split(',') });
    expect(loadConfig({ RELAY_GUEST_MODE: 'hosted', RELAY_GUEST_ORIGINS: origins }, []).guest).toEqual({ mode: 'hosted', origins: origins.split(','), root: fileURLToPath(new URL('../guest/', new URL('../src/main.ts', import.meta.url))) });
    expect(loadConfig({ RELAY_GUEST_MODE: 'hosted', RELAY_GUEST_ORIGINS: origins, RELAY_GUEST_ROOT: '/synthetic/guest' }, []).guest).toMatchObject({ root: '/synthetic/guest' });
  });
  it.each(['', 'on', 'HOSTED', ' external '])('rejects invalid mode %j', mode => {
    expect(() => loadConfig({ RELAY_GUEST_MODE: mode }, [])).toThrow(/RELAY_GUEST_MODE/);
  });
  it.each([undefined, '', '*', 'https://*.example.test', 'https://guest;example.test', "https://guest'example.test", 'https://-guest.example.test', 'https://guest_.example.test', 'http://guest.example.test', 'https://user:password@guest.example.test', 'https://guest.example.test/', 'https://guest.example.test/path', 'https://guest.example.test?x=1', 'https://guest.example.test#fragment', 'https://GUEST.example.test', 'https://guest.example.test:443', 'https://guest.example.test,', ' https://guest.example.test'])('rejects noncanonical origins %j without echoing input', origins => {
    for (const mode of ['external', 'hosted']) {
      expect(() => loadConfig({ RELAY_GUEST_MODE: mode, RELAY_GUEST_ORIGINS: origins }, [])).toThrow('RELAY_GUEST_ORIGINS is invalid');
    }
  });
  it.each([
    { mode: 'external', origins: [] },
    { mode: 'external', origins: ['*'] },
    { mode: 'off', origins: ['https://guest.example.test'] },
    { mode: 'hosted', origins: ['https://guest.example.test'], root: '' },
  ])('validates programmatic options before creating a running Relay: %j', guest => {
    expect(() => {
      const relay = createRelay({ store: new Store(null), guest: guest as NonNullable<RelayOptions['guest']> });
      void relay.close();
    }).toThrow();
  });
});
