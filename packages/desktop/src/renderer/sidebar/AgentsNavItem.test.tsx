import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { S } from '../../shared/strings.js';
import { useHostStore } from '../store/host.js';
import { AgentsNavItem } from './AgentsNavItem.js';

const connected = (methods: string[]): void =>
  useHostStore.setState({ status: { state: 'connected', hostVersion: '0.0.0-test', methods } });

afterEach(() => {
  cleanup();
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
