/** Плашка перевода: оборванный перенос открывает диалог, увиденная внешняя правка больше не показывается. */
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { S } from '../../shared/strings.js';
import { TransitionBanner } from './TransitionBanner.js';

afterEach(() => { cleanup(); localStorage.clear(); });

const state = {
  projectId: 'p', projectPath: '/p', mode: 'db', inbox: null,
  interrupted: { to: 'files', checkId: 'c', problems: [] },
  external: [{ kind: 'edited', path: '/p/board.json', number: 'b-001', title: 'Task', digest: 'a'.repeat(64) }],
};
const bridge = (value: unknown) => ({ call: vi.fn(async () => value) as never, on: vi.fn(() => () => {}) });
const shown = async (value: unknown, onReview = vi.fn()) => {
  const view = render(<TransitionBanner bridge={bridge(value)} projectPath="/p" onReview={onReview} />);
  await act(async () => {});
  return { view, onReview };
};

describe('TransitionBanner', () => {
  it('оборванный перевод и внешняя правка: кнопка открывает разбор, «увидел» переживает повторное открытие', async () => {
    const first = await shown(state);
    fireEvent.click(screen.getByText(S.board.transition.review));
    expect(first.onReview).toHaveBeenCalledWith('files');
    fireEvent.click(screen.getByText(S.board.transition.seen));
    expect(screen.queryByText(S.board.transition.externalTitle)).toBeNull();
    first.view.unmount();
    await shown({ ...state, interrupted: null });
    expect(screen.queryByRole('status')).toBeNull();
  });
});
