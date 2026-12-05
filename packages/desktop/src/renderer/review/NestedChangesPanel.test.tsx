/**
 * «Изменения» не-git проекта (план 2026-12-05, T5): выбор режима по `worktrees.available`, строки копий,
 * секции, переходы во вкладку диффа, приглушённые строки и независимость вида от сессий и провайдера.
 */

import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { NestedChanges, RepoChanges, WindowWorkEntry, WorkSession } from '@parley/core';
import { bufferKey } from '../files/buffer.js';
import { EMPTY_HISTORY } from '../layout/history.js';
import { useLayoutStore } from '../layout/store.js';
import { emptyLayout, groups } from '../layout/tree.js';
import { REQUIRED_METHODS } from '../lib/capabilities.js';
import { useActivityStore } from '../store/activity.js';
import { useHostStore } from '../store/host.js';
import type { SendWithToastDeps } from '../terminal/send.js';
import { createFakeBridge, type FakeBridge } from '../test-utils/fake-bridge.js';
import { makeSession, makeWork } from '../test-utils/work-fixtures.js';
import { ChangesPanel } from './ChangesPanel.js';
import { useReviewStore } from './store.js';

vi.mock('sonner', () => ({ toast: Object.assign(vi.fn(), { error: vi.fn() }) }));

const PROJECT = '/tmp/plain';
const KEY = `${PROJECT} w-a`;
const COMMIT = { hash: 'b'.repeat(40), subject: 'feat: add x', author: 'agent', at: '2026-12-05T09:00:00Z' };
const NOT_A_REPO = 'This folder is not a git repository';

const file = (path: string, additions = 1, deletions = 0): RepoChanges['files'][number] => ({ path, status: 'M', oldPath: null, additions, deletions });

function repo(patch: Partial<RepoChanges> = {}): RepoChanges {
  return {
    path: 'a',
    kind: 'repo',
    worktreeOf: null,
    branch: 'main',
    base: 'main',
    mergeBase: 'a'.repeat(40),
    files: [],
    uncommittedPaths: [],
    commits: [],
    stats: { additions: 0, deletions: 0 },
    uncountedUntracked: 0,
    outsideWorktrees: 0,
    failed: false,
    ...patch,
  };
}

const A = repo({
  branch: 'feat',
  files: [file('a/src/x.ts', 3, 1), file('a/src/y.ts', 2, 0)],
  uncommittedPaths: ['a/src/x.ts'],
  commits: [COMMIT],
  stats: { additions: 5, deletions: 1 },
});
const WORKTREE = repo({ path: 'a/.worktrees/w', kind: 'worktree', worktreeOf: 'a', branch: null, files: [file('a/.worktrees/w/y.ts')], uncommittedPaths: ['a/.worktrees/w/y.ts'], stats: { additions: 1, deletions: 0 } });
const CLEAN = repo({ path: 'g/b' });

const answer = (repos: RepoChanges[] = [A, WORKTREE, CLEAN], truncated = false): NestedChanges => ({ repos, truncated });

let bridge: FakeBridge;
let sendDeps: SendWithToastDeps;

const count = (method: string): number => bridge.calls.filter((call) => call.method === method).length;

const work = (sessions: WorkSession[] = [], projectPath = PROJECT): WindowWorkEntry => makeWork('w-a', { projectPath, sessions });

/** Работа с сессией, выбранной в панели сессии. */
function chosen(patch: Partial<WorkSession> = {}): WindowWorkEntry {
  useReviewStore.setState({ changesSession: { [KEY]: 's-01' } });
  return work([makeSession('s-01', 'one', patch)]);
}

async function flush(): Promise<void> {
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
}

function panel(entry: WindowWorkEntry): JSX.Element {
  return <ChangesPanel bridge={bridge} workKey={KEY} entry={entry} sendDeps={sendDeps} />;
}

async function renderPanel(entry: WindowWorkEntry = work()): Promise<ReturnType<typeof render>> {
  const view = render(panel(entry));
  await flush();
  return view;
}

const rows = (): string[] => [...document.querySelectorAll('[data-repo]')].map((node) => node.getAttribute('data-repo') ?? '');
const copy = (path: string): HTMLElement => screen.getByRole('region', { name: path });
const header = (path: string): HTMLElement => within(copy(path)).getAllByRole('button')[0]!;
const activeTab = (): string | null | undefined => groups(useLayoutStore.getState().layouts[KEY] ?? emptyLayout())[0]?.activeTabId;

function refreshFromMenu(): void {
  fireEvent.keyDown(screen.getByRole('button', { name: 'Changes options' }), { key: 'Enter' });
  fireEvent.click(within(screen.getByRole('menu')).getByText('Refresh'));
}

/** jsdom не считает раскладку: прокрутчику строк нужна высота, иначе виртуальный список пуст. */
let originalHeight: PropertyDescriptor | undefined;

beforeEach(() => {
  originalHeight = Object.getOwnPropertyDescriptor(HTMLElement.prototype, 'offsetHeight');
  Object.defineProperty(HTMLElement.prototype, 'offsetHeight', {
    configurable: true,
    get(this: HTMLElement) {
      return this.hasAttribute('data-rows-scroll') ? 600 : 0;
    },
  });
  bridge = createFakeBridge();
  sendDeps = { bridge, session: () => null, openSession: vi.fn() };
  bridge.setHandler('worktrees.available', () => ({ available: false }));
  bridge.setHandler('changes.repos', () => answer());
  bridge.setHandler('changes.project', () => {
    throw { code: 'bad_request', message: 'not a repo', data: { reason: 'not-a-repo' } };
  });
  useHostStore.getState().init(bridge);
  bridge.setHostMethods([...REQUIRED_METHODS]);
  useActivityStore.setState({ byRef: {} });
  useReviewStore.setState({ changesSession: {}, revealed: {}, discarded: {} });
  useLayoutStore.setState({ activeWorkKey: KEY, layouts: { [KEY]: emptyLayout() }, hydrated: { [KEY]: true }, pending: {}, history: EMPTY_HISTORY, mru: {}, navigating: false });
  vi.spyOn(console, 'warn').mockImplementation(() => {});
});

afterEach(() => {
  if (originalHeight !== undefined) Object.defineProperty(HTMLElement.prototype, 'offsetHeight', originalHeight);
  cleanup();
  vi.restoreAllMocks();
  useHostStore.setState({ status: { state: 'connecting' } });
});

describe('строки копий', () => {
  it('две копии и worktree — три строки в порядке ответа; заголовок вместо выбора сессии, действий записи нет', async () => {
    await renderPanel();
    expect(screen.getByRole('heading', { name: 'Repositories' })).toBeTruthy();
    expect(rows()).toEqual(['a', 'a/.worktrees/w', 'g/b']);
    expect(screen.queryByRole('combobox')).toBeNull();
    expect(screen.queryByRole('button', { name: /^(Commit|Merge|Discard)/ })).toBeNull();
    expect(header('a').textContent).toContain('feat → main');
    expect(header('a').textContent).toContain('+5 −1');
    expect(header('a').textContent).toContain('1 commit');
    expect(header('a').textContent).not.toContain('worktree');
    expect(header('a/.worktrees/w').textContent).toContain('worktree');
    expect(header('a/.worktrees/w').textContent).toContain('Detached HEAD → main');
    expect(copy('a/.worktrees/w').className).toContain('pl-5');
    expect(copy('a').className).not.toContain('pl-5');
  });

  it('у копии с изменениями — секции и пути от копии; полный путь в title', async () => {
    await renderPanel();
    expect(header('a').getAttribute('aria-expanded')).toBe('true');
    const uncommitted = within(copy('a')).getByRole('region', { name: 'Uncommitted' });
    const branch = within(copy('a')).getByRole('region', { name: 'Branch changes' });
    const commits = within(copy('a')).getByRole('region', { name: 'Branch commits' });
    expect(within(uncommitted).getByTitle('a/src/x.ts').textContent).toContain('src/x.ts');
    expect(within(uncommitted).getByTitle('a/src/x.ts').textContent).not.toContain('a/src/x.ts');
    expect(within(uncommitted).queryByTitle('a/src/y.ts')).toBeNull();
    expect(within(branch).getByTitle('a/src/y.ts')).toBeTruthy();
    expect(within(commits).getByText('feat: add x')).toBeTruthy();
    // Пустые секции не рисуются.
    const own = copy('a/.worktrees/w');
    expect(within(own).getByTitle('a/.worktrees/w/y.ts').textContent).toContain('y.ts');
    expect(within(own).queryByRole('region', { name: 'Branch changes' })).toBeNull();
    expect(within(own).queryByRole('region', { name: 'Branch commits' })).toBeNull();
  });

  it('копия без изменений — «No changes», свёрнута, без «→» у основной ветки; строка и секция сворачиваются', async () => {
    await renderPanel();
    expect(header('g/b').textContent).toContain('No changes');
    expect(header('g/b').textContent).not.toContain('→');
    expect(header('g/b').getAttribute('aria-expanded')).toBe('false');
    expect(within(copy('g/b')).queryByRole('region')).toBeNull();

    const section = within(copy('a')).getByRole('button', { name: /Uncommitted/ });
    fireEvent.click(section);
    expect(section.getAttribute('aria-expanded')).toBe('false');
    expect(within(copy('a')).queryByTitle('a/src/x.ts')).toBeNull();
    fireEvent.click(header('a'));
    expect(header('a').getAttribute('aria-expanded')).toBe('false');
    expect(within(copy('a')).queryByRole('region')).toBeNull();
  });

  it('неотслеживаемые сверх предела — «+N more untracked» в Uncommitted', async () => {
    bridge.setHandler('changes.repos', () => answer([repo({ files: [file('a/one'), file('a/two'), file('a/three')], uncommittedPaths: ['a/one', 'a/two', 'a/three'], uncountedUntracked: 2 })]));
    await renderPanel();
    const uncommitted = screen.getByRole('region', { name: 'Uncommitted' });
    expect(within(uncommitted).getByText('+2 more untracked')).toBeTruthy();
    expect(within(uncommitted).getByTitle('a/one')).toBeTruthy();
    expect(within(uncommitted).queryByTitle('a/two')).toBeNull();
  });
});

describe('переходы', () => {
  it('клик по файлу — вкладка repo-diff копии и переход к файлу; клик по коммиту — вкладка коммита', async () => {
    await renderPanel();
    fireEvent.click(screen.getByTitle('a/src/y.ts'));
    expect(activeTab()).toBe('repo-diff:a');
    expect(useReviewStore.getState().revealed[bufferKey(KEY, 'repo-diff:a')]).toEqual({ path: 'a/src/y.ts', nonce: 1 });
    fireEvent.click(screen.getByText('feat: add x'));
    expect(activeTab()).toBe(`repo-diff:a:${COMMIT.hash}`);
  });
});

describe('приглушённые строки', () => {
  it('worktree вне проекта, предел поиска и отказ git в копии', async () => {
    bridge.setHandler('changes.repos', () => answer([repo({ outsideWorktrees: 2 }), repo({ path: 'broken', branch: null, base: null, mergeBase: null, failed: true })], true));
    await renderPanel();
    expect(within(copy('a')).getByText('2 worktrees outside the project folder')).toBeTruthy();
    expect(within(copy('broken')).getByText("Git couldn't read this repository")).toBeTruthy();
    expect(copy('broken').textContent).not.toContain('No changes');
    expect(copy('broken').textContent).not.toContain('Detached HEAD');
    expect(screen.getByText('Not all repositories are shown — the folder search hit its limit')).toBeTruthy();
  });

  it('копий нет — текст по центру', async () => {
    bridge.setHandler('changes.repos', () => answer([]));
    await renderPanel();
    expect(screen.getByText('No git repositories in this folder')).toBeTruthy();
  });

  it('отказ changes.repos — текст по причине', async () => {
    bridge.setHandler('changes.repos', () => {
      throw { code: 'internal', message: 'нет git', data: { reason: 'git-missing' } };
    });
    await renderPanel();
    expect(screen.getByText('Git not found')).toBeTruthy();
  });
});

describe('выбор режима', () => {
  it('вид один и тот же без сессий, с сессией codex и с сессией claude', async () => {
    const views: string[] = [];
    for (const sessions of [[], [makeSession('s-01', 'one', { provider: 'codex' })], [makeSession('s-01', 'one', { provider: 'claude' })]]) {
      const { container } = await renderPanel(work(sessions));
      expect(rows()).toEqual(['a', 'a/.worktrees/w', 'g/b']);
      // id и ссылки на них radix раздаёт по порядку отрисовки.
      views.push(container.innerHTML.replace(/ (id|aria-controls)="[^"]*"/g, ''));
      cleanup();
    }
    expect(new Set(views).size).toBe(1);
  });

  it('пока worktrees.available не ответил, отказ changes.project не показывается', async () => {
    let reply: (value: { available: boolean }) => void = () => {};
    bridge.setHandler('worktrees.available', () => new Promise<{ available: boolean }>((resolve) => {
      reply = resolve;
    }));
    await renderPanel(chosen());
    expect(count('changes.project')).toBe(1);
    expect(screen.getByText('Loading…')).toBeTruthy();
    expect(screen.queryByText(NOT_A_REPO)).toBeNull();
    expect(count('changes.repos')).toBe(0);
    await act(async () => reply({ available: false }));
    await flush();
    expect(rows()).toHaveLength(3);
  });

  it('git-проект — панель сессии, changes.repos не зовётся', async () => {
    bridge.setHandler('worktrees.available', () => ({ available: true }));
    bridge.setHandler('changes.project', () => ({ patch: '', files: [file('x.ts')], stats: { additions: 1, deletions: 0 }, branch: 'master' }));
    await renderPanel(chosen());
    expect(screen.getByText('master (project folder)')).toBeTruthy();
    expect(screen.queryByRole('heading', { name: 'Repositories' })).toBeNull();
    expect(count('worktrees.available')).toBe(1);
    expect(count('changes.repos')).toBe(0);
  });

  it('хост без changes.repos — панель сессии с «not a git repository», о папке не спрашивают', async () => {
    bridge.setHostMethods(REQUIRED_METHODS.filter((method) => method !== 'changes.repos'));
    await renderPanel(chosen());
    expect(screen.getByText(NOT_A_REPO)).toBeTruthy();
    expect(count('worktrees.available')).toBe(0);
    expect(count('changes.repos')).toBe(0);
  });

  it('Refresh перечитывает копии и заново спрашивает о папке: после git init — панель сессии, и обратно', async () => {
    let git = false;
    bridge.setHandler('worktrees.available', () => ({ available: git }));
    await renderPanel();
    expect(count('worktrees.available')).toBe(1);
    expect(count('changes.repos')).toBe(1);
    refreshFromMenu();
    await flush();
    expect(count('worktrees.available')).toBe(2);
    expect(count('changes.repos')).toBe(2);

    git = true;
    refreshFromMenu();
    await flush();
    expect(screen.getByText('Choose a session to see its changes')).toBeTruthy();
    git = false;
    refreshFromMenu();
    await flush();
    expect(screen.getByRole('heading', { name: 'Repositories' })).toBeTruthy();
  });

  it('смена проекта спрашивает о новой папке', async () => {
    bridge.setHandler('worktrees.available', (params) => ({ available: (params as { projectPath: string }).projectPath !== PROJECT }));
    const view = await renderPanel();
    expect(rows()).toHaveLength(3);
    view.rerender(panel(work([], '/tmp/git')));
    await flush();
    expect(rows()).toEqual([]);
    expect(screen.getByText('Choose a session to see its changes')).toBeTruthy();
    expect(bridge.calls.filter((call) => call.method === 'worktrees.available').map((call) => call.params)).toEqual([{ projectPath: PROJECT }, { projectPath: '/tmp/git' }]);
  });

  it('обрыв связи вид не меняет', async () => {
    await renderPanel();
    act(() => useHostStore.setState({ status: { state: 'connecting' } }));
    expect(rows()).toHaveLength(3);
  });
});
