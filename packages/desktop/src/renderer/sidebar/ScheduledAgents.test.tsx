// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import type { ScheduleView } from '@parley/protocol';
import { createFakeBridge } from '../test-utils/fake-bridge.js';
import { useParleyAgentsStore } from '../parley-agents/agents-store.js';
import { ScheduledAgents } from './ScheduledAgents.js';

afterEach(() => { cleanup(); useParleyAgentsStore.setState({ schedules: [], agents: [] }); });

const row = (id: string, workId: string, patch: Partial<ScheduleView> = {}): ScheduleView => ({
  id, agent: 'a', agentName: `Agent ${id}`, name: null, projectPath: '/p', workId, task: 't', kind: 'timer', when: null,
  everyMinutes: 30, state: 'active', nextDueAt: '2030-01-01T10:00:00.000Z', expiresAt: '2031-01-01T00:00:00.000Z',
  running: false, lastRun: null, ...patch,
} as ScheduleView);

it('показывает только расписания своей работы и не открывает карточку кликом', () => {
  useParleyAgentsStore.setState({ schedules: [row('s1', 'w-1', { state: 'paused' }), row('s2', 'w-2')] });
  const card = vi.fn();
  render(<div onClick={card}><ScheduledAgents bridge={createFakeBridge()} projectPath="/p" canAdd={false}
    map={{ work: { id: 'w-1', title: 'One' } as never }} /></div>);
  expect(screen.queryByText('Agent s2')).toBeNull();
  const button = screen.getByRole('button', { name: /Agent s1/ });
  // Пауза — без времени следующего запуска.
  expect(button.textContent).not.toMatch(/\d:\d\d/);
  // Модель не названа нигде — только вендор.
  expect(button.querySelector('[data-agent-provider-text]')?.textContent).not.toContain('·');
  fireEvent.click(button);
  expect(card).not.toHaveBeenCalled();
});

it('расписание без своей модели показывает модель агента того же провайдера', () => {
  useParleyAgentsStore.setState({
    agents: [{ stem: 'a', provider: 'claude', model: 'opus' } as never],
    schedules: [row('s1', 'w-1', { provider: 'claude', model: null })],
  });
  render(<ScheduledAgents bridge={createFakeBridge()} projectPath="/p" canAdd={false}
    map={{ work: { id: 'w-1', title: 'One' } as never }} />);
  expect(screen.getByRole('button', { name: /Agent s1/ }).querySelector('[data-agent-provider-text]')?.textContent).toBe('claude · opus');
});
