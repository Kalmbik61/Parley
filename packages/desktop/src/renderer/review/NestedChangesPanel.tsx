/**
 * «Изменения» не-git проекта (план 2026-12-05, §4.6): все вложенные репозитории и их worktree разом,
 * у каждого — ветка, числа и секции, как у worktree-сессии. Выбора сессии нет: вид общий для папки и не
 * зависит ни от сессий, ни от провайдера. Только чтение — коммита, слияния и отбрасывания здесь нет.
 * Данные — `useRepoChanges`, порядок копий — как в ответе.
 */

import { useState } from 'react';
import { ChevronDown, ChevronRight, MoreHorizontal } from 'lucide-react';
import type { RepoChanges, WindowWorkEntry } from '@parley/core';
import type { ParleyBridge } from '../../shared/bridge.js';
import { S } from '../../shared/strings.js';
import { FileTypeIcon } from '../components/FileTypeIcon.js';
import { cn } from '../lib/cn.js';
import { Button } from '../ui/button.js';
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from '../ui/dropdown-menu.js';
import { openRepoDiff } from './open-repo-diff.js';
import { Centered, CommitRow, FILE_ROW_HEIGHT, FileRow, MoreUntrackedRow, ROW_HOVER } from './rows.js';
import { Section } from './Section.js';
import { branchSections } from './state.js';
import { useRepoChanges } from './use-repo-changes.js';
import { VirtualRows } from './VirtualRows.js';

export interface NestedChangesPanelProps {
  bridge: ParleyBridge;
  workKey: string;
  /** Активная работа; её папка проекта — не репозиторий. */
  entry: WindowWorkEntry;
  /** «Refresh» заново спрашивает и о том, репозиторий ли сама папка проекта. */
  onRefresh(): void;
}

type SectionKey = 'uncommitted' | 'branch' | 'commits';

function Muted({ children }: { children: string }): JSX.Element {
  return <div className="px-3 py-1 text-xs text-muted-foreground">{children}</div>;
}

/** Есть что показать под строкой копии: такие раскрыты по умолчанию. */
function hasChanges(repo: RepoChanges): boolean {
  return repo.files.length > 0 || repo.commits.length > 0;
}

function RepoHeader({ repo, open, onToggle }: { repo: RepoChanges; open: boolean; onToggle(): void }): JSX.Element {
  const branch = repo.branch ?? S.changes.repos.detached;
  const heading = repo.base === null || repo.base === repo.branch ? branch : `${branch} → ${repo.base}`;
  return (
    <button
      type="button"
      aria-expanded={open}
      className={cn('flex w-full min-w-0 flex-col gap-0.5 rounded-2xl px-3 py-1.5 text-left text-xs', ROW_HOVER)}
      onClick={onToggle}
    >
      <span className="flex w-full min-w-0 items-center gap-1.5">
        {open ? <ChevronDown className="size-3.5 shrink-0" /> : <ChevronRight className="size-3.5 shrink-0" />}
        <FileTypeIcon path={repo.path} kind="folder" open={open} />
        <span className="min-w-0 flex-1 truncate font-semibold" title={repo.path}>
          {repo.path}
        </span>
        {repo.kind === 'worktree' ? (
          <span className="shrink-0 rounded-full bg-foreground/6 px-1.5 text-[11px] text-muted-foreground">{S.changes.repos.worktree}</span>
        ) : null}
      </span>
      {repo.failed ? (
        <span className="w-full truncate text-status-warning-text" title={S.changes.repos.failed}>
          {S.changes.repos.failed}
        </span>
      ) : (
        <span className="flex w-full min-w-0 items-center gap-2">
          <span className="min-w-0 flex-1 truncate font-mono text-[11px] text-muted-foreground" title={heading}>
            {heading}
          </span>
          {hasChanges(repo) ? (
            <>
              <span className="shrink-0 font-bold tabular-nums">
                <span className="text-status-success-text">{`+${repo.stats.additions}`}</span>{' '}
                <span className="text-accent-700">{`−${repo.stats.deletions}`}</span>
              </span>
              <span className="shrink-0 text-muted-foreground">{S.changes.commitCount(repo.commits.length)}</span>
            </>
          ) : (
            <span className="shrink-0 text-muted-foreground">{S.changes.noChanges}</span>
          )}
        </span>
      )}
    </button>
  );
}

export function NestedChangesPanel({ bridge, workKey, entry, onRefresh }: NestedChangesPanelProps): JSX.Element {
  const { data, error, refresh } = useRepoChanges({ bridge, entry, enabled: true });
  // Только выбор человека; без него копия раскрыта, если в ней есть изменения или коммиты.
  const [expanded, setExpanded] = useState<Record<string, boolean>>({});
  const [collapsed, setCollapsed] = useState<Record<string, boolean>>({});
  // Прокрутчик списка — элементом в состоянии: см. `VirtualRows`.
  const [scroller, setScroller] = useState<HTMLDivElement | null>(null);

  const renderRepo = (repo: RepoChanges): JSX.Element => {
    const open = expanded[repo.path] ?? hasChanges(repo);
    const { uncommitted, branch, moreUntracked } = branchSections(repo);
    const section = (key: SectionKey): { open: boolean; onToggle(): void } => {
      const id = `${repo.path}\0${key}`;
      return { open: collapsed[id] !== true, onToggle: () => setCollapsed((current) => ({ ...current, [id]: current[id] !== true })) };
    };
    const fileRows = (files: RepoChanges['files']): JSX.Element => (
      <VirtualRows
        scroller={scroller}
        items={files}
        rowHeight={FILE_ROW_HEIGHT}
        itemKey={(file) => file.path}
        renderRow={(file, style) => (
          <FileRow
            key={file.path}
            file={file}
            // Пути ответа — от папки проекта; под строкой копии показывается путь от копии.
            label={file.path.startsWith(`${repo.path}/`) ? file.path.slice(repo.path.length + 1) : file.path}
            style={style}
            onOpen={() => openRepoDiff(workKey, repo.path, null, file.path)}
          />
        )}
      />
    );
    return (
      <section key={repo.path} aria-label={repo.path} data-repo={repo.path} className={cn('flex min-w-0 flex-col', repo.kind === 'worktree' && 'pl-5')}>
        <RepoHeader repo={repo} open={open} onToggle={() => setExpanded((current) => ({ ...current, [repo.path]: !open }))} />
        {open ? (
          <div className="flex min-w-0 flex-col pl-3">
            {uncommitted.length + moreUntracked > 0 ? (
              <Section title={S.changes.sections.uncommitted} count={uncommitted.length + moreUntracked} {...section('uncommitted')}>
                {fileRows(uncommitted)}
                {moreUntracked > 0 ? <MoreUntrackedRow count={moreUntracked} /> : null}
              </Section>
            ) : null}
            {branch.length > 0 ? (
              <Section title={S.changes.sections.branchChanges} count={branch.length} {...section('branch')}>
                {fileRows(branch)}
              </Section>
            ) : null}
            {repo.commits.length > 0 ? (
              <Section title={S.changes.sections.commits} count={repo.commits.length} {...section('commits')}>
                {repo.commits.map((commit) => (
                  <CommitRow key={commit.hash} commit={commit} onOpen={() => openRepoDiff(workKey, repo.path, commit.hash)} />
                ))}
              </Section>
            ) : null}
          </div>
        ) : null}
        {repo.outsideWorktrees > 0 ? <Muted>{S.changes.repos.outside(repo.outsideWorktrees)}</Muted> : null}
      </section>
    );
  };

  let body: JSX.Element;
  if (error !== null) body = <Centered>{error}</Centered>;
  else if (data === null) body = <Centered>{S.changes.loading}</Centered>;
  else {
    body = (
      <div ref={setScroller} data-rows-scroll className="flex min-h-0 flex-1 flex-col overflow-y-auto py-1">
        {data.repos.length === 0 ? <Centered>{S.changes.repos.none}</Centered> : data.repos.map(renderRepo)}
        {data.truncated ? <Muted>{S.changes.repos.truncated}</Muted> : null}
      </div>
    );
  }

  return (
    <div data-testid="changes-panel" className="flex min-h-0 flex-1 flex-col">
      <div className="flex h-9 shrink-0 items-center gap-1 px-1">
        {/* Заголовок панели (спека окна 2026-09-29, 1.8: Caprasimo 17px) — на месте выбора сессии. */}
        <h2 className="min-w-0 flex-1 truncate px-2 font-heading text-[17px] leading-[1.2]">{S.changes.repos.title}</h2>
        <DropdownMenu>
          <DropdownMenuTrigger asChild>
            <Button type="button" variant="ghost" size="icon-xs" aria-label={S.changes.headerMenu} title={S.changes.headerMenu}>
              <MoreHorizontal className="size-3.5" aria-hidden="true" />
            </Button>
          </DropdownMenuTrigger>
          <DropdownMenuContent align="end">
            <DropdownMenuItem
              onSelect={() => {
                refresh();
                onRefresh();
              }}
            >
              {S.files.refresh}
            </DropdownMenuItem>
          </DropdownMenuContent>
        </DropdownMenu>
      </div>
      {body}
    </div>
  );
}
