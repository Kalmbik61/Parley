/** Вкладка Flow (этап 6, 6.2а): внутри прежняя доска, на проекте в файлах — без изменений. */
import { cleanup, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it } from 'vitest';
import { S } from '../../../shared/strings.js';
import { useBoardStore } from '../../board/board-store.js';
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

  it('вкладка называется Flow', () => {
    expect(tabMeta({ kind: 'flow', id: 'flow' }, null).title).toBe('Flow');
  });
});
