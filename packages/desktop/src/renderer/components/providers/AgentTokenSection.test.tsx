/** Токен агентов Claude: в окне остаётся только дата, ошибки — своими словами. */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import type { Result } from '@parley/protocol';
import { S } from '../../../shared/strings.js';
import { REQUIRED_METHODS } from '../../lib/capabilities.js';
import { useHostStore } from '../../store/host.js';
import { createFakeBridge } from '../../test-utils/fake-bridge.js';
import { AgentTokenSection } from './AgentTokenSection.js';

type Provider = Result<'providers.list'>['providers'][number];
const claude = (patch: Partial<Provider> = {}): Provider => ({ id: 'claude', label: 'Claude', available: true, family: 'claude', version: '2.1.346', agentToken: null, ...patch });
const TOKEN = 'sk-ant-oat01-FAKEfakeFAKEfake';
const TEXT = S.providerCard.agentToken;
let bridge: ReturnType<typeof createFakeBridge>;
const connect = (methods = [...REQUIRED_METHODS, 'providers.setAgentToken', 'providers.clearAgentToken']) =>
  useHostStore.setState({ status: { state: 'connected', hostVersion: '0.43.0', methods }, connections: 1 });

beforeEach(() => {
  bridge = createFakeBridge();
  window.parley = bridge;
  connect();
});
afterEach(() => {
  cleanup();
  useHostStore.setState({ status: { state: 'connecting' } });
});

describe('AgentTokenSection', () => {
  it('токена нет: команда копируется, сказано о доступе, сроке, хранении и отзыве; «Удалить» нет', async () => {
    const copy = vi.fn(async () => {});
    Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText: copy } });
    render(<AgentTokenSection provider={claude()} onReload={async () => {}} />);
    for (const text of [TEXT.title, TEXT.off, TEXT.about, TEXT.access, TEXT.revoke]) expect(screen.getByText(text)).toBeTruthy();
    expect(screen.queryByRole('button', { name: S.providerCard.remove })).toBeNull();
    expect(screen.getByRole('button', { name: TEXT.connect })).toHaveProperty('disabled', true);
    fireEvent.click(screen.getByRole('button', { name: S.providerCard.copyCommand }));
    await waitFor(() => expect(copy).toHaveBeenCalledWith('claude setup-token'));
    expect(await screen.findByRole('button', { name: S.providerCard.copied })).toBeTruthy();
  });

  it('«Подключить» отдаёт токен хосту и очищает поле; поле скрывает ввод', async () => {
    const set = vi.fn(() => ({ ok: true as const, savedAt: '2026-12-13T10:00:00.000Z' }));
    bridge.setHandler('providers.setAgentToken', set);
    const reload = vi.fn(async () => {});
    render(<AgentTokenSection provider={claude()} onReload={reload} />);
    const field = screen.getByLabelText<HTMLInputElement>(TEXT.label);
    expect(field.type).toBe('password');
    fireEvent.change(field, { target: { value: TOKEN } });
    fireEvent.click(screen.getByRole('button', { name: TEXT.connect }));
    await waitFor(() => expect(reload).toHaveBeenCalledTimes(1));
    expect(set).toHaveBeenCalledWith({ provider: 'claude', token: TOKEN });
    expect(field.value).toBe('');
  });

  it.each(['api-key', 'format'] as const)('отказ %s — подсказка, ввод остаётся, список не перечитывается', async (problem) => {
    bridge.setHandler('providers.setAgentToken', () => ({ ok: false as const, problem }));
    const reload = vi.fn(async () => {});
    render(<AgentTokenSection provider={claude()} onReload={reload} />);
    fireEvent.change(screen.getByLabelText(TEXT.label), { target: { value: 'sk-ant-api03-fake' } });
    fireEvent.click(screen.getByRole('button', { name: TEXT.connect }));
    expect((await screen.findByRole('alert')).textContent).toBe(TEXT.problem[problem]);
    expect(reload).not.toHaveBeenCalled();
  });

  it('сбой хоста: свой текст, слов хоста и токена в окне нет', async () => {
    bridge.setHandler('providers.setAgentToken', () => { throw new Error(`disk failed ${TOKEN}`); });
    const { container } = render(<AgentTokenSection provider={claude()} onReload={async () => {}} />);
    fireEvent.change(screen.getByLabelText(TEXT.label), { target: { value: TOKEN } });
    fireEvent.click(screen.getByRole('button', { name: TEXT.connect }));
    expect((await screen.findByRole('alert')).textContent).toBe(TEXT.saveFailed);
    expect(container.textContent).not.toContain('sk-ant-oat01');
  });

  it('подключён: дата, «Заменить» и «Удалить»', async () => {
    const clear = vi.fn(() => ({ ok: true as const }));
    bridge.setHandler('providers.clearAgentToken', clear);
    const reload = vi.fn(async () => {});
    render(<AgentTokenSection provider={claude({ agentToken: { savedAt: '2026-12-13T12:00:00.000Z' } })} onReload={reload} />);
    expect(screen.getByRole('status').textContent).toBe('Token connected Dec 13, 2026');
    expect(screen.getByRole('button', { name: S.providerCard.replace })).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: S.providerCard.remove }));
    await waitFor(() => expect(reload).toHaveBeenCalledTimes(1));
    expect(clear).toHaveBeenCalledWith({ provider: 'claude' });
  });

  it('хост без этих методов или без поля — раздела нет', () => {
    connect([...REQUIRED_METHODS]);
    const old = render(<AgentTokenSection provider={claude()} onReload={async () => {}} />);
    expect(old.container.textContent).toBe('');
    connect();
    const bare = render(<AgentTokenSection provider={{ ...claude(), agentToken: undefined }} onReload={async () => {}} />);
    expect(bare.container.textContent).toBe('');
  });
});
