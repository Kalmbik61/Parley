import { cleanup, render, screen } from '@testing-library/react';
import { afterEach, expect, it } from 'vitest';
import { S } from '../../shared/strings.js';
import { createFakeBridge } from '../test-utils/fake-bridge.js';
import { AgentsView } from './AgentsView.js';

afterEach(cleanup);

it('вид вкладки Agents показывает заголовок', () => {
  render(<AgentsView bridge={createFakeBridge()} />);
  expect(screen.getByRole('heading', { name: S.parleyAgents.title })).toBeTruthy();
});
