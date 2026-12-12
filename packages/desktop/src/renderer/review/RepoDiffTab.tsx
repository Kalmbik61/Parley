/**
 * Тело вкладки диффа вложенного репозитория не-git проекта (план 2026-12-05, §4.5). Вид — общий с
 * вкладкой диффа сессии (`DiffView`); корень — папка проекта: пути `changes.repos` уже идут от неё, а
 * копию репозитория по пути находит main (§4.4).
 *
 * - Режим ветки — файлы копии из `useRepoChanges`, левая сторона — `mergeBase` (без коммитов все файлы
 *   `A` и левая сторона не читается). Режим коммита — `files.gitCommitFiles(root, hash, repo)`.
 * - Заметок нет: они принадлежат сессии.
 * - Хост без `changes.repos` — кнопка перезапуска и ни одного вызова, как у `DiffTab`.
 */

import { useEffect, useMemo, useState } from 'react';
import type { WindowWorkEntry } from '@parley/core';
import type { ParleyBridge } from '../../shared/bridge.js';
import type { DiffFile, FileRoot } from '../../shared/files-types.js';
import { decodeIpcError } from '../../shared/ipc-error.js';
import type { TabSpec } from '../../shared/layout-types.js';
import { errorText, S } from '../../shared/strings.js';
import { useHostSupports } from '../lib/capabilities.js';
import { ErrorBoundary } from '../shell/ErrorBoundary.js';
import { useHostStore } from '../store/host.js';
import { useUiStore } from '../store/ui.js';
import { Button } from '../ui/button.js';
import { DiffView } from './DiffTab.js';
import type { DiffMode } from './FileDiffSection.js';
import { useRepoChanges } from './use-repo-changes.js';

export interface RepoDiffTabProps {
  bridge: ParleyBridge;
  workKey: string;
  entry: WindowWorkEntry;
  tab: Extract<TabSpec, { kind: 'repo-diff' }>;
  /** Шрифт редактора из настроек, как у вкладки диффа сессии. */
  font?: { family: string; size: number };
}

function Centered({ children }: { children: string }): JSX.Element {
  return <div className="flex h-full items-center justify-center p-4 text-center text-sm text-muted-foreground">{children}</div>;
}

type CommitFiles = { files: DiffFile[] | null; error: string | null };

const NO_COMMIT_FILES: CommitFiles = { files: null, error: null };

/** Файлы коммита копии: один вызов на коммит — коммит неизменен, сигналы обновления его не трогают. */
function useCommitFiles(files: ParleyBridge['files'], root: FileRoot, repo: string, hash: string | null): CommitFiles {
  const [state, setState] = useState(NO_COMMIT_FILES);
  useEffect(() => {
    setState(NO_COMMIT_FILES);
    if (hash === null) return undefined;
    let alive = true;
    files.gitCommitFiles(root, hash, repo).then(
      (list) => {
        if (alive) setState({ files: list, error: null });
      },
      (error: unknown) => {
        const info = decodeIpcError(error);
        console.warn('[parley] repo diff: gitCommitFiles', info.code, info.message);
        if (alive) setState({ files: null, error: errorText(info.code, S.errors.actions.loadDiff) });
      },
    );
    return () => {
      alive = false;
    };
  }, [files, root, repo, hash]);
  return state;
}

export function RepoDiffTab({ bridge, workKey, entry, tab, font }: RepoDiffTabProps): JSX.Element {
  const supported = useHostSupports('changes.repos');
  const connected = useHostStore((state) => state.status.state === 'connected');
  const { commit } = tab;
  const changes = useRepoChanges({ bridge, entry, enabled: supported && commit === null });
  const root = useMemo<FileRoot>(() => ({ workKey, spec: { kind: 'project' } }), [workKey]);
  const commitFiles = useCommitFiles(bridge.files, root, tab.repo, supported ? commit : null);

  const repo = changes.data?.repos.find((candidate) => candidate.path === tab.repo);
  const base = repo?.mergeBase ?? 'HEAD';
  const mode = useMemo<DiffMode>(() => (commit === null ? { kind: 'branch', base } : { kind: 'commit', hash: commit }), [commit, base]);

  if (connected && !supported) {
    return (
      <div className="flex h-full items-center justify-center p-4">
        <Button type="button" variant="outline" size="sm" onClick={() => useUiStore.getState().confirmRestartHost()}>
          {S.statusBar.hostOutdated}
        </Button>
      </div>
    );
  }

  const error = commit === null ? changes.error : commitFiles.error;
  if (error !== null) return <Centered>{error}</Centered>;
  if (commit === null) {
    if (changes.data === null) return <Centered>{S.changes.loading}</Centered>;
    if (repo === undefined) return <Centered>{S.changes.repoGone}</Centered>;
    // git отказал в этой копии: списки пусты, но это не «изменений нет».
    if (repo.failed) return <Centered>{errorText('failed', S.errors.actions.loadChanges)}</Centered>;
  }
  const files = commit === null ? (repo?.files ?? null) : commitFiles.files;
  if (files === null) return <Centered>{S.changes.loading}</Centered>;
  if (files.length === 0) return <Centered>{S.changes.noChanges}</Centered>;

  return (
    <div className="h-full min-h-0">
      <ErrorBoundary title={S.files.editorFailed}>
        <DiffView
          bridge={bridge}
          workKey={workKey}
          tabId={tab.id}
          root={root}
          files={files}
          mode={mode}
          version={commit === null ? changes.data : files}
          font={font}
          notes={null}
        />
      </ErrorBoundary>
    </div>
  );
}
