/** Вкладка Flow (этап 6, 6.2а): внутри прежняя доска, на проекте в файлах — без изменений. */
import { DndContext } from '@dnd-kit/core';
import { act, cleanup, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it } from 'vitest';
import { S } from '../../../shared/strings.js';
import { useBoardStore } from '../../board/board-store.js';
import { useHostStore } from '../../store/host.js';
import { createFakeBridge } from '../../test-utils/fake-bridge.js';
import { tabMeta } from '../tab-meta.js';
import { FlowBody } from './FlowBody.js';

afterEach(() => { cleanup(); useBoardStore.setState({ supported: false, slots: new Map() }); });

describe('FlowBody', () => {
  it('показывает прежнюю доску; без поддержки хоста — её же сообщение', () => {
    const view = render(<FlowBody bridge={createFakeBridge()} active />);
    expect(screen.getByText(S.board.unavailable)).toBeTruthy();
    view.unmount();
    useBoardStore.setState({ supported: true });
    render(<FlowBody bridge={createFakeBridge()} active />);
    expect(screen.getByRole('heading', { name: S.board.title })).toBeTruthy();
    expect(screen.getByRole('region', { name: S.board.columns.review })).toBeTruthy();
  });

  it('пока пустой проект переезжает в базу, прежней доски с формой нет: набранное в ней пропало бы', async () => {
    useBoardStore.setState({ supported: true, inboxPath: null, filter: { kind: 'project', path: '/p' }, slots: new Map([['/p', { live: true, snapshot: {
      projectPath: '/p', sharedProjectPath: '/p', version: 'v1', file: { relativePath: '.parley/backlog.md', exists: false }, rule: 'problems', diagnostics: [], suggestions: [], items: [],
    } }]]) });
    useHostStore.setState({ status: { state: 'connected', hostVersion: 'test', methods: ['tasks.list', 'tasks.transition.get', 'tasks.transition.run'], features: [] } });
    const bridge = createFakeBridge();
    let answer: (state: unknown) => void = () => {};
    bridge.setHandler('tasks.transition.get' as never, (() => new Promise(resolve => { answer = resolve; })) as never);
    render(<DndContext><FlowBody bridge={bridge} active /></DndContext>);
    expect(screen.getByText(S.flow.loading)).toBeTruthy();
    expect(screen.queryByRole('combobox', { name: S.board.filter })).toBeNull();
    // Переводить нечего или нельзя — доска возвращается.
    await act(async () => { answer({ mode: 'files', interrupted: null, returned: true }); });
    expect(screen.getByRole('combobox', { name: S.board.filter })).toBeTruthy();
    useHostStore.setState({ status: { state: 'connecting' } });
  });

  it('вкладка называется Flow', () => {
    expect(tabMeta({ kind: 'flow', id: 'flow' }, null).title).toBe('Flow');
  });
});
