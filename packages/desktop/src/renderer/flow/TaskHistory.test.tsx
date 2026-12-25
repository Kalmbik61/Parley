import { expect, it } from 'vitest';
import type { TaskEventView } from '@parley/protocol';
import { S } from '../../shared/strings.js';
import { eventText } from './TaskHistory.js';

const event = (kind: TaskEventView['kind'], data: Record<string, unknown>, toColumn: TaskEventView['toColumn'] = null): TaskEventView =>
  ({ seq: 1, at: '2026-12-26T00:00:00.000Z', actor: 'human', kind, data, toColumn, fromColumn: null }) as TaskEventView;

it('история называет исполнителя и роль по-человечески и показывает замечание возврата', () => {
  expect(eventText(event('assigned', { taken: 'w-0001/s-01' }), () => 'S01 Developer')).toBe(S.flow.history.taken('S01 Developer'));
  expect(eventText(event('attempt-started', { agent: { role: 'builtin:developer' } }))).toBe(S.flow.history.started('Developer'));
  expect(eventText(event('column', { decision: 'return', note: 'No tests' }, 'in-progress'))).toBe(S.flow.history.returned(S.board.columns.inProgress, 'No tests'));
});
