/** Настройки Flow (8.4г): окно показывает дни, пишет часы от увиденного значения и не затирает чужую правку. */
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { encodeIpcError } from '../../shared/ipc-error.js';
import { S } from '../../shared/strings.js';
import type { BoardProject } from '../board/board-model.js';
import { useBoardStore } from '../board/board-store.js';
import { useProvidersStore } from '../store/providers.js';
import { FlowSettings } from './FlowSettings.js';

const snapshot = { projectPath: '/p', sharedProjectPath: '/p', version: 'v1', file: { relativePath: '.parley/backlog.md', exists: false },
  rule: 'problems' as const, diagnostics: [], suggestions: [], items: [] };
const project: BoardProject = { key: '/p', projectPath: '/p', paths: ['/p'], title: 'p', inbox: false, snapshot, live: true };

afterEach(cleanup);
const input = (): HTMLInputElement => screen.getByLabelText(S.flow.settings.stalled);
const save = (): void => { fireEvent.click(screen.getByRole('button', { name: S.flow.settings.save })); };

describe('настройки Flow', () => {
  it('дни из часов, неверное значение не уходит, верное уходит часами', async () => {
    const call = vi.fn(async (method: string) => (method === 'tasks.views' ? { stallHours: 72 } : {}));
    const onClose = vi.fn();
    render(<FlowSettings bridge={{ call: call as never }} projectId="p" project={project} onClose={onClose} />);
    await waitFor(() => expect(input().value).toBe('3'));
    fireEvent.change(input(), { target: { value: '31' } });
    save();
    expect(screen.getByRole('alert').textContent).toBe(S.flow.settings.needs);
    expect(call).toHaveBeenCalledTimes(1);
    fireEvent.change(input(), { target: { value: '5' } });
    save();
    await waitFor(() => expect(onClose).toHaveBeenCalled());
    expect(call).toHaveBeenLastCalledWith('tasks.settings', expect.objectContaining({ projectId: 'p', stallHours: 120, previous: 72 }));
  });

  it('значение сменили в другом окне — не закрывается, а набранное человеком остаётся', async () => {
    let hours = 72;
    const call = vi.fn(async (method: string) => {
      if (method === 'tasks.views') return { stallHours: hours };
      hours = 48;
      throw encodeIpcError({ code: 'conflict', message: 'stale', data: { code: 'task-conflict' } });
    });
    const onClose = vi.fn();
    render(<FlowSettings bridge={{ call: call as never }} projectId="p" project={project} onClose={onClose} />);
    await waitFor(() => expect(input().value).toBe('3'));
    fireEvent.change(input(), { target: { value: '5' } });
    save();
    await waitFor(() => expect(screen.getByRole('alert').textContent).toBe(S.flow.settings.changed));
    await waitFor(() => expect(call.mock.calls.filter(([method]) => method === 'tasks.views')).toHaveLength(2));
    expect(input().value).toBe('5');
    expect(onClose).not.toHaveBeenCalled();
  });

  it('чужое сохранение не сбрасывает набранное: чужие поля обновляются, свои остаются', async () => {
    let flow = { lead: null, provider: null, model: null, vendors: null, checkBeforeStart: true, approvePlan: false };
    let hours = 72;
    const call = vi.fn(async (method: string) => {
      if (method === 'tasks.views') return { stallHours: hours, flow };
      if (method === 'agents.list') return { agents: [] };
      if (flow.checkBeforeStart) {
        [hours, flow] = [48, { ...flow, checkBeforeStart: false }];
        throw encodeIpcError({ code: 'conflict', message: 'stale', data: { code: 'task-conflict' } });
      }
      return {};
    });
    const onClose = vi.fn();
    render(<FlowSettings bridge={{ call: call as never }} projectId="p" project={project} onClose={onClose} />);
    fireEvent.click(await screen.findByLabelText(S.flow.settings.approvePlan));
    save();
    await waitFor(() => expect(screen.getByLabelText(S.flow.settings.check)).toHaveProperty('checked', false));
    expect(screen.getByLabelText(S.flow.settings.approvePlan)).toHaveProperty('checked', true);
    expect(input().value).toBe('2');
    save();
    await waitFor(() => expect(onClose).toHaveBeenCalled());
    expect(call).toHaveBeenLastCalledWith('tasks.settings', expect.objectContaining({ stallHours: 48, previous: 48, flow: { ...flow, approvePlan: true }, previousFlow: flow }));
  });

  it('настройки команды уходят вместе с увиденными; без вендоров не сохраняются', async () => {
    const flow = { lead: null, provider: null, model: null, vendors: null, checkBeforeStart: true };
    const call = vi.fn(async (method: string) => (method === 'tasks.views' ? { stallHours: 72, flow } : method === 'agents.list' ? { agents: [] } : {}));
    useProvidersStore.setState({ providers: [{ id: 'claude', label: 'Claude' }, { id: 'codex', label: 'Codex' }] as never });
    const onClose = vi.fn();
    render(<FlowSettings bridge={{ call: call as never }} projectId="p" project={project} onClose={onClose} />);
    const check = await screen.findByLabelText(S.flow.settings.check);
    fireEvent.click(screen.getByLabelText('Claude'));
    fireEvent.click(screen.getByLabelText('Codex'));
    save();
    expect(screen.getByRole('alert').textContent).toBe(S.flow.settings.needsVendor);
    fireEvent.click(screen.getByLabelText('Codex'));
    fireEvent.click(check);
    fireEvent.click(screen.getByLabelText(S.flow.settings.discussBeforePlan));
    save();
    await waitFor(() => expect(onClose).toHaveBeenCalled());
    expect(call).toHaveBeenLastCalledWith('tasks.settings', expect.objectContaining({
      stallHours: 72, previous: 72, previousFlow: flow, flow: { ...flow, vendors: ['codex'], checkBeforeStart: false, discussBeforePlan: true },
    }));
    useProvidersStore.setState({ providers: [] });
  });

  it('правило предложений агентов сохраняется из настроек, порог без правки не пишется', async () => {
    useBoardStore.setState({ slots: new Map([['/p', { live: true, snapshot }]]) });
    const call = vi.fn(async (method: string) => (method === 'tasks.views' ? { stallHours: 72 } : { ...snapshot, rule: 'ask' }));
    const onClose = vi.fn();
    render(<FlowSettings bridge={{ call: call as never }} projectId="p" project={project} onClose={onClose} />);
    await waitFor(() => expect(input().value).toBe('3'));
    const rule = screen.getByLabelText<HTMLSelectElement>(S.backlog.agentSuggestions);
    expect(rule.value).toBe('problems');
    fireEvent.change(rule, { target: { value: 'ask' } });
    save();
    await waitFor(() => expect(onClose).toHaveBeenCalled());
    expect(call.mock.calls.map(([method]) => method)).toEqual(['tasks.views', 'backlog.preferences.set']);
    expect(call).toHaveBeenLastCalledWith('backlog.preferences.set', { projectPath: '/p', rule: 'ask' });
    expect(useBoardStore.getState().slots.get('/p')?.snapshot?.rule).toBe('ask');
    useBoardStore.setState({ slots: new Map() });
  });
});
