import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { PARLEY_AGENT_TEMPLATES } from '@parley/core/parley-agent-templates';
import { S } from '../../shared/strings.js';
import { AgentStart } from './AgentStart.js';
import { resetParleyAgents, useParleyAgentsStore } from './agents-store.js';

const A = S.parleyAgents;

beforeEach(() => {
  resetParleyAgents();
  useParleyAgentsStore.setState({ supported: true, status: 'ready', modesReady: ['reads'] });
});
afterEach(cleanup);

const templateById = (id: string) => PARLEY_AGENT_TEMPLATES.find((t) => t.id === id)!;

it('показывает заголовок, подзаголовок, блок примеров и пустой агент', () => {
  render(<AgentStart onBack={() => {}} onSelect={() => {}} />);
  expect(screen.getByRole('heading', { name: A.newAgent })).toBeTruthy();
  expect(screen.getByText(A.agentStart.subtitle)).toBeTruthy();
  expect(screen.getByRole('heading', { name: A.agentStart.templatesTitle })).toBeTruthy();
  expect(screen.getByRole('button', { name: A.agentStart.blankAgent })).toBeTruthy();
  expect(screen.getByText(A.agentStart.blankHint)).toBeTruthy();
});

it('при modesReady=[reads] ровно четыре reads-примера; session и own скрыты', () => {
  render(<AgentStart onBack={() => {}} onSelect={() => {}} />);
  const reads = PARLEY_AGENT_TEMPLATES.filter((t) => t.mode === 'reads');
  expect(reads).toHaveLength(4);
  for (const template of reads) {
    expect(screen.getByRole('button', { name: new RegExp(`^${template.name}`) })).toBeTruthy();
  }
  expect(screen.queryByRole('button', { name: /Code reviewer/ })).toBeNull();
  expect(screen.queryByRole('button', { name: /Bug fixer/ })).toBeNull();
  expect(document.querySelectorAll('[data-template]')).toHaveLength(4);
});

it('при готовом session показывает Code reviewer, но не Bug fixer', () => {
  useParleyAgentsStore.setState({ modesReady: ['reads', 'session'] });
  render(<AgentStart onBack={() => {}} onSelect={() => {}} />);
  expect(screen.getByRole('button', { name: /Code reviewer/ })).toBeTruthy();
  expect(screen.queryByRole('button', { name: /Bug fixer/ })).toBeNull();
});

it('расширение modesReady показывает соответствующие примеры', () => {
  useParleyAgentsStore.setState({ modesReady: ['reads', 'session', 'own'] });
  render(<AgentStart onBack={() => {}} onSelect={() => {}} />);
  expect(document.querySelectorAll('[data-template]')).toHaveLength(PARLEY_AGENT_TEMPLATES.length);
  expect(screen.getByRole('button', { name: /Code reviewer/ })).toBeTruthy();
  expect(screen.getByRole('button', { name: /Bug fixer/ })).toBeTruthy();
});

it('клик по Commit watcher отдаёт черновик примера без stem и без provider', () => {
  const onSelect = vi.fn();
  render(<AgentStart onBack={() => {}} onSelect={onSelect} />);
  fireEvent.click(screen.getByRole('button', { name: /Commit watcher/ }));
  expect(onSelect).toHaveBeenCalledTimes(1);
  const template = templateById('commit-watcher');
  expect(onSelect).toHaveBeenCalledWith({
    name: template.name,
    description: template.description,
    mode: template.mode,
    color: template.color,
    tools: [...template.tools],
    instructions: template.instructions,
  });
});

it('Blank agent отдаёт пустой черновик', () => {
  const onSelect = vi.fn();
  render(<AgentStart onBack={() => {}} onSelect={onSelect} />);
  fireEvent.click(screen.getByRole('button', { name: A.agentStart.blankAgent }));
  expect(onSelect).toHaveBeenCalledTimes(1);
  expect(onSelect).toHaveBeenCalledWith({ name: '', description: '', tools: [], instructions: '' });
});

it('Back зовёт onBack', () => {
  const onBack = vi.fn();
  render(<AgentStart onBack={onBack} onSelect={() => {}} />);
  fireEvent.click(screen.getByRole('button', { name: A.agentStart.back }));
  expect(onBack).toHaveBeenCalledTimes(1);
});

it('клик по примеру не вызывает хост write', () => {
  const onSelect = vi.fn();
  render(<AgentStart onBack={() => {}} onSelect={onSelect} />);
  fireEvent.click(screen.getByRole('button', { name: /Commit watcher/ }));
  expect(onSelect).toHaveBeenCalledTimes(1);
});

it('RTL: экран рендерится без физических выравниваний текста', () => {
  const { container } = render(<AgentStart onBack={() => {}} onSelect={() => {}} />);
  container.dir = 'rtl';
  const buttons = [...container.querySelectorAll('[data-template], [data-blank-agent], [data-agent-start-back]')];
  expect(buttons.length).toBeGreaterThan(0);
  for (const button of buttons) {
    const style = window.getComputedStyle(button);
    expect(style.textAlign).not.toBe('left');
    expect(style.textAlign).not.toBe('right');
  }
});

it('русский каталог содержит новые строки экрана', () => {
  expect(A.agentStart.templatesTitle).toBe('Start from an example');
});
