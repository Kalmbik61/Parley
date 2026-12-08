import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { errorText, S } from '../../shared/strings.js';
import { createFakeBridge } from '../test-utils/fake-bridge.js';
import { AgentForm } from './AgentForm.js';
import { resetParleyAgents } from './agents-store.js';

const F = S.parleyAgents.form;
beforeEach(() => { resetParleyAgents(); });
afterEach(cleanup);

const type = (label: string, value: string): void => { fireEvent.change(screen.getByLabelText(label), { target: { value } }); };
const fill = (): void => {
  type(F.name, 'Night Watch');
  type(F.description, 'Looks at the repo at night');
  type(F.instructions, 'Read the log.\n');
};
const saves = (bridge: ReturnType<typeof createFakeBridge>) => bridge.calls.filter((call) => call.method === 'agents.save');

it('имя файла выводится из имени, пока его не правили руками', () => {
  render(<AgentForm bridge={createFakeBridge()} stem={null} onClose={() => {}} />);
  type(F.name, 'Night Watch');
  expect((screen.getByLabelText(F.file) as HTMLInputElement).value).toBe('night-watch');
  type(F.file, 'mine');
  type(F.name, 'Other Name');
  expect((screen.getByLabelText(F.file) as HTMLInputElement).value).toBe('mine');
});

it('пока черновик неверен, Save выключена и названа причина', () => {
  render(<AgentForm bridge={createFakeBridge()} stem={null} onClose={() => {}} />);
  type(F.name, 'Night Watch');
  expect((screen.getByRole('button', { name: F.save }) as HTMLButtonElement).disabled).toBe(true);
  expect(screen.getByText(F.problems.descriptionRequired)).toBeTruthy();
});

it('создание: agents.save с replace=false, затем форма закрывается', async () => {
  const bridge = createFakeBridge();
  bridge.setHandler('agents.save', ({ stem }) => ({ status: 'saved', id: `parley:${stem}` }));
  bridge.setHandler('agents.list', () => ({ dir: '/d', agents: [], invalid: [] }));
  const onClose = vi.fn();
  render(<AgentForm bridge={bridge} stem={null} onClose={onClose} />);
  fill();
  fireEvent.click(screen.getByLabelText(F.files));
  fireEvent.click(screen.getByLabelText(F.git));
  fireEvent.click(screen.getByLabelText(F.git));
  fireEvent.click(screen.getByRole('button', { name: F.save }));
  await waitFor(() => expect(onClose).toHaveBeenCalledTimes(1));
  expect(saves(bridge)[0]!.params).toEqual({
    stem: 'night-watch', name: 'Night Watch', description: 'Looks at the repo at night', tools: ['files'], instructions: 'Read the log.\n', replace: false,
  });
});

it('ответ exists: Rename и Replace; Replace шлёт replace=true', async () => {
  const bridge = createFakeBridge();
  let answer: 'exists' | 'saved' = 'exists';
  bridge.setHandler('agents.save', ({ stem }) => (answer === 'exists' ? { status: 'exists' } : { status: 'saved', id: `parley:${stem}` }));
  bridge.setHandler('agents.list', () => ({ dir: '/d', agents: [], invalid: [] }));
  const onClose = vi.fn();
  render(<AgentForm bridge={bridge} stem={null} onClose={onClose} />);
  fill();
  fireEvent.click(screen.getByRole('button', { name: F.save }));
  await screen.findByText(F.exists('night-watch'));
  expect(screen.getByRole('button', { name: F.rename })).toBeTruthy();
  expect(onClose).not.toHaveBeenCalled();
  answer = 'saved';
  fireEvent.click(screen.getByRole('button', { name: F.replace }));
  await waitFor(() => expect(onClose).toHaveBeenCalledTimes(1));
  expect(saves(bridge).map((call) => (call.params as { replace: boolean }).replace)).toEqual([false, true]);
});

it('Rename возвращает к полю имени файла; правка имени файла снимает «exists»', async () => {
  const bridge = createFakeBridge();
  bridge.setHandler('agents.save', () => ({ status: 'exists' }));
  render(<AgentForm bridge={bridge} stem={null} onClose={() => {}} />);
  fill();
  fireEvent.click(screen.getByRole('button', { name: F.save }));
  await screen.findByText(F.exists('night-watch'));
  fireEvent.click(screen.getByRole('button', { name: F.rename }));
  expect(document.activeElement).toBe(screen.getByLabelText(F.file));
  expect(screen.queryByText(F.exists('night-watch'))).toBeNull();
});

it('правка: агент грузится через agents.get, имя файла не меняется, save идёт с replace=true', async () => {
  const bridge = createFakeBridge();
  bridge.setHandler('agents.get', ({ stem }) => ({ agent: { stem, id: `parley:${stem}`, name: 'Old', description: 'Old desc', tools: ['git'], hash: 'h', instructions: 'Old body\n' } }));
  bridge.setHandler('agents.save', ({ stem }) => ({ status: 'saved', id: `parley:${stem}` }));
  bridge.setHandler('agents.list', () => ({ dir: '/d', agents: [], invalid: [] }));
  const onClose = vi.fn();
  render(<AgentForm bridge={bridge} stem="old-one" onClose={onClose} />);
  await waitFor(() => expect((screen.getByLabelText(F.name) as HTMLInputElement).value).toBe('Old'));
  const file = screen.getByLabelText(F.file) as HTMLInputElement;
  expect(file.value).toBe('old-one');
  expect(file.disabled).toBe(true);
  type(F.name, 'Renamed agent');
  expect(file.value).toBe('old-one');
  expect(screen.getByLabelText(F.git).getAttribute('data-state')).toBe('checked');
  fireEvent.click(screen.getByRole('button', { name: F.save }));
  await waitFor(() => expect(onClose).toHaveBeenCalledTimes(1));
  expect(saves(bridge)[0]!.params).toEqual({ stem: 'old-one', name: 'Renamed agent', description: 'Old desc', tools: ['git'], instructions: 'Old body\n', replace: true });
});

it('агента при правке уже нет: сообщение, поля не показаны', async () => {
  const bridge = createFakeBridge();
  bridge.setHandler('agents.get', () => ({ agent: null }));
  render(<AgentForm bridge={bridge} stem="gone" onClose={() => {}} />);
  expect((await screen.findByRole('alert')).textContent).toBe(F.gone);
  expect(screen.queryByLabelText(F.name)).toBeNull();
});

it('удаление спрашивает подтверждение, Cancel его снимает, подтверждение зовёт agents.delete', async () => {
  const bridge = createFakeBridge();
  bridge.setHandler('agents.get', ({ stem }) => ({ agent: { stem, id: `parley:${stem}`, name: 'Old', description: 'd', tools: [], hash: 'h', instructions: 'b' } }));
  bridge.setHandler('agents.delete', () => ({ ok: true }));
  bridge.setHandler('agents.list', () => ({ dir: '/d', agents: [], invalid: [] }));
  const onClose = vi.fn();
  render(<AgentForm bridge={bridge} stem="old-one" onClose={onClose} />);
  await screen.findByLabelText(F.name);
  fireEvent.click(screen.getByRole('button', { name: F.deleteAgent }));
  expect(screen.getByText(F.deleteConfirm('Old', 'old-one.md'))).toBeTruthy();
  expect(bridge.calls.some((call) => call.method === 'agents.delete')).toBe(false);
  fireEvent.click(screen.getByRole('button', { name: F.cancel }));
  expect(screen.queryByText(F.deleteConfirm('Old', 'old-one.md'))).toBeNull();
  fireEvent.click(screen.getByRole('button', { name: F.deleteAgent }));
  fireEvent.click(screen.getByRole('button', { name: F.deleteConfirmButton }));
  await waitFor(() => expect(onClose).toHaveBeenCalledTimes(1));
  expect(bridge.calls.find((call) => call.method === 'agents.delete')!.params).toEqual({ stem: 'old-one' });
});

it('подтверждение удаления называет сохранённое имя и файл, а не черновик поля', async () => {
  const bridge = createFakeBridge();
  bridge.setHandler('agents.get', ({ stem }) => ({ agent: { stem, id: `parley:${stem}`, name: 'Code reviewer', description: 'd', tools: [], hash: 'h', instructions: 'b' } }));
  render(<AgentForm bridge={bridge} stem="reviewer" onClose={() => {}} />);
  fireEvent.change(await screen.findByLabelText(F.name), { target: { value: 'Doc writer' } });
  fireEvent.click(screen.getByRole('button', { name: F.deleteAgent }));
  expect(screen.getByText(F.deleteConfirm('Code reviewer', 'reviewer.md'))).toBeTruthy();
  expect(screen.queryByText(/Doc writer/)).toBeNull();
});

it('ошибка хоста при сохранении: слова хоста; без слов — фраза по коду', async () => {
  const bridge = createFakeBridge();
  let message = 'The instructions are too long for this provider.';
  bridge.setHandler('agents.save', () => { throw Object.assign(new Error(message), { code: 'bad_request' }); });
  const onClose = vi.fn();
  render(<AgentForm bridge={bridge} stem={null} onClose={onClose} />);
  fill();
  fireEvent.click(screen.getByRole('button', { name: F.save }));
  expect((await screen.findByRole('alert')).textContent).toBe('The instructions are too long for this provider.');
  message = '';
  fireEvent.click(screen.getByRole('button', { name: F.save }));
  await waitFor(() => expect(screen.getByRole('alert').textContent).toBe(errorText('bad_request', S.errors.actions.saveAgent)));
  expect(onClose).not.toHaveBeenCalled();
});

it('ошибка хоста при удалении: слова хоста, форма остаётся', async () => {
  const bridge = createFakeBridge();
  bridge.setHandler('agents.get', ({ stem }) => ({ agent: { stem, id: `parley:${stem}`, name: 'Old', description: 'd', tools: [], hash: 'h', instructions: 'b' } }));
  bridge.setHandler('agents.delete', () => { throw Object.assign(new Error('Could not remove the file.'), { code: 'internal' }); });
  render(<AgentForm bridge={bridge} stem="old-one" onClose={() => {}} />);
  await screen.findByLabelText(F.name);
  fireEvent.click(screen.getByRole('button', { name: F.deleteAgent }));
  fireEvent.click(screen.getByRole('button', { name: F.deleteConfirmButton }));
  expect((await screen.findByRole('alert')).textContent).toBe('Could not remove the file.');
});

it('ошибка хоста при загрузке: слова хоста', async () => {
  const bridge = createFakeBridge();
  bridge.setHandler('agents.get', () => { throw Object.assign(new Error('The agent file is locked.'), { code: 'internal' }); });
  render(<AgentForm bridge={bridge} stem="x" onClose={() => {}} />);
  expect((await screen.findByRole('alert')).textContent).toBe('The agent file is locked.');
});

it('Back закрывает форму без вызова хоста', () => {
  const bridge = createFakeBridge();
  const onClose = vi.fn();
  render(<AgentForm bridge={bridge} stem={null} onClose={onClose} />);
  fireEvent.click(screen.getByRole('button', { name: F.back }));
  expect(onClose).toHaveBeenCalledTimes(1);
  expect(bridge.calls.length).toBe(0);
});
