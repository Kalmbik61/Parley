/** Настройки Flow (8.4г): окно показывает дни, пишет часы от увиденного значения и не затирает чужую правку. */
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { encodeIpcError } from '../../shared/ipc-error.js';
import { S } from '../../shared/strings.js';
import { FlowSettings } from './FlowSettings.js';

afterEach(cleanup);
const input = (): HTMLInputElement => screen.getByLabelText(S.flow.settings.stalled);
const save = (): void => { fireEvent.click(screen.getByRole('button', { name: S.flow.settings.save })); };

describe('настройки Flow', () => {
  it('дни из часов, неверное значение не уходит, верное уходит часами', async () => {
    const call = vi.fn(async (method: string) => (method === 'tasks.views' ? { stallHours: 72 } : {}));
    const onClose = vi.fn();
    render(<FlowSettings bridge={{ call: call as never }} projectId="p" onClose={onClose} />);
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

  it('значение сменили в другом окне — читает заново и не закрывается', async () => {
    let hours = 72;
    const call = vi.fn(async (method: string) => {
      if (method === 'tasks.views') return { stallHours: hours };
      hours = 48;
      throw encodeIpcError({ code: 'conflict', message: 'stale', data: { code: 'task-conflict' } });
    });
    const onClose = vi.fn();
    render(<FlowSettings bridge={{ call: call as never }} projectId="p" onClose={onClose} />);
    await waitFor(() => expect(input().value).toBe('3'));
    fireEvent.change(input(), { target: { value: '5' } });
    save();
    await waitFor(() => expect(input().value).toBe('2'));
    expect(onClose).not.toHaveBeenCalled();
    expect(screen.getByRole('alert').textContent).toBe(S.flow.settings.changed);
  });
});
