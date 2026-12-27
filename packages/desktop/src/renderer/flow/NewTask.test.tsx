/** Форма новой задачи (6.2д, 7.6а). */
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { toast } from 'sonner';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { AgentSummary } from '@parley/protocol';
import { S } from '../../shared/strings.js';
import { createFakeBridge } from '../test-utils/fake-bridge.js';
import { TooltipProvider } from '../ui/tooltip.js';
import { NewTask, TASK_TITLE_MAX, taskTitle, useNewTaskDrafts, type NewTaskProps, withAsked } from './NewTask.js';

vi.mock('sonner', () => ({ toast: Object.assign(vi.fn(), { error: vi.fn() }) }));

const N = S.flow.newTask;
const agent: AgentSummary = { stem: 'developer', id: 'parley:developer', name: 'Developer', description: '', tools: [], hash: 'h', mode: 'session', color: 'clay' };

const bridge = () => {
  const fake = createFakeBridge();
  fake.setHandler('agents.list', () => ({ dir: '/a', agents: [agent], invalid: [], modesReady: ['session'] }));
  return fake;
};
const show = (patch: Partial<NewTaskProps> = {}) => {
  const props: NewTaskProps = { open: true, onClose: vi.fn(), onReopen: vi.fn(), bridge: bridge(), projectPath: '/p', workspaces: [{ id: 'w-1', title: 'One' }], onCreate: vi.fn(async () => {}), ...patch };
  const view = render(<NewTask {...props} />, { wrapper: TooltipProvider });
  return { ...view, props };
};
const field = (): HTMLTextAreaElement => screen.getByRole('textbox', { name: N.what }) as HTMLTextAreaElement;
const type = (value: string): void => { fireEvent.change(field(), { target: { value } }); };
const createButton = (): HTMLButtonElement => screen.getByRole('button', { name: N.create }) as HTMLButtonElement;
const who = (value: string): HTMLButtonElement => document.querySelector(`[data-who="${value}"]`)!;

beforeEach(() => { useNewTaskDrafts.setState({ drafts: {}, who: 'none', sending: {} }); localStorage.clear(); });
afterEach(cleanup);

it('название — первая непустая строка, по словам не длиннее 120 знаков; по точкам не режем', () => {
  expect(taskTitle('\n  Обновить п. 5 договора и т. д.  \nDetails')).toBe('Обновить п. 5 договора и т. д.');
  expect(taskTitle(`${'word '.repeat(30)}end`)).toBe('word '.repeat(24).trim());
  expect(taskTitle('x'.repeat(5000))).toHaveLength(TASK_TITLE_MAX);
  expect(taskTitle(`${'x'.repeat(119)}😀`)).toBe('x'.repeat(119));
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
      commandId: expect.any(String), title: 'Keep the filters. Dates too.', description: 'Keep the filters. Dates too.', attachments: [], who: 'none', priority: 'none', dueDate: null, workId: 'w-1',
    });
    expect(useNewTaskDrafts.getState().drafts['/p']).toBeUndefined();
  });

  it('повтор того же содержимого идёт с тем же ключом, изменённого — с новым; лишние файлы не уходят', async () => {
    const onCreate = vi.fn(async (request: { commandId: string }) => { throw new Error(`lost reply ${request.commandId}`); });
    show({ onCreate });
    type('Same');
    for (const text of ['Same', 'Same', 'Changed']) {
      type(text);
      fireEvent.click(createButton());
      await waitFor(() => expect(createButton().disabled).toBe(false));
    }
    const ids = onCreate.mock.calls.map(([request]) => request.commandId);
    expect(ids[1]).toBe(ids[0]);
    expect(ids[2]).not.toBe(ids[0]);
    act(() => useNewTaskDrafts.getState().patch('/p', { attachments: Array.from({ length: 17 }, (_, i) => ({ path: `/tmp/${i}.txt`, size: 1, mtimeMs: 1 })) }));
    expect(createButton().disabled).toBe(true);
    expect(screen.getByText(N.tooManyFiles(16))).toBeTruthy();
  });

  it('без агента с провайдером команда недоступна, причина названа и есть переход к созданию', async () => {
    const onCreateAgent = vi.fn();
    show({ onCreateAgent });
    expect(await screen.findByText(N.teamNoAgents)).toBeTruthy();
    expect(who('team').disabled).toBe(true);
    fireEvent.click(screen.getByRole('button', { name: N.createAgent }));
    expect(onCreateAgent).toHaveBeenCalled();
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
    expect(document.querySelector('[data-team-reason]')?.textContent).toBe('the folder is not a git repository');
    expect(who('none').getAttribute('aria-checked')).toBe('true');
  });

  it('вставленный из буфера файл и брошенный на форму вне поля становятся вложениями, картинка — копией', async () => {
    const fake = bridge();
    fake.app.pathForFile = file => `/tmp/${file.name}`;
    fake.app.fileFacts = async paths => paths.map(path => ({ path, size: 1, mtimeMs: 1 }));
    fake.app.importDropImage = async () => '/drops/shot.png';
    show({ bridge: fake });
    fireEvent.paste(field(), { clipboardData: { files: [new File([], 'a.txt')], items: [] } });
    await waitFor(() => expect(useNewTaskDrafts.getState().drafts['/p']?.attachments.map(file => file.path)).toEqual(['/tmp/a.txt']));
    fireEvent.drop(screen.getByRole('dialog'), { dataTransfer: { types: ['Files'], files: [new File([], 'shot.png')] } });
    await waitFor(() => expect(useNewTaskDrafts.getState().drafts['/p']?.attachments.map(file => file.path)).toEqual(['/tmp/a.txt', '/drops/shot.png']));
  });

  it('пока задача записывается, файлы не принимаются, и после переоткрытия вторую не создать', async () => {
    let release = (): void => {};
    const gate = new Promise<void>(resolve => { release = resolve; });
    const onCreate = vi.fn(async () => { await gate; throw new Error('no'); });
    const fake = bridge();
    fake.app.pathForFile = () => '/tmp/late.txt';
    const first = show({ onCreate, bridge: fake });
    type('Slow');
    fireEvent.click(createButton());
    fireEvent.drop(document.querySelector('[data-new-task-box]')!, { dataTransfer: { types: ['Files'], files: [new File([], 'late.txt')] } });
    expect(useNewTaskDrafts.getState().drafts['/p']?.attachments).toEqual([]);
    first.unmount();
    const again = show({ onCreate });
    expect(createButton().disabled).toBe(true);
    again.unmount();
    await act(async () => { release(); });
    expect(onCreate).toHaveBeenCalledTimes(1);
    expect(first.props.onReopen).not.toHaveBeenCalled();
    const [message, options] = vi.mocked(toast.error).mock.lastCall as [string, { action: { onClick(): void } }];
    expect(message).toBe(N.failed);
    options.action.onClick();
    expect(first.props.onReopen).toHaveBeenCalledTimes(1);
  });

  it('стрелки меняют выбор; стёртые критерии не схлопывают блок; фокус возвращается открывшему', () => {
    useNewTaskDrafts.setState({ who: 'team', drafts: { '/p': { text: '', attachments: [], agent: '', criteria: 'a', wishes: '', priority: 'none', dueDate: '', workId: '' } } });
    const opener = document.body.appendChild(document.createElement('button'));
    opener.focus();
    const view = show();
    const criteria = screen.getByRole('textbox', { name: N.criteria });
    fireEvent.change(criteria, { target: { value: '' } });
    expect(criteria.closest('details')?.open).toBe(true);
    fireEvent.keyDown(who('team'), { key: 'ArrowRight' });
    expect(who('none').getAttribute('aria-checked')).toBe('true');
    expect(document.activeElement).toBe(who('none'));
    expect(who('team').tabIndex).toBe(-1);
    view.rerender(<NewTask {...view.props} open={false} />);
    return waitFor(() => expect(document.activeElement).toBe(opener)).finally(() => opener.remove());
  });

  it('одному агенту нужен агент', async () => {
    const { props } = show();
    type('Do it');
    fireEvent.click(who('agent'));
    expect((screen.getByRole('button', { name: N.createAndStart }) as HTMLButtonElement).disabled).toBe(true);
    fireEvent.click(await screen.findByRole('button', { name: /Developer/ }));
    expect(screen.getByRole('textbox', { name: N.criteria })).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: N.createAndStart }));
    await waitFor(() => expect(props.onCreate).toHaveBeenCalledWith(expect.objectContaining({ who: 'agent', agent: 'parley:developer' })));
  });

  it('скрепка прикрепляет выбранные файлы, крестик убирает', async () => {
    const fake = bridge();
    fake.app.chooseFiles = vi.fn(async () => ['/tmp/notes.txt']);
    show({ bridge: fake });
    fireEvent.click(screen.getByRole('button', { name: S.chat.composer.attach }));
    const remove = await screen.findByRole('button', { name: S.chat.composer.removeAttachment('notes.txt') });
    expect(useNewTaskDrafts.getState().drafts['/p']?.attachments).toEqual([{ path: '/tmp/notes.txt', size: 1, mtimeMs: 1 }]);
    fireEvent.click(remove);
    expect(useNewTaskDrafts.getState().drafts['/p']?.attachments).toEqual([]);
  });

  it('папку не прикладывает; отказ по файлу называет его, отмечает чип, а приложенный снова идёт новой командой', async () => {
    const fake = bridge();
    let size = 1;
    fake.app.fileFacts = vi.fn(async (paths: string[]) => paths.map(path => (path.endsWith('dir') ? null : { path, size, mtimeMs: 1 })));
    fake.app.chooseFiles = vi.fn(async () => ['/tmp/dir', '/tmp/notes.txt']);
    const onCreate = vi.fn(async () => { throw { code: 'conflict', message: 'File notes.txt has changed, attach it again', data: { code: 'task-file-changed', file: '/tmp/notes.txt' } }; });
    show({ bridge: fake, onCreate });
    type('With a file');
    const attach = (): void => { fireEvent.click(screen.getByRole('button', { name: S.chat.composer.attach })); };
    attach();
    await screen.findByRole('button', { name: S.chat.composer.removeAttachment('notes.txt') });
    expect(toast).toHaveBeenCalledWith(N.notFile);
    fireEvent.click(createButton());
    await waitFor(() => expect(screen.getByRole('alert').textContent).toBe('File notes.txt has changed, attach it again'));
    expect(document.querySelector('[data-file-error]')).not.toBeNull();
    size = 2;
    attach();
    await waitFor(() => expect(document.querySelector('[data-file-error]')).toBeNull());
    fireEvent.click(createButton());
    await waitFor(() => expect(onCreate).toHaveBeenCalledTimes(2));
    const sent = onCreate.mock.calls as unknown as [{ commandId: string; attachments: unknown }][];
    expect(sent[1]![0].attachments).toEqual([{ path: '/tmp/notes.txt', size: 2, mtimeMs: 1 }]);
    expect(sent[1]![0].commandId).not.toBe(sent[0]![0].commandId);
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

it('цель из другой комнаты заменяет прежнюю, набранное человеком остаётся', () => {
  expect(withAsked(undefined, 'Build')).toEqual({ text: 'Build', asked: 'Build' });
  expect(withAsked({ text: 'Build', asked: 'Build' }, 'Finish')).toEqual({ text: 'Finish', asked: 'Finish' });
  expect(withAsked({ text: 'Mine\n\nBuild', asked: 'Build' }, 'Finish').text).toBe('Mine\n\nFinish');
});
