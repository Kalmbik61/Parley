import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { S } from '../../shared/strings.js';
import { makeSchedule } from '../parley-agents/fixtures.js';
import { resetParleyAgents, useParleyAgentsStore } from '../parley-agents/agents-store.js';
import { useHostStore } from '../store/host.js';
import { AgentsNavItem } from './AgentsNavItem.js';

const connected = (methods: string[]): void =>
  useHostStore.setState({ status: { state: 'connected', hostVersion: '0.0.0-test', methods } });

afterEach(() => {
  cleanup();
  resetParleyAgents();
  useHostStore.setState({ status: { state: 'connecting' } });
});

it('хост с agents.list: пункт есть, клик открывает вкладку', () => {
  connected(['agents.list']);
  const onOpen = vi.fn();
  render(<AgentsNavItem onOpen={onOpen} className="row" />);
  fireEvent.click(screen.getByRole('button', { name: S.parleyAgents.title }));
  expect(onOpen).toHaveBeenCalledTimes(1);
});

it('хост без agents.list: пункта нет', () => {
  connected(['works.list']);
  render(<AgentsNavItem onOpen={() => {}} className="row" />);
  expect(screen.queryByRole('button')).toBeNull();
});

it('связь появилась позже: пункт возникает без перезагрузки', () => {
  useHostStore.setState({ status: { state: 'connecting' } });
  render(<AgentsNavItem onOpen={() => {}} className="row" />);
  expect(screen.queryByRole('button')).toBeNull();
  act(() => connected(['agents.list']));
  expect(screen.getByRole('button', { name: S.parleyAgents.title })).toBeTruthy();
});

const waitingRows = [
  makeSchedule('a'),
  makeSchedule('b', { state: 'paused', pauseReason: 'human' }),
  makeSchedule('c', { state: 'paused', pauseReason: 'failures' }),
  makeSchedule('d', { state: 'paused', pauseReason: 'agent-changed' }),
];

it('счётчик слева — число расписаний, ставших на паузу не по слову человека', () => {
  connected(['agents.list', 'agents.schedules']);
  useParleyAgentsStore.setState({ schedules: waitingRows });
  render(<AgentsNavItem onOpen={() => {}} className="row" />);
  const badge = document.querySelector('[data-agents-waiting]') as HTMLElement;
  expect(badge.textContent).toBe('2');
  expect(badge.getAttribute('aria-label')).toBe(S.parleyAgents.schedules.waiting(2));
});

it('ноль — счётчика нет; активные и поставленные человеком в счёт не идут', () => {
  connected(['agents.list', 'agents.schedules']);
  useParleyAgentsStore.setState({ schedules: waitingRows.slice(0, 2) });
  render(<AgentsNavItem onOpen={() => {}} className="row" />);
  expect(document.querySelector('[data-agents-waiting]')).toBeNull();
});

it('хост без agents.schedules: счётчика нет, даже если в сторе что-то осталось', () => {
  connected(['agents.list']);
  useParleyAgentsStore.setState({ schedules: waitingRows });
  render(<AgentsNavItem onOpen={() => {}} className="row" />);
  expect(document.querySelector('[data-agents-waiting]')).toBeNull();
});

it('счётчик меняется вместе со стором без перезагрузки', () => {
  connected(['agents.list', 'agents.schedules']);
  render(<AgentsNavItem onOpen={() => {}} className="row" />);
  expect(document.querySelector('[data-agents-waiting]')).toBeNull();
  act(() => { useParleyAgentsStore.setState({ schedules: waitingRows }); });
  expect(document.querySelector('[data-agents-waiting]')?.textContent).toBe('2');
});
