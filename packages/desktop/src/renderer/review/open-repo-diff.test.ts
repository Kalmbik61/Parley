/** `openRepoDiff` (план 2026-12-05, §4.5): вкладка диффа репозитория и переход к файлу. */
import { beforeEach, describe, expect, it } from 'vitest';
import { bufferKey } from '../files/buffer.js';
import { useLayoutStore } from '../layout/store.js';
import { emptyLayout, groups } from '../layout/tree.js';
import { openRepoDiff } from './open-repo-diff.js';
import { useReviewStore } from './store.js';

const KEY = '/tmp/proj w-a';

function tabs() {
  return groups(useLayoutStore.getState().layouts[KEY]!).flatMap((group) => group.tabs);
}

beforeEach(() => {
  useLayoutStore.setState({ layouts: { [KEY]: emptyLayout() }, hydrated: { [KEY]: true }, pending: {} });
  useReviewStore.setState({ revealed: {} });
});

describe('openRepoDiff', () => {
  it('открывает вкладку копии; повтор не плодит вторую; без пути перехода нет', () => {
    openRepoDiff(KEY, 'a', null);
    openRepoDiff(KEY, 'a', null);
    expect(tabs()).toEqual([{ kind: 'repo-diff', id: 'repo-diff:a', repo: 'a', commit: null }]);
    expect(useReviewStore.getState().revealed).toEqual({});
  });

  it('с путём — переход к файлу в этой вкладке', () => {
    openRepoDiff(KEY, 'a', null, 'a/x.ts');
    expect(useReviewStore.getState().revealed[bufferKey(KEY, 'repo-diff:a')]).toEqual({ path: 'a/x.ts', nonce: 1 });
  });

  it('коммит — отдельная вкладка', () => {
    openRepoDiff(KEY, 'a', null);
    openRepoDiff(KEY, 'a', 'abc1234');
    expect(tabs().map((tab) => tab.id)).toEqual(['repo-diff:a', 'repo-diff:a:abc1234']);
  });
});
