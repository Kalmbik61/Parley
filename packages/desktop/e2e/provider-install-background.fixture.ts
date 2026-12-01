import type { ElectronApplication, Page } from '@playwright/test';
import type { Result } from '@parley/protocol';

export async function fixtureCall<T>(page: Page, method: string, params: unknown = {}): Promise<T> {
  return page.evaluate(({ method, params }) =>
    (globalThis as unknown as { parley: { call(method: string, params: unknown): Promise<T> } }).parley.call(method, params),
  { method, params });
}

/** Replaces RPCs in this isolated Electron process. No install command can reach a host. */
export async function installBackgroundFixture(app: ElectronApplication, config: unknown): Promise<void> {
  await app.evaluate(({ ipcMain, BrowserWindow }, config) => {
    type Phase = 'downloading' | 'installing' | 'verifying' | 'succeeded' | 'failed';
    const providers: Array<{
      id: string; label: string; family: 'claude' | 'codex'; available: boolean; needs: 'cli' | null;
      version: string | null; installActivity?: { phase: Phase };
    }> = [
      { id: 'claude', label: 'Claude Code', family: 'claude', available: false, needs: 'cli', version: null },
      { id: 'codex', label: 'Codex', family: 'codex', available: false, needs: 'cli', version: null },
    ];
    const pending = new Map<string, (value: Result<'providers.install'>) => void>();
    const attempts: string[] = [];
    const changed = (): void => {
      for (const win of BrowserWindow.getAllWindows()) {
        win.webContents.send('host:event', { event: 'providers.changed', data: {} });
      }
    };
    ipcMain.removeHandler('host:call');
    ipcMain.handle('host:call', (_event, method: string, params: { provider?: string; phase?: Phase }) => {
      if (method === 'providers.list') return { providers };
      if (method === 'settings.get') return config;
      if (method === 'providers.check') return { check: null };
      if (method === 'fixture.attempts') return attempts;
      const provider = providers.find((entry) => entry.id === params.provider);
      if (provider === undefined) throw new Error(`Unexpected fixture RPC: ${method}`);
      if (method === 'fixture.phase') {
        provider.installActivity = { phase: params.phase! };
        const ok = params.phase === 'succeeded';
        if (ok || params.phase === 'failed') {
          provider.available = ok;
          provider.needs = ok ? null : 'cli';
          provider.version = ok ? '1.0.0' : null;
          pending.get(provider.id)?.({ state: 'done', ok, version: provider.version, output: '', ...(ok ? {} : { error: 'Fixture install failed' }) });
          pending.delete(provider.id);
        }
        changed();
        return {};
      }
      if (method === 'providers.install') {
        attempts.push(provider.id);
        if (pending.has(provider.id)) return { state: 'busy' };
        provider.installActivity = { phase: 'downloading' };
        const result = new Promise<Result<'providers.install'>>((resolve) => pending.set(provider.id, resolve));
        changed();
        return result;
      }
      throw new Error(`Unexpected fixture RPC: ${method}`);
    });
    changed();
  }, config);
}
