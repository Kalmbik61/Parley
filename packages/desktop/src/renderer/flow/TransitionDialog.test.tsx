/** Диалог перехода задач в базу и обратно (5.4б.3). */
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { TaskTransitionCheck, TaskTransitionState } from '@parley/protocol';
import { S } from '../../shared/strings.js';
import { createFakeBridge } from '../test-utils/fake-bridge.js';
import { TransitionDialog } from './TransitionDialog.js';

const T = S.board.transition;
const ready: TaskTransitionCheck = {
  projectId: 'p1', projectPath: '/p', to: 'db', state: 'ready', checkId: 'c1', cards: { total: 3, backlog: 1, 'in-progress': 1, review: 1, done: 0 },
  suggestions: 0, files: ['/p/docs/suggestions.json'], notices: [], problems: [], blockers: [], inbox: null,
};
const blocked: TaskTransitionCheck = { ...ready, state: 'blocked', checkId: null, blockers: [{ code: 'session-live', projectPath: '/p', sessionId: 's-01' }] };
const state: TaskTransitionState = { projectId: 'p1', projectPath: '/p', mode: 'files', interrupted: null, external: [], inbox: null };

function show(checks: TaskTransitionCheck[], extra: { run?: () => unknown; check?: () => never; external?: TaskTransitionState['external'] } = {}) {
  const bridge = createFakeBridge();
  const check = vi.fn<(params: unknown) => Promise<TaskTransitionCheck>>(async () => extra.check?.() ?? (checks.length > 1 ? checks.shift()! : checks[0]!));
  const run = vi.fn(async () => extra.run?.() as never);
  bridge.setHandler('tasks.transition.check', check);
  bridge.setHandler('tasks.transition.run', run);
  bridge.setHandler('tasks.transition.get', () => ({ ...state, external: extra.external ?? [] }));
  const onClose = vi.fn();
  const { unmount } = render(<TransitionDialog open onClose={onClose} bridge={bridge} projectPath="/p" to={checks[0]?.to ?? 'db'} />);
  return { check, run, onClose, unmount };
}
const confirm = (): HTMLButtonElement | null => document.querySelector('[data-confirm]');
const again = (): void => { fireEvent.click(screen.getByRole('button', { name: T.checkAgain })); };
const settled = (): Promise<void> => waitFor(() => expect((document.querySelector('[data-check]') as HTMLButtonElement).disabled).toBe(false));
afterEach(cleanup);

describe('переход задач', () => {
  it('показывает, что изменится; отмена ничего не меняет', async () => {
    const { run, onClose } = show([ready]);
    await waitFor(() => expect(confirm()).not.toBeNull());
    expect(document.querySelector('[data-counts]')?.textContent).toBe(`${T.cards(3)}: Backlog 1 · In progress 1 · Review 1 · Done 0`);
    fireEvent.click(screen.getByRole('button', { name: S.common.cancel }));
    expect(onClose).toHaveBeenCalled();
    expect(run).not.toHaveBeenCalled();
  });

  it('занятый проект не переводится; после освобождения видно, что изменилось, и можно подтвердить', async () => {
    const { run } = show([blocked, ready], { run: () => ({ state: 'done', receipt: { id: 'c1', projectId: 'p1', to: 'db', at: '2026-12-25', cards: 3 } }) });
    await settled();
    expect(document.querySelector('[data-blocker]')?.textContent).toContain('s-01');
    expect(confirm()).toBeNull();
    again();
    await waitFor(() => expect(confirm()).not.toBeNull());
    expect(document.querySelector('[data-changes]')?.textContent).toContain(T.gone(''));
    fireEvent.click(confirm()!);
    fireEvent.click(confirm()!);
    await waitFor(() => expect(screen.getByText(T.done(3, T.place.db))).toBeTruthy());
    expect(run).toHaveBeenCalledTimes(1);
  });

  it('отказ хоста: ничего не переведено, показана разница и новая сверка подтверждается своим id', async () => {
    const next = { ...ready, checkId: 'c2', cards: { ...ready.cards!, total: 4, backlog: 2 } };
    const results = [{ state: 'refused', check: next }, { state: 'done', receipt: { id: 'c2', projectId: 'p1', to: 'db', at: '', cards: 4 } }];
    const { run } = show([ready, next], { run: () => results.shift() });
    await waitFor(() => expect(confirm()).not.toBeNull());
    fireEvent.click(confirm()!);
    await waitFor(() => expect(screen.getByText(T.refused)).toBeTruthy());
    expect(document.querySelector('[data-changes]')?.textContent).toContain(`${T.total}: 3 → 4`);
    await settled();
    fireEvent.click(confirm()!);
    await waitFor(() => expect(run).toHaveBeenLastCalledWith({ projectId: 'p1', checkId: 'c2' }));
  });

  it('решения по умолчанию ничего не делают; выбранное уходит в сверку и снимается обратно', async () => {
    const problems: TaskTransitionCheck = { ...ready, to: 'files', state: 'blocked', checkId: null,
      problems: [{ code: 'column-without-owner', number: 'b-002', detail: 'Card' }, { code: 'source-changed', path: '/p/b.md', detail: 'a'.repeat(64) }] };
    const { check } = show([problems, { ...problems, state: 'ready', checkId: 'c3', problems: [] }]);
    await settled();
    const boxes = screen.getAllByRole('checkbox') as HTMLInputElement[];
    expect(boxes.map(box => box.checked)).toEqual([false, false]);
    expect(check).toHaveBeenLastCalledWith({ projectPath: '/p', to: 'files' });
    fireEvent.click(screen.getByRole('checkbox', { name: T.ownerless }));
    await settled();
    expect(check).toHaveBeenLastCalledWith({ projectPath: '/p', to: 'files', decisions: { ownerless: 'backlog' } });
    fireEvent.click(screen.getByRole('checkbox', { name: T.ownerless }));
    await settled();
    expect(check).toHaveBeenLastCalledWith({ projectPath: '/p', to: 'files' });
  });

  it('пропавшая карточка и потери при возврате названы; внешняя сдача видна', async () => {
    show([{ ...ready, to: 'files', problems: [{ code: 'card-missing', number: 'b-007' }], state: 'blocked', checkId: null,
      notices: [{ code: 'field-lost', field: 'priority', total: 7, cards: [{ number: 'b-001', title: 'One' }] }] }],
    { external: [{ kind: 'submitted', path: '/p/board.json', number: 'b-001', title: 'One', digest: 'b'.repeat(64) }] });
    await settled();
    expect(screen.getByRole('checkbox', { name: T.remove('b-007') })).toBeTruthy();
    expect(screen.getByText(T.lostTitle)).toBeTruthy();
    expect(document.body.textContent).toContain(`${T.field.priority} · ${T.cards(7)}`);
    expect(document.querySelector('[data-external]')?.textContent).toContain(T.external.submitted);
  });

  it('оборванный перенос в файлы заканчивают: где сохранённый файл; кнопка доступна и при помехе, и без причины', async () => {
    const broken: TaskTransitionCheck = { ...ready, to: 'files', state: 'interrupted', checkId: 'c9', cards: null,
      problems: [{ code: 'source-changed', path: '/p/b.md', detail: 'c'.repeat(64), saved: '/saved/b.md' }] };
    const results = [{ state: 'refused', check: broken }, { state: 'done', receipt: { id: 'c9', projectId: 'p1', to: 'files', at: '', cards: 3 } }];
    const { run } = show([broken, { ...broken, problems: [] }], { run: () => results.shift() });
    await waitFor(() => expect(confirm()?.textContent).toBe(T.finish.files));
    expect(document.body.textContent).toContain('/saved/b.md');
    expect(screen.queryByRole('checkbox')).toBeNull();
    expect(confirm()!.disabled).toBe(false);
    fireEvent.click(confirm()!);
    await waitFor(() => expect(screen.getByRole('alert').textContent).toBe(T.stillBroken));
    fireEvent.click(confirm()!);
    await waitFor(() => expect(screen.getByText(T.done(3, T.place.files))).toBeTruthy());
    expect(run).toHaveBeenLastCalledWith({ projectId: 'p1', checkId: 'c9' });
  });

  it('оборванный перенос в базу отменяют; свежая сверка — не ошибка, её подтверждают заново', async () => {
    const results = [{ state: 'refused', check: ready }, { state: 'done', receipt: { id: 'c1', projectId: 'p1', to: 'db', at: '', cards: 3 } }];
    show([{ ...ready, state: 'interrupted', cards: null }, ready], { run: () => results.shift() });
    await waitFor(() => expect(confirm()?.textContent).toBe(T.finish.db));
    fireEvent.click(confirm()!);
    await waitFor(() => expect(confirm()?.textContent).toBe(T.confirm.db));
    await waitFor(() => expect(screen.getByText(T.cancelled)).toBeTruthy());
    expect(screen.queryByRole('alert')).toBeNull();
  });

  it('ошибка сверки оставляет только повтор', async () => {
    const bridge = createFakeBridge();
    bridge.setHandler('tasks.transition.check', () => { throw new Error('host is gone'); });
    render(<TransitionDialog open onClose={vi.fn()} bridge={bridge} projectPath="/p" to="db" />);
    await waitFor(() => expect(screen.getByRole('alert').textContent).toContain('host is gone'));
    expect(confirm()).toBeNull();
  });

  it('отказ хоста: своя фраза по коду, незнакомый код виден вместе с текстом', async () => {
    const refusal = (code: string) => () => { throw Object.assign(new Error('host text'), { code: 'conflict', data: { code } }); };
    const known = show([], { check: refusal('task-forbidden') });
    await waitFor(() => expect(screen.getByRole('alert').textContent).toBe(T.failure['task-forbidden']));
    known.unmount();
    show([], { check: refusal('something-new') });
    await waitFor(() => expect(screen.getByRole('alert').textContent).toBe(`${T.failed} something-new: host text`));
  });

  it('возврат в файлы: до подтверждения видно, что правки заменятся и где будет прежний файл', async () => {
    const edited: TaskTransitionCheck = { ...ready, to: 'files', state: 'blocked', checkId: null, problems: [{ code: 'source-changed', path: '/p/b.md', detail: 'c'.repeat(64) }] };
    show([edited, { ...ready, to: 'files', copies: [{ path: '/p/b.md', saved: '/home/task-transfers/c2.backlog.md' }] }]);
    const box = await screen.findByRole('checkbox');
    expect(document.querySelector('[data-copy]')).toBeNull();
    fireEvent.click(box);
    await waitFor(() => expect(document.querySelector('[data-copy]')?.textContent).toBe(`${T.copyReplaced('/p/b.md')} /home/task-transfers/c2.backlog.md`));
    expect(confirm()).not.toBeNull();
  });
});
