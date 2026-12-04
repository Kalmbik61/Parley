/**
 * Окно и карточка согласия (спека 2026-10-21, 4.2 п. 3): пришла ждущая карточка, а окно активно — диалог «Trust … for
 * agents?» с тем, кто просил; «Trust» — `consents.decide(allow)`, «Cancel» — диалог закрывается, карточка остаётся
 * (остров и Telegram показывают её дальше). Окно неактивно — диалога нет. Кнопка «Trust folder» в Chat открывает
 * диалог для уже отклонённой карточки; решение в другом месте закрывает диалог.
 */

import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { toast } from 'sonner';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ConsentCard, McpCallCard } from '@parley/protocol';
import { S } from '../../../shared/strings.js';
import { useConsentsStore } from '../../store/consents.js';
import { useUiStore } from '../../store/ui.js';
import { useWorksStore } from '../../store/works.js';
import { createFakeBridge, type FakeBridge } from '../../test-utils/fake-bridge.js';
import { makeSession, makeWork } from '../../test-utils/work-fixtures.js';
import { ConsentPrompt } from './ConsentPrompt.js';

vi.mock('sonner', () => ({ toast: Object.assign(vi.fn(), { error: vi.fn() }) }));

const card = (id: string, patch: Partial<ConsentCard> = {}): ConsentCard => ({
  id,
  kind: 'folder-trust',
  folder: '/tmp/p',
  projectPath: '/tmp/p',
  requestedBy: { source: 'agent', sessionId: 's-03', workId: 'w-01', label: 'Ruslan' },
  at: '2026-10-21T10:00:00.000Z',
  state: 'pending',
  ...patch,
});

let bridge: FakeBridge;
let dispose: () => void;

const flush = (): Promise<void> => act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)); });
const decideCalls = (): unknown[] => bridge.calls.filter((call) => call.method === 'consents.decide').map((call) => call.params);

beforeEach(() => {
  bridge = createFakeBridge();
  useConsentsStore.setState({ cards: [], asking: null });
  useUiStore.setState({ windowFocused: true, documentVisible: true });
  useWorksStore.setState({ entries: [makeWork('w-01', { projectPath: '/tmp/p', sessions: [makeSession('s-03', 'Ruslan')] })] });
  dispose = useConsentsStore.getState().init(bridge);
});

afterEach(() => {
  dispose();
  cleanup();
  vi.mocked(toast.error).mockClear();
  useWorksStore.setState(useWorksStore.getInitialState(), true);
});

describe('ConsentPrompt', () => {
  it('ждущая карточка при активном окне — диалог с тем, кто просил; Trust решает allow', async () => {
    bridge.setConsentCards([card('c-01')]);
    render(<ConsentPrompt />);
    expect(screen.queryByRole('dialog')).toBeNull();
    act(() => bridge.emit('consents.changed', { upsert: [card('c-01')], removed: [] }));
    const dialog = await screen.findByRole('dialog');
    expect(dialog.textContent).toContain('Trust /tmp/p for agents?');
    expect(dialog.textContent).toContain('Requested by S03 Ruslan · create_session.');
    fireEvent.click(screen.getByRole('button', { name: S.dialogs.trustFolder.confirm }));
    await flush();
    expect(decideCalls()).toEqual([{ id: 'c-01', decision: 'allow' }]);
    expect(screen.queryByRole('dialog')).toBeNull();
  });

  it('карточка, жившая до открытия окна, тоже спрашивается', async () => {
    bridge.setConsentCards([card('c-01')]);
    dispose();
    dispose = useConsentsStore.getState().init(bridge);
    render(<ConsentPrompt />);
    await flush();
    expect(screen.getByRole('dialog')).toBeTruthy();
  });

  it('Cancel — диалог закрыт, решения нет, карточка остаётся; повторно сама не всплывает', async () => {
    render(<ConsentPrompt />);
    act(() => bridge.emit('consents.changed', { upsert: [card('c-01')], removed: [] }));
    await screen.findByRole('dialog');
    fireEvent.click(screen.getByRole('button', { name: S.common.cancel }));
    await flush();
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(decideCalls()).toEqual([]);
    expect(useConsentsStore.getState().cards.map((item) => item.id)).toEqual(['c-01']);
    act(() => bridge.emit('consents.changed', { upsert: [card('c-01', { at: '2026-10-21T10:01:00.000Z' })], removed: [] }));
    expect(screen.queryByRole('dialog')).toBeNull();
  });

  it('окно неактивно — диалога нет, карточка в сторе есть', async () => {
    useUiStore.setState({ windowFocused: false });
    render(<ConsentPrompt />);
    act(() => bridge.emit('consents.changed', { upsert: [card('c-01')], removed: [] }));
    await flush();
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(useConsentsStore.getState().cards).toHaveLength(1);
  });

  it('ask() открывает диалог для отклонённой карточки (кнопка «Trust folder» в Chat)', async () => {
    render(<ConsentPrompt />);
    act(() => bridge.emit('consents.changed', { upsert: [card('c-01')], removed: [] }));
    await screen.findByRole('dialog');
    fireEvent.click(screen.getByRole('button', { name: S.common.cancel }));
    await flush();
    act(() => useConsentsStore.getState().ask('c-01'));
    expect(await screen.findByRole('dialog')).toBeTruthy();
  });

  it('карточку решили в другом месте — диалог закрывается', async () => {
    render(<ConsentPrompt />);
    act(() => bridge.emit('consents.changed', { upsert: [card('c-01')], removed: [] }));
    await screen.findByRole('dialog');
    act(() => bridge.emit('consents.changed', { upsert: [], removed: ['c-01'] }));
    await flush();
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(useConsentsStore.getState().asking).toBeNull();
  });

  it('вторая карточка встаёт в очередь за первой', async () => {
    render(<ConsentPrompt />);
    act(() =>
      bridge.emit('consents.changed', {
        upsert: [card('c-01'), card('c-02', { folder: '/tmp/q', projectPath: '/tmp/q' })],
        removed: [],
      }),
    );
    await screen.findByRole('dialog');
    expect(screen.getByRole('dialog').textContent).toContain('/tmp/p');
    fireEvent.click(screen.getByRole('button', { name: S.common.cancel }));
    await flush();
    expect(screen.getByRole('dialog').textContent).toContain('/tmp/q');
  });

  it('отказ хоста на Trust — тост, диалог закрыт', async () => {
    bridge.setHandler('consents.decide', async () => {
      throw Object.assign(new Error('boom'), { code: 'internal' });
    });
    render(<ConsentPrompt />);
    act(() => bridge.emit('consents.changed', { upsert: [card('c-01')], removed: [] }));
    await screen.findByRole('dialog');
    fireEvent.click(screen.getByRole('button', { name: S.dialogs.trustFolder.confirm }));
    await flush();
    expect(toast.error).toHaveBeenCalledTimes(1);
    expect(screen.queryByRole('dialog')).toBeNull();
  });

  describe('mcp-call', () => {
    const mcpCall: McpCallCard = {
      id: 'mcp-call-test', kind: 'mcp-call', projectPath: '/tmp/p', ref: { projectPath: '/tmp/p', workId: 'w-01', sessionId: 's-03' },
      at: '2026-12-04T10:00:00.000Z', state: 'pending', server: 'notes', tool: 'search', argumentPreview: '"query"',
      hints: { readOnlyHint: true },
    };

    it.each([
      ['deny', 'Deny'],
      ['allow', 'Allow once'],
      ['always-allow', 'Always allow this tool'],
    ])('отправляет %s из диалога вызова MCP', async (decision, button) => {
      render(<ConsentPrompt />);
      act(() => bridge.emit('consents.changed', { upsert: [mcpCall], removed: [] }));
      const dialog = await screen.findByRole('dialog', { name: 'Allow this MCP tool call?' });
      for (const details of ['notes.search', 'Session s-03', '"query"', 'Server reports this tool is read-only.']) {
        expect(dialog.textContent).toContain(details);
      }
      fireEvent.click(screen.getByRole('button', { name: button }));
      await flush();
      expect(decideCalls()).toEqual([{ id: mcpCall.id, decision }]);
    });

    it('при отмене вызова закрывает диалог без решения', async () => {
      render(<ConsentPrompt />);
      act(() => bridge.emit('consents.changed', { upsert: [mcpCall], removed: [] }));
      await screen.findByRole('dialog', { name: 'Allow this MCP tool call?' });
      act(() => bridge.emit('consents.changed', { upsert: [], removed: [mcpCall.id] }));
      expect(screen.queryByRole('dialog')).toBeNull();
      expect(decideCalls()).toEqual([]);
    });
  });

  describe('agent-switch', () => {
    const switchCard = (id: string): ConsentCard => ({
      id, kind: 'agent-switch', projectPath: '/tmp/p', ref: { projectPath: '/tmp/p', workId: 'w-01', sessionId: 's-03' },
      provider: 'codex', providerLabel: 'Codex', model: null, reason: 'the Claude limit is near',
      requestedBy: { sessionId: 's-11', label: 'Greta' }, at: '2026-10-30T10:00:00.000Z', state: 'pending',
    });

    it('диалог с просьбой агента; Allow решает allow', async () => {
      render(<ConsentPrompt />);
      act(() => bridge.emit('consents.changed', { upsert: [switchCard('c-05')], removed: [] }));
      const dialog = await screen.findByRole('dialog');
      expect(dialog.textContent).toContain('Continue on another provider?');
      expect(dialog.textContent).toContain('@s11 asks to continue @s03 on Codex: the Claude limit is near. Allow stops @s03 now and continues it there.');
      fireEvent.click(screen.getByRole('button', { name: S.dialogs.agentSwitch.allow }));
      await flush();
      expect(decideCalls()).toEqual([{ id: 'c-05', decision: 'allow' }]);
      expect(screen.queryByRole('dialog')).toBeNull();
    });

    it('a card with a role change: its text is its own line, Allow sends the ack, Deny does not', async () => {
      const withRole = { ...switchCard('c-05'), roleChange: { from: 'builtin:architect', to: null, readOnlyLost: true, text: 'Architect is a read-only role and does not run on Qwen Code. The session will continue without a role, and can edit files and run commands.' } } as ConsentCard;
      render(<ConsentPrompt />);
      act(() => bridge.emit('consents.changed', { upsert: [withRole, { ...withRole, id: 'c-06' }], removed: [] }));
      const dialog = await screen.findByRole('dialog');
      expect(dialog.textContent).toContain('continues it there.\nArchitect is a read-only role');
      fireEvent.click(screen.getByRole('button', { name: S.dialogs.agentSwitch.allow }));
      await flush();
      expect(decideCalls()).toEqual([{ id: 'c-05', decision: 'allow', roleChange: { from: 'builtin:architect', to: null } }]);
      await screen.findByRole('dialog');
      fireEvent.click(screen.getByRole('button', { name: S.dialogs.agentSwitch.deny }));
      await flush();
      expect(decideCalls()[1]).toEqual({ id: 'c-06', decision: 'deny' });
    });

    it('Deny решает deny; Cancel не решает ничего', async () => {
      render(<ConsentPrompt />);
      act(() => bridge.emit('consents.changed', { upsert: [switchCard('c-05'), switchCard('c-06')], removed: [] }));
      await screen.findByRole('dialog');
      fireEvent.click(screen.getByRole('button', { name: S.dialogs.agentSwitch.deny }));
      await flush();
      expect(decideCalls()).toEqual([{ id: 'c-05', decision: 'deny' }]);
      await screen.findByRole('dialog');
      fireEvent.click(screen.getByRole('button', { name: S.common.cancel }));
      await flush();
      expect(decideCalls()).toHaveLength(1);
    });
  });
});
