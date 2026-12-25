/** Форма новой задачи (6.2д, 7.6а). */
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { AgentSummary } from '@parley/protocol';
import { S } from '../../shared/strings.js';
import { createFakeBridge } from '../test-utils/fake-bridge.js';
import { TooltipProvider } from '../ui/tooltip.js';
import { NewTask, taskTitle, useNewTaskDrafts, type NewTaskProps } from './NewTask.js';

const N = S.flow.newTask;
const agent: AgentSummary = { stem: 'developer', id: 'parley:developer', name: 'Developer', description: '', tools: [], hash: 'h', mode: 'session', color: 'clay' };

const bridge = () => {
  const fake = createFakeBridge();
  fake.setHandler('agents.list', () => ({ dir: '/a', agents: [agent], invalid: [], modesReady: ['session'] }));
  return fake;
};
const show = (patch: Partial<NewTaskProps> = {}) => {
  const props: NewTaskProps = { open: true, onClose: vi.fn(), bridge: bridge(), projectPath: '/p', workspaces: [{ id: 'w-1', title: 'One' }], onCreate: vi.fn(async () => {}), ...patch };
  const view = render(<NewTask {...props} />, { wrapper: TooltipProvider });
  return { ...view, props };
};
const field = (): HTMLTextAreaElement => screen.getByRole('textbox', { name: N.what }) as HTMLTextAreaElement;
const type = (value: string): void => { fireEvent.change(field(), { target: { value } }); };
const createButton = (): HTMLButtonElement => screen.getByRole('button', { name: N.create }) as HTMLButtonElement;
const who = (value: string): HTMLButtonElement => document.querySelector(`[data-who="${value}"]`)!;

beforeEach(() => { useNewTaskDrafts.setState({ drafts: {}, who: 'none' }); localStorage.clear(); });
afterEach(cleanup);

it('название — первая фраза или строка', () => {
  expect(taskTitle('Keep the filters. And the dates too.')).toBe('Keep the filters');
  expect(taskTitle('Why are v1.2 filters lost?\nDetails')).toBe('Why are v1.2 filters lost?');
  expect(taskTitle('  one line  ')).toBe('one line');
});

describe('форма', () => {
  it('пустую задачу создать нельзя; Enter создаёт, Shift+Enter — нет; полный текст остаётся описанием', async () => {
    const { props } = show();
    expect(createButton().disabled).toBe(true);
    expect(screen.getByText(N.needsText)).toBeTruthy();
    type('Keep the filters. Dates too.');
    fireEvent.keyDown(field(), { key: 'Enter', shiftKey: true });
    expect(props.onCreate).not.toHaveBeenCalled();
    fireEvent.keyDown(field(), { key: 'Enter' });
    await waitFor(() => expect(props.onClose).toHaveBeenCalled());
    expect(props.onCreate).toHaveBeenCalledWith({
      title: 'Keep the filters', description: 'Keep the filters. Dates too.', attachments: [], who: 'none', priority: 'none', dueDate: null, workId: 'w-1',
    });
    expect(useNewTaskDrafts.getState().drafts['/p']).toBeUndefined();
  });

  it('двойное нажатие создаёт одну задачу', async () => {
    let done = (): void => {};
    const onCreate = vi.fn(() => new Promise<void>(resolve => { done = resolve; }));
    show({ onCreate });
    type('Once');
    fireEvent.click(createButton());
    fireEvent.click(createButton());
    fireEvent.keyDown(field(), { key: 'Enter' });
    expect(onCreate).toHaveBeenCalledTimes(1);
    await act(async () => { done(); });
  });

  it('черновик и выбор переживают закрытие и ошибку, у каждого проекта свой', async () => {
    const onCreate = vi.fn(async () => { throw new Error('no'); });
    const first = show({ onCreate });
    type('Keep me');
    fireEvent.click(who('team'));
    fireEvent.change(screen.getByRole('textbox', { name: N.criteria }), { target: { value: 'a\n\nb' } });
    fireEvent.click(createButton());
    await waitFor(() => expect(screen.getByRole('alert').textContent).toBe(N.failed));
    expect(onCreate).toHaveBeenCalledWith(expect.objectContaining({ who: 'team', criteria: ['a', 'b'], wishes: '' }));
    first.unmount();

    const again = show();
    expect(field().value).toBe('Keep me');
    expect(who('team').getAttribute('aria-checked')).toBe('true');
    again.unmount();
    show({ projectPath: '/other' });
    expect(field().value).toBe('');
    expect(localStorage.getItem('parley.new-task')).toContain('Keep me');
  });

  it('недоступная «A team» выключена, причина рядом; прежний выбор команды не отправляется', () => {
    useNewTaskDrafts.setState({ who: 'team' });
    show({ teamUnavailable: 'the folder is not a git repository' });
    expect(who('team').disabled).toBe(true);
    expect(document.querySelector('[data-team-reason]')?.textContent).toBe(N.teamUnavailable('the folder is not a git repository'));
    expect(who('none').getAttribute('aria-checked')).toBe('true');
  });

  it('одному агенту нужен агент', async () => {
    const { props } = show();
    type('Do it');
    fireEvent.click(who('agent'));
    expect(createButton().disabled).toBe(true);
    fireEvent.click(await screen.findByRole('button', { name: /Developer/ }));
    fireEvent.click(createButton());
    await waitFor(() => expect(props.onCreate).toHaveBeenCalledWith(expect.objectContaining({ who: 'agent', agent: 'parley:developer' })));
  });

  it('скрепка прикрепляет выбранные файлы, крестик убирает', async () => {
    const fake = bridge();
    fake.app.chooseFiles = vi.fn(async () => ['/tmp/notes.txt']);
    show({ bridge: fake });
    fireEvent.click(screen.getByRole('button', { name: S.chat.composer.attach }));
    const remove = await screen.findByRole('button', { name: S.chat.composer.removeAttachment('notes.txt') });
    expect(useNewTaskDrafts.getState().drafts['/p']?.attachments).toEqual(['/tmp/notes.txt']);
    fireEvent.click(remove);
    expect(useNewTaskDrafts.getState().drafts['/p']?.attachments).toEqual([]);
  });

  it('Workspace спрашиваем только при нескольких; без onCreate кнопки нет', () => {
    const one = show({ onCreate: undefined });
    expect(screen.queryByRole('button', { name: N.create })).toBeNull();
    expect(screen.queryByText(N.workspace)).toBeNull();
    one.unmount();
    show({ workspaces: [{ id: 'w-1', title: 'One' }, { id: 'w-2', title: 'Two' }] });
    expect(screen.getByText(N.workspace)).toBeTruthy();
  });
});
