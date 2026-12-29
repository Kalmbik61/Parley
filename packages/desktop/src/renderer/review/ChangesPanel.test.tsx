/**
 * Кусок 8.2b, тесты 1–8 и 10: вкладка «Изменения» — главная кнопка, слияние, просьба агенту,
 * секции, pending, ошибки в теле, старый хост, «Discard worktree…», сессия шапки; перенос —
 * состояние после отброшенного worktree.
 */

import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { toast } from 'sonner';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { MergeCheck, ProjectChanges, WindowWorkEntry, WorktreeDiff } from '@parley/core';
import { refKey } from '@parley/protocol';
import type { TabSpec } from '../../shared/layout-types.js';
import { EMPTY_HISTORY } from '../layout/history.js';
import { tabId } from '../layout/ids.js';
import { useLayoutStore } from '../layout/store.js';
import { emptyLayout, groups, openTab } from '../layout/tree.js';
import { BASELINE_METHODS, REQUIRED_METHODS } from '../lib/capabilities.js';
import { useActivityStore } from '../store/activity.js';
import { useHostStore } from '../store/host.js';
import { useUiStore } from '../store/ui.js';
import type { SendWithToastDeps } from '../terminal/send.js';
import { createFakeBridge, type FakeBridge } from '../test-utils/fake-bridge.js';
import { activityMap, makeActivity, makeSession, makeWork } from '../test-utils/work-fixtures.js';
import { bufferKey, initialBuffer } from '../files/buffer.js';
import { useFilesStore } from '../files/store.js';
import { ChangesPanel } from './ChangesPanel.js';
import { useReviewStore } from './store.js';

vi.mock('sonner', () => ({ toast: Object.assign(vi.fn(), { error: vi.fn() }) }));

const KEY = '/tmp/proj w-a';
const COMMIT = { hash: 'b'.repeat(40), subject: 'feat: add a', author: 'agent', at: '2026-09-27T09:00:00Z' };
const WORKTREE = { path: '/tmp/wt/s-02', branch: 'harnas/w-a/s02', base: 'master', createdAt: '2026-09-27T08:00:00Z' };

function diff(patch: Partial<WorktreeDiff> = {}): WorktreeDiff {
  return {
    patch: '',
    files: [],
    uncommitted: false,
    baseCheckout: '/tmp/proj',
    baseDirty: false,
    mergeBase: 'a'.repeat(40),
    stats: { additions: 0, deletions: 0 },
    commits: [],
    uncommittedPaths: [],
    ...patch,
  };
}

const file = (path: string, additions = 1, deletions = 0): WorktreeDiff['files'][number] => ({ path, status: 'M', oldPath: null, additions, deletions });

function project(patch: Partial<ProjectChanges> = {}): ProjectChanges {
  return { patch: '', files: [], stats: { additions: 0, deletions: 0 }, branch: 'master', ...patch };
}

function work(sessions = [
  makeSession('s-02', 'two', { worktree: WORKTREE }),
  makeSession('s-03', 'three', { worktree: { ...WORKTREE, path: '/tmp/wt/s-03', branch: 'harnas/w-a/s03' } }),
  makeSession('s-04', 'four'),
]): WindowWorkEntry {
  return makeWork('w-a', { projectPath: '/tmp/proj', sessions });
}

const term = (sessionId: string): TabSpec => ({ kind: 'terminal', id: tabId.terminal(sessionId), sessionId });

let bridge: FakeBridge;
let sendDeps: SendWithToastDeps;

function count(method: string): number {
  return bridge.calls.filter((call) => call.method === method).length;
}

function params(method: string): unknown[] {
  return bridge.calls.filter((call) => call.method === method).map((call) => call.params);
}

/** Раскладка работы с терминалом сессии в фокусе. */
function focus(sessionId: string): void {
  useLayoutStore.setState({
    activeWorkKey: KEY,
    layouts: { [KEY]: openTab(emptyLayout(), term(sessionId)) },
    hydrated: { [KEY]: true },
  });
}

function renderPanel(entry: WindowWorkEntry = work()): ReturnType<typeof render> {
  return render(<ChangesPanel bridge={bridge} workKey={KEY} entry={entry} sendDeps={sendDeps} />);
}

async function flush(): Promise<void> {
  await act(async () => {
    await Promise.resolve();
    await Promise.resolve();
  });
}

function setWorking(sessionId: string): void {
  useActivityStore.setState({ byRef: activityMap([makeActivity({ projectPath: '/tmp/proj', workId: 'w-a', sessionId }, 'working')]) });
}

function dialog(): HTMLElement {
  return screen.getByRole('dialog');
}

/**
 * jsdom не считает раскладку: высота прокрутчика строк — 0, и виртуальный список после первого
 * замера пуст. Прокрутчику `data-rows-scroll` — 600px, как экран (раунд fix-final-c, п. 1).
 */
function mockRowsScrollHeight(): () => void {
  const original = Object.getOwnPropertyDescriptor(HTMLElement.prototype, 'offsetHeight');
  Object.defineProperty(HTMLElement.prototype, 'offsetHeight', {
    configurable: true,
    get(this: HTMLElement) {
      return this.hasAttribute('data-rows-scroll') ? 600 : 0;
    },
  });
  return () => {
    if (original !== undefined) Object.defineProperty(HTMLElement.prototype, 'offsetHeight', original);
  };
}
let restoreRowsScroll: () => void = () => {};

beforeEach(() => {
  restoreRowsScroll = mockRowsScrollHeight();
  bridge = createFakeBridge();
  sendDeps = { bridge, session: () => null, openSession: vi.fn() };
  bridge.setHandler('worktrees.diff', () => diff());
  bridge.setHandler('worktrees.mergeCheck', (): MergeCheck => ({ status: 'clean' }));
  bridge.setHandler('changes.project', () => project());
  bridge.setHandler('worktrees.commit', () => ({ commit: 'c'.repeat(40) }));
  bridge.setHandler('changes.commitProject', () => ({ commit: 'c'.repeat(40) }));
  bridge.setHandler('worktrees.discard', () => ({ ok: true as const }));
  useHostStore.getState().init(bridge);
  bridge.setHostMethods([...REQUIRED_METHODS]);
  useActivityStore.setState({ byRef: {} });
  useReviewStore.setState({ changesSession: {}, revealed: {}, discarded: {} });
  useUiStore.setState((state) => ({ dialogs: { ...state.dialogs, restartHost: false } }));
  useLayoutStore.setState({ activeWorkKey: KEY, layouts: {}, hydrated: {}, pending: {}, history: EMPTY_HISTORY, mru: {}, navigating: false });
  focus('s-02');
  vi.mocked(toast).mockClear();
  vi.mocked(toast.error).mockClear();
  vi.spyOn(console, 'warn').mockImplementation(() => {});
});

afterEach(() => {
  restoreRowsScroll();
  cleanup();
  vi.restoreAllMocks();
  useHostStore.setState({ status: { state: 'connecting' } });
});

describe('PrimaryAction (тест 1)', () => {
  it('пустое сообщение — неактивна только кнопка коммита; Merge into master активна без поля', async () => {
    bridge.setHandler('worktrees.diff', () => diff({ uncommitted: true, files: [file('a.ts')], uncommittedPaths: ['a.ts'] }));
    renderPanel();
    const commit = await screen.findByRole('button', { name: 'Commit' });
    expect((commit as HTMLButtonElement).disabled).toBe(true);
    fireEvent.change(screen.getByPlaceholderText('Commit message'), { target: { value: 'fix' } });
    expect((commit as HTMLButtonElement).disabled).toBe(false);
    cleanup();

    bridge.setHandler('worktrees.diff', () => diff({ commits: [COMMIT], files: [file('a.ts')] }));
    renderPanel();
    const merge = await screen.findByRole('button', { name: 'Merge into master' });
    expect((merge as HTMLButtonElement).disabled).toBe(false);
    expect(screen.queryByPlaceholderText('Commit message')).toBeNull();
  });

  it('commit вне working — worktrees.commit без вопроса; затем worktrees.diff сразу, мимо дросселя', async () => {
    bridge.setHandler('worktrees.diff', () => diff({ uncommitted: true, files: [file('a.ts')], uncommittedPaths: ['a.ts'] }));
    renderPanel();
    await screen.findByRole('button', { name: 'Commit' });
    expect(count('worktrees.diff')).toBe(1);
    fireEvent.change(screen.getByPlaceholderText('Commit message'), { target: { value: '  fix a  ' } });
    fireEvent.click(screen.getByRole('button', { name: 'Commit' }));
    await flush();
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(params('worktrees.commit')).toEqual([{ ref: { projectPath: '/tmp/proj', workId: 'w-a', sessionId: 's-02' }, message: 'fix a' }]);
    // Дроссель 2 с: waitFor ждёт 1 с — второй вызов пришёл только потому, что refresh() мимо него.
    await waitFor(() => expect(count('worktrees.diff')).toBe(2));
    expect((screen.getByPlaceholderText('Commit message') as HTMLTextAreaElement).value).toBe('');
  });

  it('⌘Enter в поле — тот же коммит', async () => {
    bridge.setHandler('worktrees.diff', () => diff({ uncommitted: true, files: [file('a.ts')], uncommittedPaths: ['a.ts'] }));
    renderPanel();
    const field = await screen.findByPlaceholderText('Commit message');
    fireEvent.change(field, { target: { value: 'fix' } });
    fireEvent.keyDown(field, { key: 'Enter', metaKey: true });
    await flush();
    expect(count('worktrees.commit')).toBe(1);
  });

  it('двойной клик Commit (и ⌘Enter + клик) — один worktrees.commit, тоста ошибки нет; пока идёт запрос, кнопка неактивна (раунд 8, пункт 2)', async () => {
    bridge.setHandler('worktrees.diff', () => diff({ uncommitted: true, files: [file('a.ts')], uncommittedPaths: ['a.ts'] }));
    // Как хост: второй коммит на чистом дереве — conflict.
    let commits = 0;
    let release: () => void = () => {};
    bridge.setHandler('worktrees.commit', async () => {
      commits += 1;
      if (commits > 1) throw { code: 'conflict', message: 'нет изменений для коммита' };
      await new Promise<void>((resolve) => {
        release = resolve;
      });
      return { commit: 'c'.repeat(40) };
    });
    renderPanel();
    const field = await screen.findByPlaceholderText('Commit message');
    fireEvent.change(field, { target: { value: 'fix' } });
    const button = screen.getByRole('button', { name: 'Commit' }) as HTMLButtonElement;
    // Оба нажатия — в одном такте, до перерисовки: защита не должна зависеть от disabled.
    act(() => {
      button.click();
      button.click();
    });
    fireEvent.keyDown(field, { key: 'Enter', metaKey: true });
    expect(button.disabled).toBe(true);
    await act(async () => {
      release();
      await Promise.resolve();
    });
    await flush();
    expect(count('worktrees.commit')).toBe(1);
    expect(toast.error).not.toHaveBeenCalled();
  });

  it('commit в working — вопрос со строкой про агента; коммит только после подтверждения', async () => {
    setWorking('s-02');
    bridge.setHandler('worktrees.diff', () => diff({ uncommitted: true, files: [file('a.ts')], uncommittedPaths: ['a.ts'] }));
    renderPanel();
    fireEvent.change(await screen.findByPlaceholderText('Commit message'), { target: { value: 'fix' } });
    fireEvent.click(screen.getByRole('button', { name: 'Commit' }));
    expect(within(dialog()).getByText('Commit to harnas/w-a/s02?')).toBeTruthy();
    expect(dialog().textContent).toContain('The agent is still working — changes may be incomplete');
    expect(count('worktrees.commit')).toBe(0);
    fireEvent.click(within(dialog()).getByRole('button', { name: 'Commit' }));
    await flush();
    expect(count('worktrees.commit')).toBe(1);
  });

  it('commit-project — вопрос всегда, с предупреждением про всю папку', async () => {
    focus('s-04');
    bridge.setHandler('changes.project', () => project({ files: [file('x.ts')] }));
    renderPanel();
    fireEvent.change(await screen.findByPlaceholderText('Commit message'), { target: { value: 'all' } });
    fireEvent.click(screen.getByRole('button', { name: 'Commit all in folder' }));
    expect(dialog().textContent).toContain("A commit takes every change in the folder, not only this session's");
    expect(dialog().textContent).not.toContain('The agent is still working');
    fireEvent.click(within(dialog()).getByRole('button', { name: 'Commit all in folder' }));
    await flush();
    expect(params('changes.commitProject')).toEqual([{ ref: { projectPath: '/tmp/proj', workId: 'w-a', sessionId: 's-04' }, message: 'all' }]);
  });

  it('отказ коммита — тост по коду, сообщения хоста в DOM нет', async () => {
    bridge.setHandler('worktrees.diff', () => diff({ uncommitted: true, files: [file('a.ts')], uncommittedPaths: ['a.ts'] }));
    bridge.setHandler('worktrees.commit', () => {
      throw { code: 'conflict', message: 'нет изменений для коммита' };
    });
    renderPanel();
    fireEvent.change(await screen.findByPlaceholderText('Commit message'), { target: { value: 'fix' } });
    fireEvent.click(screen.getByRole('button', { name: 'Commit' }));
    await flush();
    expect(vi.mocked(toast.error).mock.calls[0]?.[0]).toMatch(/^Couldn't commit: /);
    expect(document.body.textContent).not.toContain('нет изменений');
  });
});

describe('Слияние (тест 2)', () => {
  it('подтверждение с числами → worktrees.merge; conflict → тост и раскрытые Conflicts с файлами ответа', async () => {
    bridge.setHandler('worktrees.diff', () => diff({ commits: [COMMIT], files: [file('a.ts', 3, 1)], stats: { additions: 3, deletions: 1 } }));
    // После отказа вид обновляется (D7-12), и mergeCheck хоста видит тот же конфликт, что и ответ слияния.
    let merged = false;
    bridge.setHandler('worktrees.mergeCheck', (): MergeCheck => (merged ? { status: 'conflicts', files: ['src/x.ts'] } : { status: 'clean' }));
    bridge.setHandler('worktrees.merge', () => {
      merged = true;
      return { ok: false as const, reason: 'conflict' as const, files: ['src/x.ts'] };
    });
    renderPanel();
    fireEvent.click(await screen.findByRole('button', { name: 'Merge into master' }));
    expect(within(dialog()).getByText('Merge harnas/w-a/s02 into master?')).toBeTruthy();
    expect(dialog().textContent).toContain('1 commit, +3 −1. master is checked out in /tmp/proj.');
    expect(count('worktrees.merge')).toBe(0);
    fireEvent.click(within(dialog()).getByRole('button', { name: 'Merge into master' }));
    await flush();
    expect(count('worktrees.merge')).toBe(1);
    expect(toast.error).toHaveBeenCalledWith('Merge conflict in src/x.ts');
    const conflicts = await screen.findByRole('region', { name: 'Conflicts' });
    expect(within(conflicts).getByText('src/x.ts')).toBeTruthy();
    expect(within(conflicts).getByRole('button', { name: /Conflicts/ }).getAttribute('aria-expanded')).toBe('true');
  });

  it('baseCheckout: null → тост, ни подтверждения, ни worktrees.merge', async () => {
    bridge.setHandler('worktrees.diff', () => diff({ commits: [COMMIT], files: [file('a.ts')], baseCheckout: null }));
    renderPanel();
    fireEvent.click(await screen.findByRole('button', { name: 'Merge into master' }));
    await flush();
    expect(toast.error).toHaveBeenCalledWith("master isn't checked out anywhere — check it out in the project folder");
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(count('worktrees.merge')).toBe(0);
  });

  it('в working — подтверждение слияния со строкой про агента; успех — тост и обновление', async () => {
    setWorking('s-02');
    bridge.setHandler('worktrees.diff', () => diff({ commits: [COMMIT], files: [file('a.ts')] }));
    bridge.setHandler('worktrees.merge', () => ({ ok: true as const, commit: 'd'.repeat(40) }) as never);
    renderPanel();
    fireEvent.click(await screen.findByRole('button', { name: 'Merge into master' }));
    expect(dialog().textContent).toContain('The agent is still working — changes may be incomplete');
    fireEvent.click(within(dialog()).getByRole('button', { name: 'Merge into master' }));
    await flush();
    expect(toast).toHaveBeenCalledWith('Merged into master');
    await waitFor(() => expect(count('worktrees.diff')).toBe(2));
  });
});

describe('Защита слияния (D7-12)', () => {
  const MERGEABLE = (): WorktreeDiff => diff({ commits: [COMMIT], files: [file('a.ts')] });

  it('два нажатия подтверждения слияния шлют один worktrees.merge; пока идёт вызов, кнопка неактивна', async () => {
    bridge.setHandler('worktrees.diff', MERGEABLE);
    let release: () => void = () => {};
    bridge.setHandler('worktrees.merge', async () => {
      await new Promise<void>((resolve) => {
        release = resolve;
      });
      return { ok: true as const, commit: 'd'.repeat(40) } as never;
    });
    renderPanel();
    fireEvent.click(await screen.findByRole('button', { name: 'Merge into master' }));
    const confirm = within(dialog()).getByRole('button', { name: 'Merge into master' });
    // Оба нажатия — в одном такте, до перерисовки: защита не должна зависеть от disabled.
    act(() => {
      confirm.click();
      confirm.click();
    });
    await flush();
    const main = screen.getByRole('button', { name: 'Merge into master' }) as HTMLButtonElement;
    expect(main.disabled).toBe(true);
    fireEvent.click(main);
    expect(screen.queryByRole('dialog')).toBeNull();
    await act(async () => {
      release();
      await Promise.resolve();
    });
    await flush();
    expect(count('worktrees.merge')).toBe(1);
    expect(toast).toHaveBeenCalledTimes(1);
  });

  it('ошибка worktrees.merge — тост, обновление списка и снятая занятость', async () => {
    bridge.setHandler('worktrees.diff', MERGEABLE);
    bridge.setHandler('worktrees.merge', () => {
      throw { code: 'timeout', message: 'git завис' };
    });
    renderPanel();
    fireEvent.click(await screen.findByRole('button', { name: 'Merge into master' }));
    const before = count('worktrees.diff');
    fireEvent.click(within(dialog()).getByRole('button', { name: 'Merge into master' }));
    await flush();
    expect(toast.error).toHaveBeenCalledTimes(1);
    await waitFor(() => expect(count('worktrees.diff')).toBe(before + 1));
    expect((screen.getByRole('button', { name: 'Merge into master' }) as HTMLButtonElement).disabled).toBe(false);
  });

  it('отказ ok: false (грязная база) — тост, обновление списка и снятая занятость', async () => {
    bridge.setHandler('worktrees.diff', MERGEABLE);
    bridge.setHandler('worktrees.merge', () => ({ ok: false as const, reason: 'base_dirty' as const, files: [] }));
    renderPanel();
    fireEvent.click(await screen.findByRole('button', { name: 'Merge into master' }));
    const before = count('worktrees.diff');
    fireEvent.click(within(dialog()).getByRole('button', { name: 'Merge into master' }));
    await flush();
    expect(toast.error).toHaveBeenCalledTimes(1);
    await waitFor(() => expect(count('worktrees.diff')).toBe(before + 1));
    expect((screen.getByRole('button', { name: 'Merge into master' }) as HTMLButtonElement).disabled).toBe(false);
  });

  it('отказ conflict вызывает и onConflicts (секция Conflicts), и обновление списка', async () => {
    bridge.setHandler('worktrees.diff', MERGEABLE);
    // Хост после обновления видит тот же конфликт, что и ответ слияния.
    let merged = false;
    bridge.setHandler('worktrees.mergeCheck', (): MergeCheck => (merged ? { status: 'conflicts', files: ['src/x.ts'] } : { status: 'clean' }));
    bridge.setHandler('worktrees.merge', () => {
      merged = true;
      return { ok: false as const, reason: 'conflict' as const, files: ['src/x.ts'] };
    });
    renderPanel();
    fireEvent.click(await screen.findByRole('button', { name: 'Merge into master' }));
    const before = count('worktrees.diff');
    fireEvent.click(within(dialog()).getByRole('button', { name: 'Merge into master' }));
    await flush();
    expect(toast.error).toHaveBeenCalledWith('Merge conflict in src/x.ts');
    await waitFor(() => expect(count('worktrees.diff')).toBe(before + 1));
    const conflicts = await screen.findByRole('region', { name: 'Conflicts' });
    expect(within(conflicts).getByText('src/x.ts')).toBeTruthy();
  });
});

describe('AskAgentDialog (тест 3)', () => {
  const conflicted = (): void => {
    bridge.setHandler('worktrees.diff', () => diff({ commits: [COMMIT], files: [file('a.ts')] }));
    bridge.setHandler('worktrees.mergeCheck', (): MergeCheck => ({ status: 'conflicts', files: ['a.ts', 'b.ts'] }));
  };

  it('Send зовёт pty.send с отредактированным текстом и submit: true; получатель — сессия worktree', async () => {
    conflicted();
    bridge.setHandler('pty.send', () => ({ inserted: true, submitted: true, reason: null }));
    renderPanel();
    fireEvent.click(await screen.findByRole('button', { name: 'Ask agent to resolve' }));
    expect(within(dialog()).getByText('Ask S02 to resolve conflicts')).toBeTruthy();
    const field = within(dialog()).getByRole('textbox') as HTMLTextAreaElement;
    expect(field.value).toBe(
      'Branch harnas/w-a/s02 has merge conflicts with master in:\n- a.ts\n- b.ts\nMerge master into your branch (git merge master), resolve the conflicts, commit, and tell me what you did.',
    );
    expect(count('pty.send')).toBe(0);
    fireEvent.change(field, { target: { value: 'please fix a.ts' } });
    fireEvent.click(within(dialog()).getByRole('button', { name: 'Send' }));
    await flush();
    expect(params('pty.send')).toEqual([{ ref: { projectPath: '/tmp/proj', workId: 'w-a', sessionId: 's-02' }, text: 'please fix a.ts', submit: true }]);
    expect(toast).toHaveBeenCalledWith('Sent to S02', {});
  });

  it('двойной клик Send — один pty.send (раунд 8, пункт 3)', async () => {
    conflicted();
    bridge.setHandler('pty.send', () => ({ inserted: true, submitted: true, reason: null }));
    renderPanel();
    fireEvent.click(await screen.findByRole('button', { name: 'Ask agent to resolve' }));
    const send = within(dialog()).getByRole('button', { name: 'Send' });
    // Кнопка живёт в DOM на время анимации закрытия — второй клик до перерисовки.
    act(() => {
      send.click();
      send.click();
    });
    await flush();
    expect(count('pty.send')).toBe(1);

    // Новое открытие — снова одна отправка.
    fireEvent.click(screen.getByRole('button', { name: 'Ask agent to resolve' }));
    fireEvent.click(within(dialog()).getByRole('button', { name: 'Send' }));
    await flush();
    expect(count('pty.send')).toBe(2);
  });

  it('ответ blocked — тост S02 is waiting for your answer', async () => {
    conflicted();
    bridge.setHandler('pty.send', () => ({ inserted: false, submitted: false, reason: 'blocked' as const }));
    renderPanel();
    fireEvent.click(await screen.findByRole('button', { name: 'Ask agent to resolve' }));
    fireEvent.click(within(dialog()).getByRole('button', { name: 'Send' }));
    await flush();
    expect(vi.mocked(toast.error).mock.calls[0]?.[0]).toBe('S02 is waiting for your answer — text not inserted');
  });

  it('текст больше 64 КБ — тост Too long, pty.send нет', async () => {
    conflicted();
    renderPanel();
    fireEvent.click(await screen.findByRole('button', { name: 'Ask agent to resolve' }));
    fireEvent.change(within(dialog()).getByRole('textbox'), { target: { value: 'x'.repeat(65_537) } });
    fireEvent.click(within(dialog()).getByRole('button', { name: 'Send' }));
    await flush();
    expect(toast.error).toHaveBeenCalledWith('Too long for one message to the agent — 64 KB max');
    expect(count('pty.send')).toBe(0);
  });
});

describe('Секции (тест 4)', () => {
  it('worktree: файл из uncommittedPaths — в Uncommitted, прочие — в Branch changes; после коммита Uncommitted пуста', async () => {
    let dirty = true;
    bridge.setHandler('worktrees.diff', () =>
      diff({
        uncommitted: dirty,
        files: [file('a.ts', 2, 1), file('b.ts')],
        uncommittedPaths: dirty ? ['a.ts'] : [],
        commits: [COMMIT],
      }),
    );
    renderPanel();
    const uncommitted = await screen.findByRole('region', { name: 'Uncommitted' });
    const branch = screen.getByRole('region', { name: 'Branch changes' });
    expect(within(uncommitted).getByText('a.ts')).toBeTruthy();
    expect(within(uncommitted).queryByText('b.ts')).toBeNull();
    expect(within(branch).getByText('b.ts')).toBeTruthy();
    expect(within(uncommitted).getByText('M').getAttribute('title')).toBe('Modified');
    expect(within(uncommitted).getByText('+2')).toBeTruthy();

    dirty = false;
    fireEvent.change(screen.getByPlaceholderText('Commit message'), { target: { value: 'fix' } });
    fireEvent.click(screen.getByRole('button', { name: 'Commit' }));
    await waitFor(() => expect(within(screen.getByRole('region', { name: 'Branch changes' })).getByText('a.ts')).toBeTruthy());
    expect(within(screen.getByRole('region', { name: 'Uncommitted' })).queryByText('a.ts')).toBeNull();
  });

  it('сессия без worktree — всё в Uncommitted, шапка «master (project folder)» и предупреждение', async () => {
    focus('s-04');
    bridge.setHandler('changes.project', () => project({ files: [file('x.ts'), file('y.ts')] }));
    renderPanel();
    const uncommitted = await screen.findByRole('region', { name: 'Uncommitted' });
    expect(within(uncommitted).getByText('x.ts')).toBeTruthy();
    expect(within(uncommitted).getByText('y.ts')).toBeTruthy();
    expect(screen.queryByRole('region', { name: 'Branch changes' })).toBeNull();
    expect(screen.getByText('master (project folder)')).toBeTruthy();
    // Текст предупреждения — свой токен (ревью M12): --status-warning на белом давал 2.94:1.
    expect(screen.getByText("A commit takes every change in the folder, not only this session's").className).toContain('text-status-warning-text');
  });

  it('клик по файлу — вкладка diff сессии в активной группе и revealFile; клик по коммиту — diff с commit', async () => {
    bridge.setHandler('worktrees.diff', () => diff({ files: [file('src/a.ts')], commits: [COMMIT] }));
    renderPanel();
    fireEvent.click(await screen.findByText('src/a.ts'));
    let layout = useLayoutStore.getState().layouts[KEY];
    expect(groups(layout ?? emptyLayout())[0]?.activeTabId).toBe('diff:s-02');
    expect(Object.values(useReviewStore.getState().revealed)).toEqual([{ path: 'src/a.ts', nonce: 1 }]);

    fireEvent.click(screen.getByText('feat: add a'));
    layout = useLayoutStore.getState().layouts[KEY];
    expect(groups(layout ?? emptyLayout())[0]?.activeTabId).toBe(`diff:s-02:${COMMIT.hash}`);
  });

  it('длинный путь (200+ символов) — truncate и полный путь в title; переименование — «old → new»; то же в Conflicts (раунд 8, пункт 5)', async () => {
    const dir = `src/${'very-long-directory-name/'.repeat(9)}`;
    const long = `${dir}component-with-a-long-name.tsx`;
    const renamedFrom = `${dir}old-name-of-the-component.tsx`;
    expect(long.length).toBeGreaterThan(200);
    bridge.setHandler('worktrees.diff', () =>
      diff({
        uncommitted: true,
        commits: [COMMIT],
        files: [file(long), { path: `${dir}renamed.tsx`, status: 'R', oldPath: renamedFrom, additions: 0, deletions: 0 }],
        uncommittedPaths: [long],
      }),
    );
    bridge.setHandler('worktrees.mergeCheck', (): MergeCheck => ({ status: 'conflicts', files: [long] }));
    renderPanel();

    const check = (sectionName: string, title: string, shown: string): void => {
      const section = screen.getByRole('region', { name: sectionName });
      const row = within(section).getByTitle(title);
      expect(row.tagName).toBe('BUTTON');
      expect(row.className).toContain('min-w-0');
      const text = within(row).getByText(shown);
      expect(text.className).toContain('truncate');
    };
    await screen.findByRole('region', { name: 'Uncommitted' });
    check('Uncommitted', long, long);
    check('Branch changes', `${renamedFrom} → ${dir}renamed.tsx`, `${dir}renamed.tsx`);
    check('Conflicts', long, long);
  });

  it('секция сворачивается заголовком', async () => {
    bridge.setHandler('worktrees.diff', () => diff({ files: [file('b.ts')], commits: [COMMIT] }));
    renderPanel();
    const branch = await screen.findByRole('region', { name: 'Branch changes' });
    const header = within(branch).getByRole('button', { name: /Branch changes/ });
    fireEvent.click(header);
    expect(header.getAttribute('aria-expanded')).toBe('false');
    expect(within(branch).queryByText('b.ts')).toBeNull();
  });
});

describe('pending (тест 5)', () => {
  it('worktree.createdAt: null → ни worktrees.diff, ни changes.project; текст и кнопка No changes', async () => {
    renderPanel(work([makeSession('s-02', 'two', { worktree: { ...WORKTREE, createdAt: null } })]));
    await flush();
    expect(screen.getByText('The worktree will be created when the session starts')).toBeTruthy();
    expect((screen.getByRole('button', { name: 'No changes' }) as HTMLButtonElement).disabled).toBe(true);
    expect(count('worktrees.diff')).toBe(0);
    expect(count('changes.project')).toBe(0);
  });
});

describe('Ошибки в теле (тест 6)', () => {
  it.each([
    ['not-a-repo', 'This folder is not a git repository'],
    ['git-missing', 'Git not found'],
  ])('changes.project с причиной %s → %s; сообщения хоста в DOM нет', async (reason, text) => {
    focus('s-04');
    bridge.setHandler('changes.project', () => {
      throw { code: 'bad_request', message: 'fatal: не найден git репозиторий', data: { reason } };
    });
    renderPanel();
    expect(await screen.findByText(text)).toBeTruthy();
    expect(document.body.textContent).not.toContain('не найден');
  });
});

describe('Хост без методов 8.1 (тест 7)', () => {
  it('тело Host is outdated — restart, ни одного вызова; клик — подтверждение перезапуска', async () => {
    bridge.setHostMethods([...BASELINE_METHODS]);
    renderPanel();
    await flush();
    const button = screen.getByRole('button', { name: 'Host is outdated — restart' });
    expect(count('worktrees.diff')).toBe(0);
    expect(count('changes.project')).toBe(0);
    fireEvent.click(button);
    expect(useUiStore.getState().dialogs.restartHost).toBe(true);
  });
});

describe('Discard worktree… (тест 8)', () => {
  const REF = { projectPath: '/tmp/proj', workId: 'w-a', sessionId: 's-02' };

  async function openDiscard(): Promise<void> {
    fireEvent.keyDown(await screen.findByRole('button', { name: 'Changes options' }), { key: 'Enter' });
    fireEvent.click(within(screen.getByRole('menu')).getByText('Discard worktree…'));
  }

  it('первый вопрос называет цену; чистый worktree — discard { force: false } после него; затем состояние worktreeDiscarded', async () => {
    bridge.setHandler('worktrees.diff', () => diff({ commits: [COMMIT], files: [file('a.ts')] }));
    renderPanel();
    await screen.findByRole('button', { name: 'Merge into master' });
    await openDiscard();
    expect(within(dialog()).getByText('Discard the worktree of S02?')).toBeTruthy();
    expect(dialog().textContent).toContain('The session will be stopped and closed. Its worktree folder and branch will be deleted.');
    expect(count('worktrees.discard')).toBe(0);
    fireEvent.click(within(dialog()).getByRole('button', { name: 'Discard' }));
    await flush();
    expect(params('worktrees.discard')).toEqual([{ ref: REF, force: false }]);
    // Перенос: после отбрасывания — своё состояние, а не ошибка git, и больше ни одного diff.
    expect(await screen.findByText('The worktree was discarded')).toBeTruthy();
    const before = count('worktrees.diff');
    await flush();
    expect(count('worktrees.diff')).toBe(before);
  });

  it('при uncommitted — второй вопрос, force: true только после него; отмена второго — вызова нет', async () => {
    bridge.setHandler('worktrees.diff', () => diff({ uncommitted: true, files: [file('a.ts')], uncommittedPaths: ['a.ts'] }));
    renderPanel();
    await screen.findByRole('button', { name: 'Commit' });
    await openDiscard();
    fireEvent.click(within(dialog()).getByRole('button', { name: 'Discard' }));
    await flush();
    expect(within(dialog()).getByText('Uncommitted changes will be lost')).toBeTruthy();
    expect(count('worktrees.discard')).toBe(0);
    fireEvent.click(within(dialog()).getByRole('button', { name: 'Cancel' }));
    await flush();
    expect(count('worktrees.discard')).toBe(0);

    await openDiscard();
    fireEvent.click(within(dialog()).getByRole('button', { name: 'Discard' }));
    await flush();
    fireEvent.click(within(dialog()).getByRole('button', { name: 'Discard anyway' }));
    await flush();
    expect(params('worktrees.discard')).toEqual([{ ref: REF, force: true }]);
  });

  it('вкладки файлов worktree — через requestCloseTabs до discard (раунд fix-final-c, п. 3): Cancel — вызова нет, вкладки на месте; согласие — вкладки закрыты, discard идёт', async () => {
    const own = (path: string): TabSpec => ({ kind: 'file', id: tabId.file({ kind: 'worktree', sessionId: 's-02' }, path), root: { kind: 'worktree', sessionId: 's-02' }, path });
    const project = (path: string): TabSpec => ({ kind: 'file', id: tabId.file({ kind: 'project' }, path), root: { kind: 'project' }, path });
    // Терминал сессии — последним: он в фокусе, и «Изменения» показывают S02.
    const layout = [own('a.ts'), own('b.ts'), project('c.ts'), term('s-02')].reduce((acc, tab) => openTab(acc, tab), emptyLayout());
    useLayoutStore.setState({ layouts: { [KEY]: layout } });
    const asked: string[][] = [];
    let answer = false;
    useLayoutStore.getState().setCloseGuard(async (_workKey, tabIds) => {
      asked.push(tabIds);
      return answer;
    });
    try {
      bridge.setHandler('worktrees.diff', () => diff({ commits: [COMMIT], files: [file('a.ts')] }));
      renderPanel();
      await screen.findByRole('button', { name: 'Merge into master' });
      const tabs = (): string[] => groups(useLayoutStore.getState().layouts[KEY]!).flatMap((group) => group.tabs.map((tab) => tab.id));

      await openDiscard();
      fireEvent.click(within(dialog()).getByRole('button', { name: 'Discard' }));
      await flush();
      expect(asked).toEqual([[own('a.ts').id, own('b.ts').id]]);
      expect(count('worktrees.discard')).toBe(0);
      expect(tabs()).toContain(own('a.ts').id);

      answer = true;
      await openDiscard();
      fireEvent.click(within(dialog()).getByRole('button', { name: 'Discard' }));
      await flush();
      expect(params('worktrees.discard')).toEqual([{ ref: REF, force: false }]);
      expect(tabs()).not.toContain(own('a.ts').id);
      expect(tabs()).not.toContain(own('b.ts').id);
      expect(tabs()).toContain(project('c.ts').id);
    } finally {
      useLayoutStore.getState().setCloseGuard(null);
    }
  });

  it('у сессии без worktree и у pending пункта нет; Refresh — есть', async () => {
    focus('s-04');
    renderPanel();
    fireEvent.keyDown(await screen.findByRole('button', { name: 'Changes options' }), { key: 'Enter' });
    const menu = screen.getByRole('menu');
    expect(within(menu).getByText('Refresh')).toBeTruthy();
    expect(within(menu).queryByText('Discard worktree…')).toBeNull();
    cleanup();

    focus('s-02');
    renderPanel(work([makeSession('s-02', 'two', { worktree: { ...WORKTREE, createdAt: null } })]));
    fireEvent.keyDown(await screen.findByRole('button', { name: 'Changes options' }), { key: 'Enter' });
    expect(within(screen.getByRole('menu')).queryByText('Discard worktree…')).toBeNull();
  });

  it('хост ответил причиной worktree-missing (перезапуск окна, отброшен не из окна) — worktreeDiscarded, без повторных запросов', async () => {
    bridge.setHandler('worktrees.diff', () => {
      throw { code: 'bad_request', message: 'worktree отсутствует', data: { reason: 'worktree-missing' } };
    });
    renderPanel();
    expect(await screen.findByText('The worktree was discarded')).toBeTruthy();
    expect(screen.queryByText(/Couldn't load changes/)).toBeNull();
    expect(count('worktrees.diff')).toBe(1);
    // Ни событие работы, ни Refresh меню больше не зовут хост: загрузки для этой сессии нет.
    act(() => {
      bridge.emit('works.changed', { entries: [work([makeSession('s-02', 'two!', { worktree: WORKTREE })])], branches: {} });
    });
    fireEvent.keyDown(screen.getByRole('button', { name: 'Changes options' }), { key: 'Enter' });
    const menu = screen.getByRole('menu');
    expect(within(menu).queryByText('Discard worktree…')).toBeNull();
    fireEvent.click(within(menu).getByText('Refresh'));
    await flush();
    expect(count('worktrees.diff')).toBe(1);
    expect(useReviewStore.getState().discarded[refKey(REF)]).toBe(true);
  });

  it('отказ discard — тост Couldn\'t discard worktree: …', async () => {
    bridge.setHandler('worktrees.diff', () => diff({ commits: [COMMIT], files: [file('a.ts')] }));
    bridge.setHandler('worktrees.discard', () => {
      throw { code: 'conflict', message: 'грязный' };
    });
    renderPanel();
    await screen.findByRole('button', { name: 'Merge into master' });
    await openDiscard();
    fireEvent.click(within(dialog()).getByRole('button', { name: 'Discard' }));
    await flush();
    expect(vi.mocked(toast.error).mock.calls[0]?.[0]).toMatch(/^Couldn't discard worktree: /);
    expect(screen.queryByText('The worktree was discarded')).toBeNull();
  });

  it('повторный Discard во время вызова не шлёт второй worktrees.discard', async () => {
    bridge.setHandler('worktrees.diff', () => diff({ commits: [COMMIT], files: [file('a.ts')] }));
    let release: () => void = () => {};
    bridge.setHandler('worktrees.discard', async () => {
      await new Promise<void>((resolve) => {
        release = resolve;
      });
      return { ok: true as const };
    });
    renderPanel();
    await screen.findByRole('button', { name: 'Merge into master' });
    await openDiscard();
    fireEvent.click(within(dialog()).getByRole('button', { name: 'Discard' }));
    await flush();
    await openDiscard();
    fireEvent.click(within(dialog()).getByRole('button', { name: 'Discard' }));
    await flush();
    expect(count('worktrees.discard')).toBe(1);
    await act(async () => {
      release();
      await Promise.resolve();
    });
    await flush();
    expect(count('worktrees.discard')).toBe(1);
    expect(toast.error).not.toHaveBeenCalled();
  });

  it('отказ диалога о несохранённых буферах снимает замок: следующий Discard идёт', async () => {
    const own: TabSpec = { kind: 'file', id: tabId.file({ kind: 'worktree', sessionId: 's-02' }, 'a.ts'), root: { kind: 'worktree', sessionId: 's-02' }, path: 'a.ts' };
    useLayoutStore.setState({ layouts: { [KEY]: [own, term('s-02')].reduce((acc, tab) => openTab(acc, tab), emptyLayout()) } });
    let answer = false;
    useLayoutStore.getState().setCloseGuard(async () => answer);
    try {
      bridge.setHandler('worktrees.diff', () => diff({ commits: [COMMIT], files: [file('a.ts')] }));
      renderPanel();
      await screen.findByRole('button', { name: 'Merge into master' });
      await openDiscard();
      fireEvent.click(within(dialog()).getByRole('button', { name: 'Discard' }));
      await flush();
      expect(count('worktrees.discard')).toBe(0);
      answer = true;
      await openDiscard();
      fireEvent.click(within(dialog()).getByRole('button', { name: 'Discard' }));
      await flush();
      expect(count('worktrees.discard')).toBe(1);
    } finally {
      useLayoutStore.getState().setCloseGuard(null);
    }
  });

  it('ошибка discard — тост, обновление списка и снятый замок', async () => {
    bridge.setHandler('worktrees.diff', () => diff({ commits: [COMMIT], files: [file('a.ts')] }));
    let fail = true;
    bridge.setHandler('worktrees.discard', () => {
      if (fail) throw { code: 'timeout', message: 'git завис' };
      return { ok: true as const };
    });
    renderPanel();
    await screen.findByRole('button', { name: 'Merge into master' });
    const before = count('worktrees.diff');
    await openDiscard();
    fireEvent.click(within(dialog()).getByRole('button', { name: 'Discard' }));
    await flush();
    expect(toast.error).toHaveBeenCalledTimes(1);
    await waitFor(() => expect(count('worktrees.diff')).toBe(before + 1));
    // Замок снят: повторная попытка доходит до хоста.
    fail = false;
    await openDiscard();
    fireEvent.click(within(dialog()).getByRole('button', { name: 'Discard' }));
    await flush();
    expect(count('worktrees.discard')).toBe(2);
  });
});

describe('Убранная копия (removedAt)', () => {
  const REMOVED = { ...WORKTREE, removedAt: '2026-11-03T10:00:00Z' };
  const removedWork = (): WindowWorkEntry => work([makeSession('s-02', 'two', { worktree: REMOVED })]);

  it('убранная копия: заметка с веткой и нет Commit', async () => {
    bridge.setHandler('worktrees.diff', () => diff({ commits: [COMMIT], files: [file('a.ts')] }));
    renderPanel(removedWork());
    expect(await screen.findByText('The worktree folder was removed. Its branch harnas/w-a/s02 is kept.')).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Commit' })).toBeNull();
    expect(screen.getByRole('button', { name: 'Merge into master' })).toBeTruthy();
  });

  it('Discard убранной копии — текст про ветку', async () => {
    bridge.setHandler('worktrees.diff', () => diff({ commits: [COMMIT], files: [file('a.ts')] }));
    renderPanel(removedWork());
    await screen.findByRole('button', { name: 'Merge into master' });
    fireEvent.keyDown(await screen.findByRole('button', { name: 'Changes options' }), { key: 'Enter' });
    fireEvent.click(within(screen.getByRole('menu')).getByText('Discard worktree…'));
    expect(dialog().textContent).toContain('The session will be closed. Its branch will be deleted.');
    expect(dialog().textContent).not.toContain('worktree folder and branch');
  });

  it('ветка удалена: заметка о слиянии, Discard нет', async () => {
    bridge.setHandler('worktrees.diff', () => diff({ branchDeleted: true }));
    renderPanel(removedWork());
    expect(await screen.findByText('The branch was merged, and Parley deleted it together with the worktree folder.')).toBeTruthy();
    expect(screen.queryByText(/Its branch .* is kept/)).toBeNull();
    fireEvent.keyDown(await screen.findByRole('button', { name: 'Changes options' }), { key: 'Enter' });
    expect(within(screen.getByRole('menu')).queryByText('Discard worktree…')).toBeNull();
  });
});

describe('Вид кнопки подтверждения (раунд 8, пункт 4)', () => {
  const primary = (name: string): string => within(dialog()).getByRole('button', { name }).className;

  it('Commit, Commit all in folder и Merge into … — обычная главная кнопка; Discard и Discard anyway — красная', async () => {
    setWorking('s-02');
    bridge.setHandler('worktrees.diff', () => diff({ uncommitted: true, files: [file('a.ts')], uncommittedPaths: ['a.ts'] }));
    renderPanel();
    fireEvent.change(await screen.findByPlaceholderText('Commit message'), { target: { value: 'fix' } });
    fireEvent.click(screen.getByRole('button', { name: 'Commit' }));
    expect(primary('Commit')).toContain('bg-primary');
    expect(primary('Commit')).not.toContain('bg-destructive');
    fireEvent.click(within(dialog()).getByRole('button', { name: 'Cancel' }));
    await flush();

    fireEvent.keyDown(screen.getByRole('button', { name: 'Changes options' }), { key: 'Enter' });
    fireEvent.click(within(screen.getByRole('menu')).getByText('Discard worktree…'));
    expect(primary('Discard')).toContain('bg-destructive');
    fireEvent.click(within(dialog()).getByRole('button', { name: 'Discard' }));
    await flush();
    expect(primary('Discard anyway')).toContain('bg-destructive');
    cleanup();

    useActivityStore.setState({ byRef: {} });
    bridge.setHandler('worktrees.diff', () => diff({ commits: [COMMIT], files: [file('a.ts')] }));
    renderPanel();
    fireEvent.click(await screen.findByRole('button', { name: 'Merge into master' }));
    expect(primary('Merge into master')).toContain('bg-primary');
    expect(primary('Merge into master')).not.toContain('bg-destructive');
    cleanup();

    focus('s-04');
    bridge.setHandler('changes.project', () => project({ files: [file('x.ts')] }));
    renderPanel();
    fireEvent.change(await screen.findByPlaceholderText('Commit message'), { target: { value: 'all' } });
    fireEvent.click(screen.getByRole('button', { name: 'Commit all in folder' }));
    expect(primary('Commit all in folder')).toContain('bg-primary');
    expect(primary('Commit all in folder')).not.toContain('bg-destructive');
  });
});

describe('Шапка (тест 10)', () => {
  const picker = (): HTMLElement => screen.getByRole('combobox', { name: 'Session' });

  it('ветка → база, чип +a −d и число коммитов; длинная ветка — полный текст в title', async () => {
    const long = `harnas/${'b'.repeat(200)}`;
    bridge.setHandler('worktrees.diff', () => diff({ commits: [COMMIT, { ...COMMIT, hash: 'e'.repeat(40) }], files: [file('a.ts')], stats: { additions: 120, deletions: 34 } }));
    renderPanel(work([makeSession('s-02', 'two', { worktree: { ...WORKTREE, branch: long } })]));
    const heading = await screen.findByText(`${long} → master`);
    expect(heading.getAttribute('title')).toBe(`${long} → master`);
    expect(heading.className).toContain('truncate');
    // Числа — двумя цветами (спека окна 2026-09-29, 1.8): `+N` accent-2-700, `−N` accent-700.
    expect(screen.getByText('+120')).toBeTruthy();
    expect(screen.getByText('−34')).toBeTruthy();
    expect(screen.getByText('2 commits')).toBeTruthy();
  });

  it('выбор сессии — заголовок панели Caprasimo 17px; папка проекта под ним — моноширинная 11px (спека окна 2026-09-29, 1.8)', async () => {
    focus('s-04');
    bridge.setHandler('changes.project', () => project({ files: [file('x.ts')] }));
    renderPanel();
    await screen.findByRole('region', { name: 'Uncommitted' });
    for (const token of ['font-heading', 'text-[17px]', 'border-transparent']) expect(picker().classList.contains(token), token).toBe(true);
    const folder = screen.getByText('master (project folder)');
    expect(folder.className).toContain('font-mono');
    expect(folder.className).toContain('text-[11px]');
    expect(folder.className).toContain('text-muted-foreground');
  });

  it('активна вкладка почты — сессия последней записи entries() этой работы с вкладкой терминала', async () => {
    const mail: TabSpec = { kind: 'mail', id: 'mail' };
    useLayoutStore.setState({
      layouts: { [KEY]: openTab(openTab(openTab(emptyLayout(), term('s-02')), term('s-03')), mail) },
      history: {
        entries: [
          { workKey: KEY, tabId: tabId.terminal('s-02'), at: 1 },
          { workKey: KEY, tabId: tabId.terminal('s-03'), at: 2 },
          { workKey: KEY, tabId: 'mail', at: 3 },
        ],
        index: 2,
      },
    });
    renderPanel();
    await flush();
    expect(picker().textContent).toContain('S03');
    expect(params('worktrees.diff')[0]).toMatchObject({ ref: { sessionId: 's-03' } });
  });

  it('выбор S03 держится, когда фокус ушёл на S02; после смены работы и возврата — снова сессия в фокусе', async () => {
    const unbind = (await import('./store.js')).bindReviewToLayout();
    renderPanel();
    await flush();
    expect(picker().textContent).toContain('S02');
    act(() => useReviewStore.getState().selectChangesSession(KEY, 's-03'));
    expect(picker().textContent).toContain('S03');
    act(() => focus('s-02'));
    expect(picker().textContent).toContain('S03');

    act(() => useLayoutStore.getState().setActiveWork('/tmp/other w-b'));
    act(() => useLayoutStore.getState().setActiveWork(KEY));
    expect(picker().textContent).toContain('S02');
    unbind();
  });

  it('у работы без вкладок сессий — Choose a session to see its changes', async () => {
    useLayoutStore.setState({ layouts: { [KEY]: emptyLayout() } });
    renderPanel();
    await flush();
    expect(screen.getByText('Choose a session to see its changes')).toBeTruthy();
    expect(count('worktrees.diff')).toBe(0);
    expect(count('changes.project')).toBe(0);
  });
});

describe('много неотслеживаемых (раунд fix-final-c, п. 1)', () => {
  it('5000 файлов, 4500 без чисел: в «Uncommitted» строки виртуализированы, счётчик — все, строка «+4500 more untracked»', async () => {
    const tracked = Array.from({ length: 500 }, (_, i) => ({ path: `pkg/c${i}.js`, status: 'A' as const, oldPath: null, additions: 2, deletions: 0 }));
    const rest = Array.from({ length: 4500 }, (_, i) => ({ path: `pkg/u${i}.js`, status: 'A' as const, oldPath: null, additions: null, deletions: null }));
    const files = [...tracked, ...rest];
    bridge.setHandler('worktrees.diff', () =>
      diff({ uncommitted: true, files, uncommittedPaths: files.map((f) => f.path), uncountedUntracked: 4500 }),
    );
    renderPanel();
    const region = await screen.findByRole('region', { name: 'Uncommitted' });
    expect(within(region).getByRole('button', { name: /Uncommitted/ }).textContent).toContain('5000');
    const rows = within(region).getAllByRole('button').filter((button) => button.getAttribute('aria-expanded') === null);
    expect(rows.length).toBeGreaterThan(0);
    expect(rows.length).toBeLessThan(200);
    expect(within(region).getByText('+4500 more untracked')).toBeTruthy();
    // Строк без чисел в списке нет: их заменяет строка «+N more untracked».
    expect(within(region).queryByTitle('pkg/u0.js')).toBeNull();
  });

  it('хост прислал не все файлы: счётчик и строка — по полному числу, недостающие отслеживаемые — своей строкой', async () => {
    bridge.setHandler('worktrees.diff', () =>
      diff({ uncommitted: true, files: [file('a.ts')], uncommittedPaths: ['a.ts'], omittedUntracked: 60000, omittedTracked: 12 }),
    );
    renderPanel();
    const region = await screen.findByRole('region', { name: 'Uncommitted' });
    expect(within(region).getByRole('button', { name: /Uncommitted/ }).textContent).toContain('60001');
    expect(within(region).getByText('+60000 more untracked')).toBeTruthy();
    expect(screen.getByText('+12 more changed files')).toBeTruthy();
  });

  it('хост без uncountedUntracked — строки нет, все файлы в списке', async () => {
    bridge.setHandler('worktrees.diff', () => diff({ uncommitted: true, files: [file('a.ts')], uncommittedPaths: ['a.ts'] }));
    renderPanel();
    const region = await screen.findByRole('region', { name: 'Uncommitted' });
    expect(within(region).getByTitle('a.ts')).toBeTruthy();
    expect(within(region).queryByText(/more untracked/)).toBeNull();
  });
});

describe('Commit и несохранённые буферы корня сессии (раунд fix-final-c, п. 4)', () => {
  const WT_ROOT = { workKey: KEY, spec: { kind: 'worktree' as const, sessionId: 's-02' } };
  const PROJECT_ROOT = { workKey: KEY, spec: { kind: 'project' as const } };

  function dirty(root: typeof WT_ROOT | typeof PROJECT_ROOT, path: string): void {
    const id = tabId.file(root.spec, path);
    useFilesStore.setState((state) => ({
      buffers: {
        ...state.buffers,
        [bufferKey(KEY, id)]: {
          root,
          path,
          watchId: null,
          model: { ...initialBuffer(), status: 'dirty', text: `mine ${path}`, savedText: 'disk', mtimeMs: 1, diskMtimeMs: 1 },
        },
      },
    }));
  }

  beforeEach(() => {
    useFilesStore.setState({ buffers: {}, reveals: {} });
    bridge.setHandler('worktrees.diff', () => diff({ uncommitted: true, files: [file('a.ts')], uncommittedPaths: ['a.ts'] }));
  });

  afterEach(() => {
    useFilesStore.setState({ buffers: {}, reveals: {} });
  });

  async function pressCommit(): Promise<void> {
    renderPanel();
    fireEvent.change(await screen.findByPlaceholderText('Commit message'), { target: { value: 'fix' } });
    fireEvent.click(screen.getByRole('button', { name: 'Commit' }));
    await flush();
  }

  it('буфер worktree не сохранён — вопрос «1 unsaved file»; Commit anyway — коммит без записи', async () => {
    dirty(WT_ROOT, 'a.ts');
    // Буфер папки проекта — не корень этой сессии: в счёт не идёт.
    dirty(PROJECT_ROOT, 'b.ts');
    await pressCommit();
    expect(count('worktrees.commit')).toBe(0);
    expect(dialog().textContent).toContain('1 unsaved file');
    fireEvent.click(within(dialog()).getByRole('button', { name: 'Commit anyway' }));
    await flush();
    expect(count('worktrees.commit')).toBe(1);
    expect(bridge.writes).toHaveLength(0);
  });

  it('Save all and commit — сперва запись буферов корня, потом один коммит', async () => {
    dirty(WT_ROOT, 'a.ts');
    dirty(WT_ROOT, 'b.ts');
    dirty(PROJECT_ROOT, 'c.ts');
    const order: string[] = [];
    bridge.setHandler('worktrees.commit', () => {
      order.push(`commit after ${bridge.writes.length} writes`);
      return { commit: 'c'.repeat(40) };
    });
    await pressCommit();
    expect(dialog().textContent).toContain('2 unsaved files');
    fireEvent.click(within(dialog()).getByRole('button', { name: 'Save all and commit' }));
    await waitFor(() => expect(count('worktrees.commit')).toBe(1));
    expect(order).toEqual(['commit after 2 writes']);
    expect(bridge.writes.map((write) => write.path).sort()).toEqual(['a.ts', 'b.ts']);
  });

  it('запись не удалась — коммита нет, тост', async () => {
    dirty(WT_ROOT, 'a.ts');
    bridge.setWriteConflict(WT_ROOT, 'a.ts', 99);
    await pressCommit();
    fireEvent.click(within(dialog()).getByRole('button', { name: 'Save all and commit' }));
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith("Couldn't save all files — nothing was committed"));
    expect(count('worktrees.commit')).toBe(0);
  });

  it('папка проекта: вопрос коммита называет несохранённые файлы проекта', async () => {
    focus('s-04');
    bridge.setHandler('changes.project', () => project({ files: [file('a.ts')] }));
    dirty(PROJECT_ROOT, 'a.ts');
    renderPanel();
    fireEvent.change(await screen.findByPlaceholderText('Commit message'), { target: { value: 'fix' } });
    fireEvent.click(screen.getByRole('button', { name: 'Commit all in folder' }));
    await flush();
    expect(dialog().textContent).toContain('1 unsaved file');
    fireEvent.click(within(dialog()).getByRole('button', { name: 'Commit anyway' }));
    await flush();
    expect(count('changes.commitProject')).toBe(1);
  });

  it('несохранённых нет — как раньше: коммит без вопроса', async () => {
    dirty(PROJECT_ROOT, 'b.ts');
    await pressCommit();
    expect(count('worktrees.commit')).toBe(1);
  });
});

// Облик Organic (спека окна 2026-09-29, 1.8): правый сайдбар лежит на фоне окна; в «Изменениях» `+N` —
// accent-2-700, `−N` — accent-700, файлы — пилюли от 30px, линий между блоками нет. Вторичный текст на
// hover-заливке — основной цвет (наследство куска 1: `neutral-700` на заливке hover ниже 4.5:1).
describe('ChangesPanel — облик Organic (1.8)', () => {
  it('сводка: +N — accent-2-700 (status-success-text), −N — accent-700 (не --destructive: он в светлой accent-800); без плашки bg-muted', async () => {
    bridge.setHandler('worktrees.diff', () => diff({ commits: [COMMIT], files: [file('a.ts')], stats: { additions: 120, deletions: 34 } }));
    renderPanel();
    const plus = await screen.findByText('+120');
    const minus = screen.getByText('−34');
    expect(plus.className).toContain('text-status-success-text');
    expect(minus.className).toContain('text-accent-700');
    expect(minus.className).not.toContain('text-destructive');
    // Числа жирные и без плашки: оба в одном span на фоне сводки.
    expect(plus.parentElement).toBe(minus.parentElement);
    expect(plus.parentElement?.className).toContain('font-bold');
    expect(plus.parentElement?.className).not.toContain('bg-muted');
  });

  it('строка файла: пилюля 30px, hover text 6 %, счётчики +N accent-2-700 и −N accent-700', async () => {
    bridge.setHandler('worktrees.diff', () => diff({ files: [file('src/a.ts', 3, 2)] }));
    renderPanel();
    await screen.findByRole('region', { name: 'Branch changes' });
    const row = within(screen.getByRole('region', { name: 'Branch changes' })).getByTitle('src/a.ts');
    expect(row.className).toMatch(/\bh-\[30px\]/);
    expect(row.className).toMatch(/\brounded-full\b/);
    expect(row.className).toContain('hover:bg-foreground/6');
    expect(row.className).toContain('hover:[--muted-foreground:var(--foreground)]');
    // Правки ревью куска 2: `+N` (accent-2-700) на hover-заливке text 6 % в светлой — 4.31:1; на hover строка
    // подменяет токен текста успеха на accent-2-800 (`styles/tokens.test.ts`).
    expect(row.className).toContain('hover:[--status-success-text:var(--color-accent-2-800)]');
    expect(within(row).getByText('+3').className).toContain('text-status-success-text');
    expect(within(row).getByText('−2').className).toContain('text-accent-700');
  });

  it('строка коммита — пилюля с основным цветом на hover; линий между шапкой, сводкой и кнопкой нет', async () => {
    bridge.setHandler('worktrees.diff', () => diff({ commits: [COMMIT], files: [file('a.ts')] }));
    const { container } = renderPanel();
    await screen.findByRole('region', { name: 'Branch commits' });
    const commit = within(screen.getByRole('region', { name: 'Branch commits' })).getByText('feat: add a').closest('button') as HTMLElement;
    expect(commit.className).toMatch(/\brounded-3xl\b|\brounded-2xl\b|\brounded-full\b/);
    expect(commit.className).toContain('hover:bg-foreground/6');
    expect(commit.className).toContain('hover:[--muted-foreground:var(--foreground)]');
    expect(container.querySelector('[data-testid="changes-panel"] .border-b')).toBeNull();
  });

  it('заголовок секции — пилюля, на hover текст основной (hover:text-accent-foreground), а не muted', async () => {
    bridge.setHandler('worktrees.diff', () => diff({ files: [file('a.ts')] }));
    renderPanel();
    const header = within(await screen.findByRole('region', { name: 'Branch changes' })).getByRole('button', { name: /Branch changes/ });
    expect(header.className).toMatch(/\brounded-full\b/);
    expect(header.className).toContain('hover:bg-foreground/6');
    expect(header.className).toContain('hover:text-accent-foreground');
  });
});

describe('Значки файлов (спека значков 3.4)', () => {
  it('строка — значок по пути; у переименованного — по новому имени (фокус ревью 4)', async () => {
    bridge.setHandler('worktrees.diff', () =>
      diff({ files: [file('package.json'), { path: 'src/b.ts', status: 'R', oldPath: 'src/b.js', additions: 1, deletions: 0 }] }),
    );
    renderPanel();
    await screen.findByText('package.json');
    const iconOf = (text: string): string | null | undefined =>
      screen.getByText(text).closest('button')?.querySelector('img[data-file-icon]')?.getAttribute('src');
    expect(iconOf('package.json')).toMatch(/nodejs\.svg$/);
    expect(iconOf('src/b.ts')).toMatch(/typescript\.svg$/);
  });
});
