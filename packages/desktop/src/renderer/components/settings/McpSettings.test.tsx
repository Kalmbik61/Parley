import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import type { McpDiscoveryRow, McpRegistryEntry } from '@parley/protocol';
import { createFakeBridge } from '../../test-utils/fake-bridge.js';
import { useUiStore } from '../../store/ui.js';
import { McpSettings } from './McpSettings.js';

afterEach(() => { cleanup(); useUiStore.setState({ mcpMoveBackups: [] }); });

const source = { provider: 'claude', file: '/fixture/.claude.json', name: 'fixture' };
const transport = { kind: 'stdio', command: '/fixture/server', args: [], env: {} } as const;
const backupId = '1234567890123-01234567-0123-0123-0123-0123456789ab';
const row: McpDiscoveryRow = {
  title: source.name, fingerprint: 'f'.repeat(64), transport: { ...transport, args: [] }, inRegistry: null,
  sources: [{
    ...source, transport: { ...transport, args: [] }, fingerprint: 'f'.repeat(64), scope: 'user',
    auth: 'none', envKeys: ['GITHUB_TOKEN'], headerKeys: [],
  }],
};
const checked = { status: 'ok', id: 'fixture', tools: 1, resources: 0, prompts: 0 } as const;

const entry: McpRegistryEntry = {
  id: 'fixture', title: 'Existing fixture', transport: { kind: 'stdio', command: '/fixture/server', args: [], env: { TOKEN: 'set' } },
  auth: 'none', enabled: true, scope: 'session', projects: [], policy: 'ask', sampling: 'ask', timeoutSec: 600, check: null,
};

function setup(rows = [row], records: McpRegistryEntry[] = []) {
  const bridge = createFakeBridge();
  bridge.setHandler('mcp.discover', () => ({ rows, diagnostics: [] }));
  bridge.setHandler('mcp.list', () => ({ records }));
  bridge.setHandler('providers.list', () => ({ providers: [
    { id: 'claude', label: 'Claude Code', available: true, family: 'claude' },
    { id: 'glm', label: 'GLM', available: true, family: 'claude' },
    { id: 'codex', label: 'Codex', available: true, family: 'codex' },
  ] }));
  const save = vi.fn(async () => {});
  const renderSettings = () => render(
    <McpSettings bridge={bridge} samplingProvider="claude" saveSamplingProvider={save} />,
  );
  return { bridge, save, renderSettings };
}

describe('Settings → MCP', () => {
  it('переносит выбранный источник и возвращает его с выданным backupId', async () => {
    const { bridge, renderSettings } = setup();
    bridge.setHandler('mcp.move', () => {
      bridge.setHandler('mcp.discover', () => ({ rows: [], diagnostics: [] }));
      bridge.setHandler('mcp.list', () => ({ records: [{ ...entry, check: checked }] }));
      return { ...checked, backupId };
    });
    bridge.setHandler('mcp.return', () => {
      bridge.setHandler('mcp.discover', () => ({ rows: [{ ...row, inRegistry: { id: 'fixture' } }], diagnostics: [] }));
      return { restored: true };
    });
    renderSettings();

    expect(await screen.findByText(source.file)).toBeTruthy();
    fireEvent.click(screen.getByRole('checkbox', { name: /fixture/ }));
    fireEvent.click(screen.getByRole('button', { name: 'Move to Parley' }));
    expect(await screen.findByText('1 tool')).toBeTruthy();
    expect(bridge.calls).toContainEqual({ method: 'mcp.move', params: { source } });
    fireEvent.click(screen.getByRole('button', { name: 'Return to provider' }));
    expect(await screen.findByText('Already in Parley')).toBeTruthy();
    expect(bridge.calls).toContainEqual({ method: 'mcp.return', params: { source, backupId } });
  });

  it('копирует не перемещаемую запись и предупреждает о двух копиях', async () => {
    const { bridge, renderSettings } = setup([{ ...row, sources: [{ ...row.sources[0]!, launchDisable: false }] }]);
    bridge.setHandler('mcp.import', () => checked);
    renderSettings();

    fireEvent.click(await screen.findByRole('checkbox', { name: /fixture/ }));
    expect(screen.getByText(/Both copies may run/)).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Copy to Parley' }));
    await waitFor(() => expect(bridge.calls).toContainEqual({ method: 'mcp.import', params: { source } }));
    expect(bridge.calls.some(({ method }) => method === 'mcp.move')).toBe(false);
  });

  it('не показывает текст ошибки, если сервер отразил секрет', async () => {
    const { bridge, renderSettings } = setup();
    bridge.setHandler('mcp.move', () => { throw new Error('fixture-secret-should-not-appear'); });
    renderSettings();

    fireEvent.click(await screen.findByRole('checkbox', { name: /fixture/ }));
    fireEvent.click(screen.getByRole('button', { name: 'Move to Parley' }));
    expect(await screen.findByRole('alert')).toBeTruthy();
    expect(document.body.textContent).not.toContain('fixture-secret-should-not-appear');
    expect((screen.getByRole('checkbox', { name: /fixture/ }) as HTMLInputElement).checked).toBe(true);
  });

  it('сохраняет выбор провайдера для sampling и показывает недоступный Codex', async () => {
    const { save, renderSettings } = setup();
    renderSettings();

    const select = screen.getByRole('combobox', { name: 'Sampling provider' });
    const codex = await screen.findByRole('option', { name: 'Codex' });
    expect((codex as HTMLOptionElement).disabled).toBe(true);
    expect(screen.getByText(/Codex cannot run sampling/)).toBeTruthy();
    fireEvent.change(select, { target: { value: 'glm' } });
    expect(save).toHaveBeenCalledWith('glm');
  });
});

describe('запись MCP', () => {
  it('добавляет сервер вручную и отправляет секрет из поля пароля только при сохранении', async () => {
    const { bridge, renderSettings } = setup([]);
    bridge.setHandler('mcp.save', () => checked);
    renderSettings();
    fireEvent.click(await screen.findByRole('button', { name: 'Add server' }));
    fireEvent.change(screen.getByLabelText('Server ID'), { target: { value: 'fixture' } });
    fireEvent.change(screen.getByLabelText('Name', { exact: true }), { target: { value: 'Manual fixture' } });
    fireEvent.change(screen.getByLabelText('Transport', { exact: true }), { target: { value: 'http' } });
    fireEvent.change(screen.getByLabelText('Server URL'), { target: { value: 'https://mcp.example.invalid/' } });
    fireEvent.click(screen.getByRole('button', { name: 'Add secret' }));
    fireEvent.change(screen.getByLabelText('Key'), { target: { value: 'Authorization' } });
    const input = screen.getByLabelText('Secret', { exact: true });
    expect(input.getAttribute('type')).toBe('password');
    fireEvent.change(input, { target: { value: 'fixture-written-secret' } });
    expect(bridge.calls.some(({ method }) => method === 'mcp.save')).toBe(false);
    fireEvent.click(screen.getByRole('button', { name: 'Save server' }));
    await waitFor(() => expect(bridge.calls).toContainEqual({
      method: 'mcp.save', params: { create: true, record: {
        id: 'fixture', title: 'Manual fixture',
        transport: { kind: 'http', url: 'https://mcp.example.invalid/', headers: { Authorization: 'fixture-written-secret' } },
        auth: 'none', scope: 'shared', projects: [], policy: 'ask', sampling: 'ask', timeoutSec: 600,
      } },
    }));
    await waitFor(() => expect(screen.queryByLabelText('Secret', { exact: true })).toBeNull());
    expect(document.body.textContent).not.toContain('fixture-written-secret');
  });

  it('вариант «спрашивать, кроме перечисленных» сохраняет { allow, others: "ask" } и показывается при открытии записи', async () => {
    const { bridge, renderSettings } = setup([], [entry]);
    bridge.setHandler('mcp.save', () => checked);
    renderSettings();
    fireEvent.click(await screen.findByRole('button', { name: 'Edit' }));
    expect(screen.queryByLabelText('Allowed tools, one per line')).toBeNull();
    fireEvent.change(screen.getByLabelText('Tool policy'), { target: { value: 'list-ask' } });
    fireEvent.change(screen.getByLabelText('Allowed tools, one per line'), { target: { value: 'a\nb' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save server' }));
    await waitFor(() => expect(bridge.calls).toContainEqual({
      method: 'mcp.save',
      params: { create: false, record: expect.objectContaining({ id: 'fixture', policy: { allow: ['a', 'b'], others: 'ask' } }) },
    }));
  });

  it('открывает запись с others: "ask" в варианте «спрашивать, кроме перечисленных» и сохраняет список как есть', async () => {
    const { bridge, renderSettings } = setup([], [{ ...entry, policy: { allow: ['a'], others: 'ask' } }]);
    bridge.setHandler('mcp.save', () => checked);
    renderSettings();
    fireEvent.click(await screen.findByRole('button', { name: 'Edit' }));
    expect((screen.getByLabelText('Tool policy') as HTMLSelectElement).value).toBe('list-ask');
    expect((screen.getByLabelText('Allowed tools, one per line') as HTMLTextAreaElement).value).toBe('a');
    fireEvent.click(screen.getByRole('button', { name: 'Save server' }));
    await waitFor(() => expect(bridge.calls).toContainEqual({
      method: 'mcp.save',
      params: { create: false, record: expect.objectContaining({ policy: { allow: ['a'], others: 'ask' } }) },
    }));
  });

  it('открывает список без others как «разрешать по списку»', async () => {
    const { renderSettings } = setup([], [{ ...entry, policy: { allow: ['a'] } }]);
    renderSettings();
    fireEvent.click(await screen.findByRole('button', { name: 'Edit' }));
    expect((screen.getByLabelText('Tool policy') as HTMLSelectElement).value).toBe('list');
  });

  it('не заполняет сохранённый секрет и отправляет пустую строку для сохранения прежнего', async () => {
    const { bridge, renderSettings } = setup([], [entry]);
    bridge.setHandler('mcp.save', () => checked);
    renderSettings();
    fireEvent.click(await screen.findByRole('button', { name: 'Edit' }));
    expect((screen.getByLabelText('Secret', { exact: true }) as HTMLInputElement).value).toBe('');
    fireEvent.click(screen.getByRole('button', { name: 'Save server' }));
    await waitFor(() => expect(bridge.calls).toContainEqual({
      method: 'mcp.save',
      params: { create: false, record: expect.objectContaining({ id: 'fixture', transport: { ...entry.transport, env: { TOKEN: '' } } }) },
    }));
  });

  it('проверяет по id, отключает и удаляет запись после подтверждения', async () => {
    const { bridge, renderSettings } = setup([], [entry]);
    bridge.setHandler('mcp.probe', () => ({ status: 'ok', tools: 1, resources: 0, prompts: 0 }));
    bridge.setHandler('mcp.setEnabled', () => {
      bridge.setHandler('mcp.list', () => ({ records: [{ ...entry, enabled: false }] }));
      return { ok: true };
    });
    bridge.setHandler('mcp.remove', () => {
      bridge.setHandler('mcp.list', () => ({ records: [] }));
      return { ok: true };
    });
    renderSettings();
    fireEvent.click(await screen.findByRole('button', { name: 'Check' }));
    await waitFor(() => expect(bridge.calls).toContainEqual({ method: 'mcp.probe', params: { id: 'fixture' } }));
    await waitFor(() => expect((screen.getByRole('button', { name: 'Disable' }) as HTMLButtonElement).disabled).toBe(false));
    fireEvent.click(screen.getByRole('button', { name: 'Disable' }));
    await screen.findByRole('button', { name: 'Enable' });
    expect(bridge.calls).toContainEqual({ method: 'mcp.setEnabled', params: { id: 'fixture', enabled: false } });
    fireEvent.click(screen.getByRole('button', { name: 'Delete' }));
    expect(bridge.calls.some(({ method }) => method === 'mcp.remove')).toBe(false);
    fireEvent.click(screen.getAllByRole('button', { name: 'Delete' }).at(-1)!);
    await screen.findByText('No MCP servers in Parley.');
    expect(bridge.calls).toContainEqual({ method: 'mcp.remove', params: { id: 'fixture' } });
  });

  it('открывает URL авторизации для OAuth-записи', async () => {
    const { bridge, renderSettings } = setup([], [{
      ...entry, auth: 'oauth', transport: { kind: 'http', url: 'https://mcp.example.invalid/', headers: {} },
    }]);
    bridge.setHandler('mcp.signIn', () => ({ authorizationUrl: 'https://auth.example.invalid/' }));
    const open = vi.spyOn(bridge.app, 'openExternal');
    renderSettings();
    fireEvent.click(await screen.findByRole('button', { name: 'Sign in' }));
    await waitFor(() => expect(open).toHaveBeenCalledWith('https://auth.example.invalid/'));
  });
});
