import { describe, expect, it, vi } from 'vitest';
import type { IpcMain, Net } from 'electron';
import { ControlCallError } from '../remote-control.js';
import { createAppRelaySetup, fakeSshModulePath, registerRelaySetupIpc } from './ipc.js';
import * as setup from './service.js';
import type { RelaySetupDeps, RelaySetupService } from './service.js';

it('the Electron transport passes guest headers to the service', async () => {
  let captured: RelaySetupDeps | undefined;
  const create = vi.spyOn(setup, 'createRelaySetup').mockImplementation((deps) => {
    captured = deps;
    return { call: vi.fn(), dispose: () => undefined } as unknown as RelaySetupService;
  });
  try {
    const headers = new Headers({ 'X-Parley-Guest-Mode': 'hosted', 'X-Parley-Guest-Protocol': '1', 'X-Parley-Guest-Client': '1' });
    const fetch = vi.fn(async () => new Response('{"ok":true}', { status: 200, headers }));
    createAppRelaySetup({ remoteDir: '/tmp/parley-guest-setup-synthetic', configureBridge: async () => undefined, emit: () => undefined, net: { fetch: fetch as unknown as Net['fetch'] } });
    const result = await captured!.health('https://relay.example.com/v1/health');
    expect(result.status).toBe(200);
    expect(result.headers?.get('X-Parley-Guest-Mode')).toBe('hosted');
    expect(result.headers?.get('X-Parley-Guest-Protocol')).toBe('1');
    expect(result.headers?.get('X-Parley-Guest-Client')).toBe('1');
    expect(fetch).toHaveBeenCalledWith('https://relay.example.com/v1/health', undefined);
    await captured!.health('https://relay.example.com/', { credentials: 'omit', redirect: 'manual' });
    expect(fetch).toHaveBeenCalledWith('https://relay.example.com/', { credentials: 'omit', redirect: 'manual', signal: expect.any(AbortSignal) });
  } finally {
    create.mockRestore();
  }
});

function register(service: RelaySetupService) {
  let handler: ((event: unknown, ...args: unknown[]) => Promise<unknown>) | undefined;
  const ipcMain = { handle: (_channel: string, h: typeof handler) => void (handler = h) } as unknown as IpcMain;
  registerRelaySetupIpc(ipcMain, service);
  return (...args: unknown[]) => handler!({}, ...args);
}

describe('relay-setup:call', () => {
  it('accepts only the known methods', async () => {
    const call = vi.fn(async () => null);
    const invoke = register({ call, dispose: () => undefined } as unknown as RelaySetupService);
    await expect(invoke('exec', {})).rejects.toThrow(/unknown relay setup method/);
    await expect(invoke('shell', { command: 'id' })).rejects.toThrow();
    expect(call).not.toHaveBeenCalled();
    await invoke('cancel', {});
    expect(call).toHaveBeenCalledWith('cancel', {});
    await invoke('state', {});
    await invoke('dismiss', {});
    expect(call).toHaveBeenCalledWith('state', {});
    expect(call).toHaveBeenCalledWith('dismiss', {});
  });

  it('an unexpected error never carries its text (and so no secret) to the window', async () => {
    const call = vi.fn(async () => {
      throw new Error('boom hunter2');
    });
    const invoke = register({ call, dispose: () => undefined } as unknown as RelaySetupService);
    const error = await invoke('begin', {}).catch((e: Error) => e);
    expect((error as Error).message).not.toContain('hunter2');
    expect((error as Error).message).toContain('setup_failed');
  });

  it('keeps the code of a refusal', async () => {
    const call = vi.fn(async () => {
      throw new ControlCallError('bad_input', 'Enter a port');
    });
    const invoke = register({ call, dispose: () => undefined } as unknown as RelaySetupService);
    expect(((await invoke('begin', {}).catch((e: Error) => e)) as Error).message).toContain('bad_input');
  });
});

describe('the scripted SSH seam of the e2e', () => {
  it('is read only from an unpackaged build and only as an absolute path', () => {
    const env = { PARLEY_RELAY_SETUP_FAKE_SSH: '/tmp/fake.mjs' };
    expect(fakeSshModulePath(env, false)).toBe('/tmp/fake.mjs');
    // A packaged app never looks at the variable.
    expect(fakeSshModulePath(env, true)).toBeNull();
    expect(fakeSshModulePath({}, false)).toBeNull();
    expect(fakeSshModulePath({ PARLEY_RELAY_SETUP_FAKE_SSH: '' }, false)).toBeNull();
    expect(fakeSshModulePath({ PARLEY_RELAY_SETUP_FAKE_SSH: 'relative/fake.mjs' }, false)).toBeNull();
  });
});
