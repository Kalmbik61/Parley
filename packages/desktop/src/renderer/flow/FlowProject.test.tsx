/** Форма новой задачи на странице Flow: «A team» и готовность движка (§7.8). */
import { DndContext } from '@dnd-kit/core';
import { act, cleanup, render, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it } from 'vitest';
import { useBoardStore } from '../board/board-store.js';
import { FlowBody } from '../layout/bodies/FlowBody.js';
import { useHostStore } from '../store/host.js';
import { createFakeBridge } from '../test-utils/fake-bridge.js';
import { useNewTaskDrafts } from './NewTask.js';

afterEach(() => {
  cleanup();
  useBoardStore.setState({ supported: false, slots: new Map() });
  useNewTaskDrafts.setState({ drafts: {}, requested: null });
  useHostStore.setState({ status: { state: 'connecting' } });
});

describe('FlowProject: «A team»', () => {
  it('форма, открытая до загрузки проекта, не говорит, что движок не готов, и проверяет его, когда проект пришёл', async () => {
    useBoardStore.setState({ supported: true, inboxPath: null, filter: { kind: 'project', path: '/p' }, slots: new Map([['/p', { live: true, snapshot: {
      projectPath: '/p', sharedProjectPath: '/p', version: 'v1', file: { relativePath: '.parley/backlog.md', exists: false }, rule: 'problems', diagnostics: [], suggestions: [], items: [],
    } }]]) });
    useHostStore.setState({ status: { state: 'connected', hostVersion: 'test', methods: ['tasks.list', 'tasks.flow.check'], features: [] } });
    useNewTaskDrafts.setState({ requested: { path: '/p', text: 'Ship it' } });
    const bridge = createFakeBridge();
    let listed: (page: unknown) => void = () => {};
    bridge.setHandler('tasks.list' as never, (() => new Promise(resolve => { listed = resolve; })) as never);
    bridge.setHandler('tasks.flow.check' as never, (async () => ({ problems: [] })) as never);
    render(<DndContext><FlowBody bridge={bridge} active /></DndContext>);
    const team = (): HTMLButtonElement => document.querySelector<HTMLButtonElement>('[data-who="team"]')!;
    await waitFor(() => expect(team()).toBeTruthy());
    expect(team().disabled).toBe(true);
    expect(document.querySelector('[data-team-reason]')).toBeNull();
    await act(async () => { listed({ projectId: 'p-1', seq: 1, orderVersions: { backlog: 0, 'in-progress': 0, review: 0, done: 0 }, tasks: [], nextCursor: null }); });
    await waitFor(() => expect(team().disabled).toBe(false));
  });
});
