import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import type { McpElicitationCard } from '@parley/protocol';
import { afterEach, expect, it, vi } from 'vitest';
import { ConsentView } from '../../island/consents/ConsentView.js';
import { McpElicitationDialog } from './McpElicitationDialog.js';

// В jsdom корень протокола тянет Node-only MCP config. Форма использует отдельно чистый модуль ввода.
vi.mock('@parley/protocol', () => ({ HOST_ERROR_REASONS: {} }));

afterEach(cleanup);

const form: McpElicitationCard = {
  kind: 'mcp-elicitation', id: 'mcp-elicitation-fixture', state: 'pending', at: '2026-12-04T10:00:00Z',
  projectPath: '/tmp/p', ref: { projectPath: '/tmp/p', workId: 'w-01', sessionId: 's-03' },
  server: 'notes', message: 'Choose values', mode: 'form',
  fields: [
    { name: 'Name', type: 'string', required: true, min: 1 },
    { name: 'Amount', type: 'number', required: true },
    { name: 'Count', type: 'integer', required: true },
    { name: 'Enabled', type: 'boolean', required: true },
    { name: 'Color', type: 'enum', options: [{ value: 'g', label: 'Green' }], required: true },
  ],
};
it('запрашивает все типы полей и отправляет значения после заполнения обязательных', () => {
  const decide = vi.fn(async () => {});
  render(<McpElicitationDialog card={form} onDecide={decide} />);
  const dialog = screen.getByRole('dialog', { name: 'MCP server requests input' });
  for (const detail of ['notes', 's-03', 'Choose values']) expect(dialog.textContent).toContain(detail);
  const accept = screen.getByRole('button', { name: 'Submit' }) as HTMLButtonElement;
  expect(accept.disabled).toBe(true);
  for (const [name, value] of [['Name', 'Fixture'], ['Amount', '2.5'], ['Count', '3'], ['Enabled', '1'], ['Color', '0']]) {
    fireEvent.change(screen.getByLabelText(new RegExp(name!)), { target: { value } });
  }
  expect(accept.disabled).toBe(false);
  fireEvent.click(accept);
  expect(decide).toHaveBeenCalledWith('allow', { Name: 'Fixture', Amount: 2.5, Count: 3, Enabled: false, Color: 'g' });
});

it.each([['Decline', 'deny'], ['Cancel', 'cancel']])('передаёт %s для формы', (button, decision) => {
  const decide = vi.fn(async () => {});
  render(<McpElicitationDialog card={form} onDecide={decide} />);
  fireEvent.click(screen.getByRole('button', { name: button, exact: true }));
  expect(decide).toHaveBeenCalledWith(decision, undefined);
});

it('остров отправляет форму по ID живой карточки', () => {
  const decide = vi.fn();
  const card: McpElicitationCard = { ...form, fields: [{ name: 'Name', type: 'string', required: true }] };
  render(<ConsentView card={card} deciding={false} note={null} onDecide={decide} />);
  fireEvent.change(screen.getByLabelText(/Name/), { target: { value: 'Fixture' } });
  fireEvent.click(screen.getByRole('button', { name: 'Submit' }));
  expect(decide).toHaveBeenCalledWith(form.id, 'allow', undefined, undefined, { Name: 'Fixture' });
});
