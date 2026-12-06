import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import type { McpCallCard } from '@parley/protocol';
import { S } from '../../../shared/strings.js';
import { McpCallDialog } from './McpCallDialog.js';

// Для диалога нужен его каталог, а не остальные подсистемы окна.
vi.mock('../../../shared/strings.js', async () => {
  const { workspaceStrings } = await import('../../../shared/catalogs/workspace.js');
  return { S: { dialogs: { mcpCall: workspaceStrings.en.dialogs.mcpCall }, common: { close: 'Close' } } };
});

afterEach(cleanup);

it('показывает запрос sampling и разрешает только разовое решение', async () => {
  const card: McpCallCard = {
    id: 'mcp-call-sampling', kind: 'mcp-call', projectPath: '/tmp/p',
    ref: { projectPath: '/tmp/p', workId: 'w-01', sessionId: 's-03' },
    at: '2026-12-04T10:00:00.000Z', state: 'pending', server: 'notes', tool: 'sampling/createMessage',
    argumentPreview: '', hints: {},
    sampling: { provider: 'claude', messages: [{ role: 'user', text: 'fixture question' }], systemPrompt: 'fixture instructions', maxTokens: 42 },
  };
  const onDecide = vi.fn(async () => {});
  render(<McpCallDialog card={card} onDecide={onDecide} onCancel={vi.fn()} />);
  const text = S.dialogs.mcpCall;
  const dialog = screen.getByRole('dialog', { name: text.samplingTitle });
  for (const detail of ['fixture question', 'fixture instructions', text.maxTokens(42), 'claude']) {
    expect(dialog.textContent).toContain(detail);
  }
  expect(screen.queryByRole('button', { name: text.alwaysAllow })).toBeNull();
  await act(async () => { fireEvent.click(screen.getByRole('button', { name: text.allowOnce })); });
  expect(onDecide).toHaveBeenCalledWith('allow');
});
