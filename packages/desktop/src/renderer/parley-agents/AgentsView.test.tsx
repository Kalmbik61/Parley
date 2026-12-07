import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { AgentSummary } from '@parley/protocol';
import { S } from '../../shared/strings.js';
import { createFakeBridge } from '../test-utils/fake-bridge.js';
import { AgentsView } from './AgentsView.js';
import { resetParleyAgents, useParleyAgentsStore } from './agents-store.js';

const agent = (stem: string, tools: string[] = []): AgentSummary => ({ stem, id: `parley:${stem}`, name: `Name ${stem}`, description: `Desc ${stem}`, tools, hash: 'h' });
const ready = (patch: Partial<ReturnType<typeof useParleyAgentsStore.getState>>): void => {
  useParleyAgentsStore.setState({ supported: true, status: 'ready', dir: '/home/agents', agents: [], invalid: [], ...patch });
};

beforeEach(() => { resetParleyAgents(); useParleyAgentsStore.setState({ supported: false }); });
afterEach(cleanup);

it('хост без agents.list: вместо списка сообщение о новом хосте', () => {
  render(<AgentsView bridge={createFakeBridge()} />);
  expect(screen.getByText(S.parleyAgents.unavailable)).toBeTruthy();
  expect(screen.queryByRole('heading', { name: S.parleyAgents.title })).toBeNull();
});

it('пустое состояние: подсказка и кнопка New agent', () => {
  ready({});
  const onNewAgent = vi.fn();
  render(<AgentsView bridge={createFakeBridge()} onNewAgent={onNewAgent} />);
  expect(screen.getByRole('heading', { name: S.parleyAgents.title })).toBeTruthy();
  expect(screen.getByText(S.parleyAgents.empty)).toBeTruthy();
  fireEvent.click(screen.getByRole('button', { name: S.parleyAgents.newAgent }));
  expect(onNewAgent).toHaveBeenCalledTimes(1);
});

it('агент: имя, описание и подписи групп инструментов; без инструментов — «No tools»', () => {
  ready({ agents: [agent('a', ['files', 'git']), agent('b')] });
  render(<AgentsView bridge={createFakeBridge()} />);
  expect(screen.getByText('Name a')).toBeTruthy();
  expect(screen.getByText('Desc a')).toBeTruthy();
  expect(screen.getByText(S.parleyAgents.tools.files!)).toBeTruthy();
  expect(screen.getByText(S.parleyAgents.tools.git!)).toBeTruthy();
  expect(screen.getByText(S.parleyAgents.noTools)).toBeTruthy();
  expect(screen.queryByText(S.parleyAgents.empty)).toBeNull();
});

it('неверный файл — строка с именем файла и причиной по коду', () => {
  ready({ invalid: [{ file: 'bad.md', code: 'invalid-yaml' }, { file: 'odd.md', code: 'no-such-code' }] });
  render(<AgentsView bridge={createFakeBridge()} />);
  expect(screen.getByText(S.parleyAgents.invalidFile('bad.md', S.parleyAgents.reasons['invalid-yaml']!))).toBeTruthy();
  expect(screen.getByText(S.parleyAgents.invalidFile('odd.md', S.parleyAgents.unknownReason))).toBeTruthy();
  expect(screen.queryByText(S.parleyAgents.empty)).toBeNull();
});

it('discovery-limit приходит без имени файла: показана одна причина', () => {
  ready({ invalid: [{ file: '', code: 'discovery-limit' }] });
  render(<AgentsView bridge={createFakeBridge()} />);
  expect(screen.getByText(S.parleyAgents.reasons['discovery-limit']!)).toBeTruthy();
});

it('причина есть для каждого кода AgentFileCode', () => {
  const codes = ['invalid-id', 'missing-frontmatter', 'invalid-yaml', 'invalid-schema', 'invalid-utf8', 'file-too-large', 'unreadable', 'discovery-limit'];
  for (const code of codes) expect(S.parleyAgents.reasons[code], code).toBeTruthy();
});

it('ошибка чтения показана как alert', () => {
  ready({ status: 'error' });
  render(<AgentsView bridge={createFakeBridge()} />);
  expect(screen.getByRole('alert').textContent).toBe(S.parleyAgents.error);
});

it('Refresh перечитывает список', async () => {
  ready({});
  const bridge = createFakeBridge();
  bridge.setHandler('agents.list', () => ({ dir: '/home/agents', agents: [agent('fresh')], invalid: [] }));
  render(<AgentsView bridge={bridge} />);
  fireEvent.click(screen.getByRole('button', { name: S.parleyAgents.refresh }));
  await waitFor(() => expect(screen.getByText('Name fresh')).toBeTruthy());
  expect(bridge.calls.filter(call => call.method === 'agents.list').length).toBe(1);
});

it('длинное имя обрезается: у строки truncate и полный текст в title', () => {
  const long = 'N'.repeat(200);
  ready({ agents: [{ ...agent('a'), name: long }] });
  render(<AgentsView bridge={createFakeBridge()} />);
  const name = screen.getByText(long);
  expect(name.className).toContain('truncate');
  expect(name.getAttribute('title')).toBe(long);
});

it('событие store после монтирования обновляет список', () => {
  ready({});
  render(<AgentsView bridge={createFakeBridge()} />);
  act(() => ready({ agents: [agent('late')] }));
  expect(screen.getByText('Name late')).toBeTruthy();
});
