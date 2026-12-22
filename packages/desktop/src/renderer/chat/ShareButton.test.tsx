/** @vitest-environment jsdom */
import { act, cleanup, render, screen } from '@testing-library/react';
import { afterEach, expect, it } from 'vitest';
import { useHostStore } from '../store/host.js';
import { useWorksStore } from '../store/works.js';
import { makeSession, makeWork } from '../test-utils/work-fixtures.js';
import { ShareButton } from './ShareButton.js';

const ref = { projectPath: '/tmp/synthetic-project', workId: 'w-test', sessionId: 's-test' };
const put = (status: 'active' | 'archived'): void => useWorksStore.setState({
  entries: [makeWork(ref.workId, { projectPath: ref.projectPath, status, sessions: [makeSession(ref.sessionId, 'Synthetic session')] })],
});

afterEach(cleanup);

it('is offered for an ordinary session and leaves once its work is archived', () => {
  useHostStore.setState({ status: { state: 'connected', hostVersion: 'test', methods: ['link.create'] } });
  put('active');
  render(<ShareButton sessionRef={ref} />);
  expect(screen.getByRole('button', { name: 'Share' })).toBeTruthy();
  act(() => put('archived'));
  expect(screen.queryByRole('button', { name: 'Share' })).toBeNull();
});
