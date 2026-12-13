/**
 * Вкладка диффа вложенного репозитория (план 2026-12-05, §4.5). Monaco и `IntersectionObserver` в jsdom
 * нет: оба подменены, как в `DiffTab.test.tsx`.
 */

import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { NestedChanges, RepoChanges } from '@parley/core';
import type { DiffFile, FileRoot, TextFile } from '../../shared/files-types.js';
import type { TabSpec } from '../../shared/layout-types.js';
import { tabId } from '../layout/ids.js';
import { REQUIRED_METHODS } from '../lib/capabilities.js';
import { useActivityStore } from '../store/activity.js';
import { useHostStore } from '../store/host.js';
import { useUiStore } from '../store/ui.js';
import { createFakeBridge, type FakeBridge } from '../test-utils/fake-bridge.js';
import { monacoMock } from '../test-utils/monaco-mock.js';
import { makeWork } from '../test-utils/work-fixtures.js';
import { RepoDiffTab } from './RepoDiffTab.js';
import { useReviewStore } from './store.js';

vi.mock('@monaco-editor/react', async () => (await import('../test-utils/monaco-mock.js')).monacoReactMock);
vi.mock('../files/editor/monaco-setup.js', async () => (await import('../test-utils/monaco-mock.js')).monacoSetupMock);

const KEY = '/tmp/proj w-a';
const BASE = 'a'.repeat(40);
const HASH = 'b'.repeat(40);
const PROJECT: FileRoot = { workKey: KEY, spec: { kind: 'project' } };

/** Подставной `IntersectionObserver`: пересечения вызывает сам тест. */
class FakeIO {
  static all: FakeIO[] = [];
  readonly targets = new Set<Element>();
  constructor(readonly callback: IntersectionObserverCallback) {
    FakeIO.all.push(this);
  }
  observe(target: Element): void {
    this.targets.add(target);
  }
  unobserve(target: Element): void {
    this.targets.delete(target);
  }
  disconnect(): void {
    this.targets.clear();
  }
}

function intersect(paths: string[]): void {
  act(() => {
    for (const io of FakeIO.all) {
      const entries = [...io.targets]
        .filter((target) => paths.includes(target.getAttribute('data-diff-path') ?? ''))
        .map((target) => ({ target, isIntersecting: true }) as unknown as IntersectionObserverEntry);
      if (entries.length > 0) io.callback(entries, io as unknown as IntersectionObserver);
    }
  });
}

function text(value: string): TextFile {
  return { text: value, mtimeMs: 1, size: value.length, binary: false, utf8: true, readOnlyReason: null };
}

function file(path: string, status: DiffFile['status'] = 'M'): DiffFile {
  return { path, status, oldPath: null, additions: 1, deletions: 1 };
}

function repo(patch: Partial<RepoChanges> = {}): RepoChanges {
  return {
    path: 'a',
    kind: 'repo',
    worktreeOf: null,
    branch: 'feat',
    base: 'main',
    mergeBase: BASE,
    files: [file('a/x.ts')],
    uncommittedPaths: ['a/x.ts'],
    commits: [],
    stats: { additions: 1, deletions: 1 },
    uncountedUntracked: 0,
    outsideWorktrees: 0,
    failed: false,
    ...patch,
  };
}

function nested(...repos: RepoChanges[]): NestedChanges {
  return { repos, truncated: false };
}

const repoTab = (commit: string | null = null): Extract<TabSpec, { kind: 'repo-diff' }> => ({
  kind: 'repo-diff',
  id: tabId.repoDiff('a', commit),
  repo: 'a',
  commit,
});

let bridge: FakeBridge;
let scrolled: HTMLElement[];

function count(): number {
  return bridge.calls.filter((call) => call.method === 'changes.repos').length;
}

async function flush(ms = 0): Promise<void> {
  await act(async () => {
    await vi.advanceTimersByTimeAsync(ms);
  });
}

function renderTab(tab = repoTab()): ReturnType<typeof render> {
  // Работа без сессий: вид от сессий не зависит.
  return render(<RepoDiffTab bridge={bridge} workKey={KEY} entry={makeWork('w-a', { projectPath: '/tmp/proj' })} tab={tab} />);
}

function live(): typeof monacoMock.diffEditors {
  return monacoMock.diffEditors.filter((editor) => !editor.disposed);
}

beforeEach(() => {
  vi.useFakeTimers();
  FakeIO.all = [];
  vi.stubGlobal('IntersectionObserver', FakeIO);
  scrolled = [];
  Element.prototype.scrollIntoView = function scrollIntoView(this: HTMLElement) {
    scrolled.push(this);
  };
  monacoMock.reset();
  bridge = createFakeBridge();
  bridge.setHandler('changes.repos', () => nested(repo()));
  useHostStore.getState().init(bridge);
  bridge.setHostMethods([...REQUIRED_METHODS]);
  useActivityStore.setState({ byRef: {} });
  useReviewStore.setState({ changesSession: {}, revealed: {}, discarded: {} });
  useUiStore.setState((state) => ({ ui: { ...state.ui, diffView: 'split' } }));
  vi.spyOn(console, 'warn').mockImplementation(() => {});
});

afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  useHostStore.setState({ status: { state: 'connecting' } });
});

describe('RepoDiffTab: режим ветки', () => {
  it('файлы копии; левая сторона — gitShow по mergeBase, правая — readText, обе от папки проекта; заметок нет', async () => {
    bridge.setHandler('changes.repos', () => nested(repo({ path: 'g/b', files: [file('g/b/other.ts')] }), repo()));
    bridge.setGitShow(PROJECT, BASE, 'a/x.ts', text('before\n'));
    bridge.setFile(PROJECT, 'a/x.ts', text('after\n'));
    renderTab();
    await flush();
    expect(document.querySelector('[data-diff-path="a/x.ts"]')).not.toBeNull();
    expect(document.querySelector('[data-diff-path="g/b/other.ts"]')).toBeNull();
    intersect(['a/x.ts']);
    await flush();
    expect(bridge.gitShowCalls).toEqual([{ root: PROJECT, rev: BASE, path: 'a/x.ts' }]);
    expect(bridge.readTextCalls).toEqual([{ root: PROJECT, path: 'a/x.ts' }]);
    expect(live()[0]?.original.text).toBe('before\n');
    expect(live()[0]?.modified.text).toBe('after\n');
    expect(screen.queryByRole('button', { name: /Send/ })).toBeNull();
    expect(bridge.loadNotesCalls).toEqual([]);
  });

  it('репозиторий без коммитов: файлы A, левая сторона не читается', async () => {
    bridge.setHandler('changes.repos', () => nested(repo({ base: null, mergeBase: null, files: [file('a/x.ts', 'A')] })));
    bridge.setFile(PROJECT, 'a/x.ts', text('new\n'));
    renderTab();
    await flush();
    intersect(['a/x.ts']);
    await flush();
    expect(bridge.gitShowCalls).toEqual([]);
    expect(live()[0]?.modified.text).toBe('new\n');
  });

  it('обновление перечитывает стороны живого редактора', async () => {
    bridge.setGitShow(PROJECT, BASE, 'a/x.ts', text('before\n'));
    bridge.setFile(PROJECT, 'a/x.ts', text('v1\n'));
    renderTab();
    await flush();
    intersect(['a/x.ts']);
    await flush(2000);
    bridge.setFile(PROJECT, 'a/x.ts', text('v2\n'));
    act(() => useHostStore.setState((state) => ({ connections: state.connections + 1 })));
    await flush();
    expect(count()).toBe(2);
    expect(live().map((editor) => editor.modified.text)).toEqual(['v2\n']);
  });

  it('revealFile прокручивает к файлу', async () => {
    renderTab();
    await flush();
    act(() => useReviewStore.getState().revealFile(KEY, 'repo-diff:a', 'a/x.ts'));
    await flush();
    expect(scrolled).toContain(document.querySelector('[data-diff-path="a/x.ts"]'));
  });

  it('копии нет в ответе — repoGone', async () => {
    bridge.setHandler('changes.repos', () => nested(repo({ path: 'g/b' })));
    renderTab();
    await flush();
    expect(screen.getByText('This repository is no longer in the project folder')).toBeTruthy();
  });

  it('изменений нет — noChanges', async () => {
    bridge.setHandler('changes.repos', () => nested(repo({ files: [] })));
    renderTab();
    await flush();
    expect(screen.getByText('No changes')).toBeTruthy();
  });

  it('git отказал в копии — не «No changes», а отказ загрузки', async () => {
    bridge.setHandler('changes.repos', () => nested(repo({ files: [], failed: true })));
    renderTab();
    await flush();
    expect(screen.queryByText('No changes')).toBeNull();
    expect(screen.getByText(/Couldn't load changes/)).toBeTruthy();
  });
});

describe('RepoDiffTab: режим коммита', () => {
  it('файлы — из gitCommitFiles копии, стороны hash^ и hash; changes.repos не зовётся', async () => {
    bridge.setCommitFiles(PROJECT, HASH, [file('a/x.ts')]);
    bridge.setGitShow(PROJECT, `${HASH}^`, 'a/x.ts', text('before\n'));
    bridge.setGitShow(PROJECT, HASH, 'a/x.ts', text('after\n'));
    renderTab(repoTab(HASH));
    await flush();
    expect(bridge.gitCommitFilesCalls).toEqual([{ root: PROJECT, hash: HASH, repo: 'a' }]);
    intersect(['a/x.ts']);
    await flush();
    expect(live()[0]?.original.text).toBe('before\n');
    expect(live()[0]?.modified.text).toBe('after\n');
    expect(bridge.readTextCalls).toEqual([]);
    expect(count()).toBe(0);
  });

  it('отказ gitCommitFiles — текст по коду', async () => {
    bridge.setCommitFiles(PROJECT, HASH, { code: 'not_found', message: 'коммит не найден' });
    renderTab(repoTab(HASH));
    await flush();
    expect(screen.getByText("Couldn't load diff: not found.")).toBeTruthy();
  });
});

describe('RepoDiffTab: хост без changes.repos', () => {
  it('кнопка перезапуска и ни одного вызова — в обоих режимах', async () => {
    bridge.setHostMethods(REQUIRED_METHODS.filter((method) => method !== 'changes.repos'));
    const confirm = vi.spyOn(useUiStore.getState(), 'confirmRestartHost').mockImplementation(() => {});
    for (const commit of [null, HASH]) {
      renderTab(repoTab(commit));
      await flush();
      fireEvent.click(screen.getByRole('button'));
      cleanup();
    }
    expect(confirm).toHaveBeenCalledTimes(2);
    expect(count()).toBe(0);
    expect(bridge.gitCommitFilesCalls).toEqual([]);
  });
});
