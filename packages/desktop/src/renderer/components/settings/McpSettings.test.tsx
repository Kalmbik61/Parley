import { useState } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import type { McpDiscoveryRow, McpRegistryEntry } from '@parley/protocol';
import { preferencesStrings } from '../../../shared/catalogs/preferences.js';
import { createFakeBridge } from '../../test-utils/fake-bridge.js';
import { useProvidersStore } from '../../store/providers.js';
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
  useProvidersStore.setState({ providers: ['claude', 'kimi', 'grok'].map((id) => ({ id, label: id, available: true, version: null, limits: null, grokAuth: id === 'grok' ? { signedIn: true, signingIn: false } : undefined })) });
  function Harness() {
    const [footer, setFooter] = useState<HTMLDivElement | null>(null);
    return <><McpSettings bridge={bridge} samplingProvider="claude" footer={footer} onFooterModeChange={() => {}} /><div data-testid="footer" ref={setFooter} /></>;
  }
  const renderSettings = () => render(
    <Harness />,
  );
  return { bridge, renderSettings };
}

async function menu(name: string) {
  fireEvent.keyDown(await screen.findByRole('button', { name: /More actions/ }), { key: 'ArrowDown' });
  fireEvent.click(await screen.findByRole('menuitem', { name }));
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

    await screen.findByRole('checkbox', { name: /fixture/ });
    fireEvent.click(screen.getByRole('checkbox', { name: /fixture/ }));
    fireEvent.click(screen.getByRole('button', { name: 'Move to Parley' }));
    expect(await screen.findByText(/1 tool/)).toBeTruthy();
    expect(bridge.calls).toContainEqual({ method: 'mcp.move', params: { source } });
    await menu('Return to Claude Code');
    expect(await screen.findByText('In Parley')).toBeTruthy();
    expect(bridge.calls).toContainEqual({ method: 'mcp.return', params: { source, backupId } });
  });

  it('Grok can be copied but disables Move', async () => {
    const { bridge, renderSettings } = setup([{ ...row, sources: [{ ...row.sources[0]!, provider: 'grok', launchDisable: false }] }]);
    bridge.setHandler('mcp.import', () => checked);
    renderSettings();

    fireEvent.click(await screen.findByRole('checkbox', { name: /fixture/ }));
    expect((screen.getByRole('button', { name: 'Move to Parley' }) as HTMLButtonElement).disabled).toBe(true);
    expect(screen.getByText(/Grok/)).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Copy to Parley' }));
    await waitFor(() => expect(bridge.calls).toContainEqual({ method: 'mcp.import', params: { source: { ...source, provider: 'grok' } } }));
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
    expect(screen.getByRole('checkbox', { name: /fixture/ }).getAttribute('aria-checked')).toBe('false');
  });

  it('hides disconnected providers and the sampling picker', async () => {
    const { renderSettings } = setup();
    useProvidersStore.setState({ providers: [] });
    renderSettings();
    await screen.findByText('No MCP servers found in connected providers.');
    expect(screen.queryByRole('checkbox')).toBeNull();
    expect(screen.queryByLabelText('Sampling provider')).toBeNull();
  });

  it('копирует каждый выбранный источник одного сервера и очищает кнопки', async () => {
    const duplicate = { ...row, sources: [row.sources[0]!, { ...row.sources[0]!, provider: 'kimi', file: '/fixture/mcp.json' }] };
    const { bridge, renderSettings } = setup([duplicate]);
    let finish!: () => void;
    bridge.setHandler('mcp.import', ({ source }) => source.provider === 'claude' ? checked : new Promise((resolve) => { finish = () => resolve({ id: checked.id, status: 'existing' }); }));
    renderSettings();
    await screen.findAllByRole('checkbox');
    expect(screen.queryByRole('button', { name: 'Copy to Parley' })).toBeNull();
    for (const box of screen.getAllByRole('checkbox')) fireEvent.click(box);
    expect(screen.getByText(/same server is added once/)).toBeTruthy();
    expect(screen.getByTestId('footer').contains(screen.getByRole('button', { name: 'Copy to Parley' }))).toBe(true);
    fireEvent.click(screen.getByRole('button', { name: 'Copy to Parley' }));
    await screen.findByText('Adding 2 of 2…');
    finish();
    await screen.findByText('1 copied to Parley');
    expect(bridge.calls.filter(({ method }) => method === 'mcp.import')).toHaveLength(2);
    expect(screen.queryByRole('button', { name: 'Copy to Parley' })).toBeNull();
  });

  it('continues after a failure, unticks it and hides host errors', async () => {
    const second = { ...row, title: 'second', fingerprint: 'b'.repeat(64), sources: [{ ...row.sources[0]!, name: 'second' }] };
    const { bridge, renderSettings } = setup([row, second]);
    bridge.setHandler('mcp.import', ({ source }) => {
      if (source.name === 'fixture') throw { code: 'conflict', message: 'synthetic-secret-error', data: { reason: 'different-values' } };
      return { ...checked, id: 'second' };
    });
    renderSettings();
    await screen.findAllByRole('checkbox');
    for (const box of screen.getAllByRole('checkbox')) fireEvent.click(box);
    fireEvent.click(screen.getByRole('button', { name: 'Copy to Parley' }));
    await screen.findByText('1 copied to Parley · 1 not added');
    expect(screen.getByText('Parley already has this server with other keys.')).toBeTruthy();
    expect(document.body.textContent).not.toContain('synthetic-secret-error');
    expect(bridge.calls.filter(({ method }) => method === 'mcp.import')).toHaveLength(2);
    expect(screen.getByRole('checkbox', { name: /fixture/ }).getAttribute('aria-checked')).toBe('false');
  });

});

describe('MCP transfer edge cases', () => {
  const duplicate = { ...row, sources: [row.sources[0]!, { ...row.sources[0]!, provider: 'kimi', file: '/fixture/mcp.json' }] };
  it('tries the next ticked source when the first copy fails', async () => {
    const { bridge, renderSettings } = setup([duplicate]);
    bridge.setHandler('mcp.import', ({ source }) => { if (source.provider === 'claude') throw new Error('synthetic-error'); return checked; });
    renderSettings();
    await screen.findAllByRole('checkbox');
    for (const box of screen.getAllByRole('checkbox')) fireEvent.click(box);
    fireEvent.click(screen.getByRole('button', { name: 'Copy to Parley' }));
    await screen.findByText('1 copied to Parley');
    expect(bridge.calls.filter(({ method }) => method === 'mcp.import')).toHaveLength(2);
    expect(screen.queryByRole('alert')).toBeNull();
  });

  it('сохраняет отказ different-values у второго источника после успешного копирования первого', async () => {
    const { bridge, renderSettings } = setup([duplicate]);
    bridge.setHandler('mcp.import', ({ source }) => {
      if (source.provider === 'kimi') throw { code: 'conflict', message: 'synthetic-token-must-stay-hidden', data: { reason: 'different-values' } };
      return checked;
    });
    renderSettings();
    await screen.findAllByRole('checkbox');
    for (const box of screen.getAllByRole('checkbox')) fireEvent.click(box);
    fireEvent.click(screen.getByRole('button', { name: 'Copy to Parley' }));
    await screen.findByText('1 copied to Parley · 1 not added');
    expect(bridge.calls.filter(({ method }) => method === 'mcp.import')).toHaveLength(2);
    expect(screen.getByRole('alert').textContent).toBe('Parley already has this server with other keys.');
    expect(document.body.innerHTML).not.toContain('synthetic-token-must-stay-hidden');
  });

  it('при отказе переноса итог говорит not moved на обоих языках', async () => {
    const { bridge, renderSettings } = setup();
    bridge.setHandler('mcp.move', () => { throw new Error('synthetic failure'); });
    renderSettings();
    fireEvent.click(await screen.findByRole('checkbox'));
    fireEvent.click(screen.getByRole('button', { name: 'Move to Parley' }));
    await screen.findByText('0 moved to Parley · 1 not moved');
    expect(preferencesStrings.ru.mcpSettings.transferResult('move', 0, 1)).toContain('не перенесено: 1');
  });

  it('moves every ticked source and remembers both backups for one record', async () => {
    const { bridge, renderSettings } = setup([duplicate]);
    bridge.setHandler('mcp.move', ({ source }) => ({ ...checked, status: source.provider === 'claude' ? 'ok' : 'existing', backupId: source.provider === 'claude' ? backupId : 'second-synthetic-backup' }));
    renderSettings();
    await screen.findAllByRole('checkbox');
    for (const box of screen.getAllByRole('checkbox')) fireEvent.click(box);
    fireEvent.click(screen.getByRole('button', { name: 'Move to Parley' }));
    await screen.findByText('1 moved to Parley');
    expect(bridge.calls.filter(({ method }) => method === 'mcp.move')).toHaveLength(2);
    expect(useUiStore.getState().mcpMoveBackups).toMatchObject([{ id: 'fixture', source: { provider: 'kimi' } }, { id: 'fixture', source: { provider: 'claude' }, backupId }]);
  });

  it('keeps secret arguments and URL queries out of list text and tooltips', async () => {
    const command = { ...transport, command: 'npx', args: ['-y', '@example/server', '--token', 'synthetic-arg-secret'] };
    const remote = { kind: 'http' as const, url: 'https://example.invalid/mcp?token=synthetic-query-secret', headers: {} };
    const rows = [{ ...row, transport: command, sources: [{ ...row.sources[0]!, transport: command }] }, { ...row, fingerprint: 'b'.repeat(64), transport: remote, sources: [{ ...row.sources[0]!, name: 'remote', transport: remote }] }];
    const { renderSettings } = setup(rows);
    renderSettings();
    await screen.findAllByRole('checkbox');
    expect(screen.getByText('npx @example/server').getAttribute('title')).toBe('npx @example/server');
    expect(document.body.innerHTML).not.toContain('synthetic-arg-secret');
    expect(document.body.innerHTML).not.toContain('synthetic-query-secret');
  });

  it('select all skips names taken by a different connection in Parley', async () => {
    const { renderSettings } = setup([row, { ...row, fingerprint: 'b'.repeat(64), sources: [{ ...row.sources[0]!, name: 'other' }] }], [{ ...entry, title: 'fixture' }]);
    renderSettings();
    await screen.findAllByRole('checkbox');
    expect(screen.getByText('Same name, different connection')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Select all' }));
    expect(screen.getByRole('checkbox', { name: /fixture/ }).getAttribute('aria-checked')).toBe('false');
    expect(screen.getByRole('checkbox', { name: /other/ }).getAttribute('aria-checked')).toBe('true');
  });

  it('can close during transfer without cancelling the provider operation', async () => {
    const { bridge, renderSettings } = setup();
    let finish!: () => void;
    bridge.setHandler('mcp.import', () => new Promise((resolve) => { finish = () => resolve(checked); }));
    const view = renderSettings();
    fireEvent.click(await screen.findByRole('checkbox'));
    fireEvent.click(screen.getByRole('button', { name: 'Copy to Parley' }));
    view.unmount();
    finish();
    await waitFor(() => expect(bridge.calls.filter(({ method }) => method === 'mcp.list')).toHaveLength(2));
  });
});

describe('запись MCP', () => {
  it('добавляет сервер вручную и отправляет секрет из поля пароля только при сохранении', async () => {
    const { bridge, renderSettings } = setup([]);
    bridge.setHandler('mcp.save', () => checked);
    renderSettings();
    fireEvent.click(await screen.findByRole('button', { name: 'Add manually' }));
    fireEvent.change(screen.getByLabelText('Name', { exact: true }), { target: { value: 'Manual fixture' } });
    fireEvent.change(screen.getByLabelText('Connection', { exact: true }), { target: { value: 'http' } });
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
        id: 'manual-fixture', title: 'Manual fixture',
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
    await menu('Edit');
    expect(screen.queryByLabelText('Allowed tools, one per line')).toBeNull();
    fireEvent.change(screen.getByLabelText('Before a tool runs'), { target: { value: 'list-ask' } });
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
    await menu('Edit');
    expect((screen.getByLabelText('Before a tool runs') as HTMLSelectElement).value).toBe('list-ask');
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
    await menu('Edit');
    expect((screen.getByLabelText('Before a tool runs') as HTMLSelectElement).value).toBe('list');
  });

  it('не заполняет сохранённый секрет и отправляет пустую строку для сохранения прежнего', async () => {
    const { bridge, renderSettings } = setup([], [entry]);
    bridge.setHandler('mcp.save', () => checked);
    renderSettings();
    await menu('Edit');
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
    await menu('Check connection');
    await waitFor(() => expect(bridge.calls).toContainEqual({ method: 'mcp.probe', params: { id: 'fixture' } }));
    await waitFor(() => expect((screen.getByRole('switch') as HTMLButtonElement).disabled).toBe(false));
    fireEvent.click(screen.getByRole('switch'));
    await waitFor(() => expect(screen.getByRole('switch').getAttribute('aria-checked')).toBe('false'));
    expect(bridge.calls).toContainEqual({ method: 'mcp.setEnabled', params: { id: 'fixture', enabled: false } });
    await menu('Delete from Parley');
    expect(bridge.calls.some(({ method }) => method === 'mcp.remove')).toBe(false);
    fireEvent.click(screen.getAllByRole('button', { name: 'Delete from Parley' }).at(-1)!);
    await screen.findByText('No MCP servers in Parley.');
    expect(bridge.calls).toContainEqual({ method: 'mcp.remove', params: { id: 'fixture' } });
  });

  it('открывает URL авторизации для OAuth-записи', async () => {
    const { bridge, renderSettings } = setup([], [{
      ...entry, check: { status: 'auth-required' }, auth: 'oauth', transport: { kind: 'http', url: 'https://mcp.example.invalid/', headers: {} },
    }]);
    bridge.setHandler('mcp.signIn', () => ({ authorizationUrl: 'https://auth.example.invalid/' }));
    const open = vi.spyOn(bridge.app, 'openExternal');
    renderSettings();
    fireEvent.click(await screen.findByRole('button', { name: 'Sign in' }));
    await waitFor(() => expect(open).toHaveBeenCalledWith('https://auth.example.invalid/'));
  });
});

describe('MCP form details', () => {
  it('opens Advanced when a hidden field is invalid and generates a unique slug', async () => {
    const { bridge, renderSettings } = setup([], [{ ...entry, id: 'manual-fixture' }]);
    bridge.setHandler('mcp.save', () => checked);
    renderSettings();
    fireEvent.click(await screen.findByRole('button', { name: 'Add manually' }));
    const timeout = screen.getByLabelText('Timeout (seconds)');
    expect(timeout.closest('details')?.open).toBe(false);
    fireEvent.invalid(timeout);
    expect(timeout.closest('details')?.open).toBe(true);
    fireEvent.change(screen.getByLabelText('Name', { exact: true }), { target: { value: 'Manual fixture' } });
    fireEvent.change(screen.getByLabelText('Command'), { target: { value: 'npx' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save server' }));
    await waitFor(() => expect(bridge.calls).toContainEqual({ method: 'mcp.save', params: expect.objectContaining({ record: expect.objectContaining({ id: 'manual-fixture-2' }) }) }));
  });

  it('keeps own OAuth client sign-in reachable under Advanced', async () => {
    const { bridge, renderSettings } = setup([], [{ ...entry, auth: 'oauth', transport: { kind: 'http', url: 'https://example.invalid/mcp', headers: {} } }]);
    bridge.setHandler('mcp.signIn', () => ({ authorizationUrl: 'https://auth.example.invalid/' }));
    renderSettings();
    expect(screen.queryByRole('button', { name: 'Sign in', exact: true })).toBeNull();
    await menu('Edit');
    fireEvent.change(screen.getByLabelText('Client ID'), { target: { value: 'synthetic-client' } });
    fireEvent.change(screen.getByLabelText('Client secret'), { target: { value: 'synthetic-client-secret' } });
    fireEvent.click(screen.getByRole('button', { name: 'Sign in with this client' }));
    await waitFor(() => expect(bridge.calls).toContainEqual({ method: 'mcp.signIn', params: { id: entry.id, clientId: 'synthetic-client', clientSecret: 'synthetic-client-secret' } }));
    expect((screen.getByLabelText('Client secret') as HTMLInputElement).value).toBe('');
  });
});

describe('MCP review: footer outcomes', () => {
  it('после правки показывает Saved без Added и без Show; во время сохранения виден статус', async () => {
    const { bridge, renderSettings } = setup([], [entry]);
    let finish!: () => void;
    bridge.setHandler('mcp.save', () => new Promise((resolve) => { finish = () => resolve(checked); }));
    renderSettings();
    await menu('Edit');
    expect(screen.getByText('Parley checks the connection before saving.')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Save server' }));
    expect(screen.getByRole('status').textContent).toBe('Checking the connection…');
    finish();
    await screen.findByText('Saved');
    expect(screen.queryByText('Added', { exact: true })).toBeNull();
    expect(screen.queryByRole('button', { name: 'Show' })).toBeNull();
  });

  it('в форме виден итог начала входа, а Show для него отсутствует', async () => {
    const { bridge, renderSettings } = setup([], [{ ...entry, auth: 'oauth', transport: { kind: 'http', url: 'https://example.invalid/mcp', headers: {} } }]);
    bridge.setHandler('mcp.signIn', () => ({ authorizationUrl: 'https://auth.example.invalid/' }));
    renderSettings();
    await menu('Edit');
    fireEvent.click(screen.getByRole('button', { name: 'Sign in with this client' }));
    await screen.findByText('Finish sign-in in your browser, then choose Check connection from the server menu.');
    expect(screen.queryByRole('button', { name: 'Show' })).toBeNull();
  });

  it('при проверке виден Working, удаление называет сервер и не показывает Show', async () => {
    const { bridge, renderSettings } = setup([], [entry]);
    let finish!: () => void;
    bridge.setHandler('mcp.probe', () => new Promise((resolve) => { finish = () => resolve({ status: 'ok', tools: 1, resources: 0, prompts: 0 }); }));
    bridge.setHandler('mcp.remove', () => { bridge.setHandler('mcp.list', () => ({ records: [] })); return { ok: true }; });
    renderSettings();
    await menu('Check connection');
    expect(screen.getByRole('status').textContent).toBe('Working…');
    finish();
    await waitFor(() => expect((screen.getByRole('switch') as HTMLButtonElement).disabled).toBe(false));
    await menu('Delete from Parley');
    fireEvent.click(screen.getByRole('button', { name: 'Delete from Parley' }));
    await screen.findByText('Existing fixture deleted from Parley');
    expect(screen.queryByRole('button', { name: 'Show' })).toBeNull();
  });
});
