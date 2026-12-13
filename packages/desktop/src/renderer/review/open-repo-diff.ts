/** Открытие вкладки диффа вложенного репозитория (план 2026-12-05, §4.5). */

import { tabId } from '../layout/ids.js';
import { useLayoutStore } from '../layout/store.js';
import { openTab } from '../layout/tree.js';
import { useReviewStore } from './store.js';

/** `commit: null` — изменения ветки копии; `filePath` — путь от папки проекта, как в `RepoChanges.files`. */
export function openRepoDiff(workKey: string, repo: string, commit: string | null, filePath?: string): void {
  const id = tabId.repoDiff(repo, commit);
  useLayoutStore.getState().apply(workKey, (layout) => openTab(layout, { kind: 'repo-diff', id, repo, commit }));
  if (filePath !== undefined) useReviewStore.getState().revealFile(workKey, id, filePath);
}
