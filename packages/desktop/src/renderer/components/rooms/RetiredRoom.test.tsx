import { afterEach, beforeEach, expect, it } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { useNewTaskDrafts } from '../../flow/NewTask.js';
import { useHostStore } from '../../store/host.js';
import { autonomousRoomPlan } from '../../test-utils/autonomous-plan.js';
import { createFakeBridge } from '../../test-utils/fake-bridge.js';
import { makeWork } from '../../test-utils/work-fixtures.js';
import { RetiredPlanCard } from './RetiredRoom.js';

beforeEach(() => useHostStore.setState({ connections: 1, status: { state: 'connected', hostVersion: 'test', methods: ['plans.cancel', 'tasks.create'] } }));
afterEach(() => { cleanup(); useNewTaskDrafts.setState({ requested: null }); });

it('«Закрыть план» спрашивает подтверждение и работает в архивном Workspace', async () => {
  const entry = makeWork('w-01'), bridge = createFakeBridge();
  entry.map.work.status = 'archived';
  bridge.setHandler('plans.cancel', () => ({ ok: true }));
  render(<RetiredPlanCard plan={autonomousRoomPlan()} entry={entry} bridge={bridge} />);
  fireEvent.click(screen.getByText('Close plan'));
  expect(bridge.calls).toHaveLength(0);
  fireEvent.click(screen.getByText('Confirm closing'));
  await waitFor(() => expect(bridge.calls).toHaveLength(1));
  expect(bridge.calls[0]).toMatchObject({ method: 'plans.cancel', params: { projectPath: entry.projectPath, workId: 'w-01', planId: 'pl-01', rev: 2 } });
});

it('«Создать задачу» просит Flow открыть форму с целью плана; старый хост не показывает кнопок без метода', () => {
  const entry = makeWork('w-01');
  render(<RetiredPlanCard plan={autonomousRoomPlan()} entry={entry} bridge={createFakeBridge()} />);
  fireEvent.click(screen.getByText('Create a task'));
  expect(useNewTaskDrafts.getState().requested).toEqual({ path: entry.projectPath, text: 'Recover' });
  cleanup();
  useHostStore.setState({ status: { state: 'connected', hostVersion: 'old', methods: [] } });
  render(<RetiredPlanCard plan={autonomousRoomPlan()} entry={entry} bridge={createFakeBridge()} />);
  expect(screen.queryByText('Close plan')).toBeNull();
  expect(screen.queryByText('Create a task')).toBeNull();
});
