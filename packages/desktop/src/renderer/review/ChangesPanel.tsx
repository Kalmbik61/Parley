/**
 * Вкладка «Изменения» правого сайдбара (кусок 8.2b, спека 11.1, 11.2): шапка `ветка → база`,
 * главная кнопка и секции. Данные — `useChanges` (8.2a), решения — `review/state.ts`; здесь только
 * разметка и явные действия человека.
 *
 * Не-git папка проекта (план 2026-12-05, §4.6): вместо панели сессии — `NestedChangesPanel` со всеми
 * вложенными репозиториями. Режим выбирает обёртка `ChangesPanel` по `worktrees.available`.
 *
 * Хост старее окна (решение сверки I9): его `worktrees.diff` отвечает без `stats`, `commits` и
 * `mergeBase` — без `worktrees.mergeCheck` (признак хоста этапа 8) вместо тела кнопка перезапуска
 * и ни одного вызова.
 *
 * «Отбросить worktree…» — двухшаговый поток прежней панели как есть: второй вопрос — своё
 * состояние, потому что `ConfirmDialog` сам закрывается после `onConfirm`, и общий флаг стёр бы
 * переход на второй шаг. Отброшенный worktree закрытой сессии хост оставляет в карте — вкладка
 * помнит его в сторе ревью и показывает своё состояние, а не ошибку git (перенос 8.2b).
 */

import { useCallback, useEffect, useRef, useState } from 'react';
import { MoreHorizontal } from 'lucide-react';
import { toast } from 'sonner';
import type { DiffFile, WindowWorkEntry } from '@parley/core';
import { refKey, type SessionRef } from '@parley/protocol';
import type { ParleyBridge } from '../../shared/bridge.js';
import { decodeIpcError } from '../../shared/ipc-error.js';
import { errorText, S } from '../../shared/strings.js';
import { ConfirmDialog } from '../components/dialogs/ConfirmDialog.js';
import { fileTabIds } from '../files/close-guard.js';
import { tabId } from '../layout/ids.js';
import { useLayoutStore } from '../layout/store.js';
import { openTab } from '../layout/tree.js';
import { useHostSupports } from '../lib/capabilities.js';
import { sessionRowLabel, sessionTag } from '../lib/participant.js';
import { useActivityStore } from '../store/activity.js';
import { useHostStore } from '../store/host.js';
import { useUiStore } from '../store/ui.js';
import type { SendWithToastDeps } from '../terminal/send.js';
import { Button } from '../ui/button.js';
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from '../ui/dropdown-menu.js';
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '../ui/select.js';
import { ConflictsSection } from './ConflictsSection.js';
import { NestedChangesPanel } from './NestedChangesPanel.js';
import { PrimaryAction } from './PrimaryAction.js';
import { Centered, CommitRow, FILE_ROW_HEIGHT, FileRow, MoreUntrackedRow } from './rows.js';
import { Section } from './Section.js';
import { changesSections, type ChangesSource } from './state.js';
import { changesSessionOf, useReviewStore } from './store.js';
import { useChanges } from './use-changes.js';
import { VirtualRows } from './VirtualRows.js';

export interface ChangesPanelProps {
  bridge: ParleyBridge;
  workKey: string;
  /** Активная работа. */
  entry: WindowWorkEntry;
  /** `SendWithToastDeps` окна, из `AppShell` (7.2). */
  sendDeps: SendWithToastDeps;
}

type SectionKey = 'conflicts' | 'uncommitted' | 'branch' | 'commits';

/**
 * Репозиторий ли папка проекта (`worktrees.available`): при монтировании, смене проекта и по `recheck()`.
 * `null` — ответа об этом проекте ещё нет (или хост не знает `changes.repos` и спрашивать незачем).
 * Отказ вызова считается git-проектом: остаётся панель сессии, она сама покажет свою ошибку.
 */
function useGitProject(bridge: ParleyBridge, projectPath: string, enabled: boolean): { git: boolean | null; recheck(): void } {
  const [answer, setAnswer] = useState<{ projectPath: string; git: boolean } | null>(null);
  const [asked, setAsked] = useState(0);
  useEffect(() => {
    if (!enabled) return undefined;
    let stale = false;
    bridge.call('worktrees.available', { projectPath }).then(
      ({ available }) => {
        if (!stale) setAnswer({ projectPath, git: available });
      },
      (err: unknown) => {
        if (stale) return;
        console.warn('[parley] worktrees.available', decodeIpcError(err));
        // Прежний ответ о том же проекте сбой повторной проверки не отменяет.
        setAnswer((current) => (current?.projectPath === projectPath ? current : { projectPath, git: true }));
      },
    );
    return () => {
      stale = true;
    };
  }, [bridge, projectPath, enabled, asked]);
  const recheck = useCallback(() => setAsked((current) => current + 1), []);
  return { git: answer?.projectPath === projectPath ? answer.git : null, recheck };
}

export function ChangesPanel(props: ChangesPanelProps): JSX.Element {
  const { bridge, workKey, entry } = props;
  const supported = useHostSupports('changes.repos');
  const connected = useHostStore((state) => state.status.state === 'connected');
  const { git, recheck } = useGitProject(bridge, entry.projectPath, supported);
  // Без связи вид не меняется: ответ о проекте помнится, а список перечитает `useRepoChanges`.
  if (git === false && (supported || !connected)) {
    return <NestedChangesPanel bridge={bridge} workKey={workKey} entry={entry} onRefresh={recheck} />;
  }
  // Пока ответа нет, стоит панель сессии (для git-проекта ничего не меняется), но ошибку она придерживает:
  // в не-git папке `notARepo` мигнула бы перед списком репозиториев.
  return <SessionChangesPanel {...props} checking={supported && git === null} onRefresh={recheck} />;
}

function SessionChangesPanel({
  bridge,
  workKey,
  entry,
  sendDeps,
  checking,
  onRefresh,
}: ChangesPanelProps & {
  /** Ответа `worktrees.available` ещё нет: вместо ошибки — «Loading…». */
  checking: boolean;
  /** «Refresh» заново спрашивает и о том, репозиторий ли папка. */
  onRefresh(): void;
}): JSX.Element {
  const supported = useHostSupports('worktrees.mergeCheck');
  const connected = useHostStore((state) => state.status.state === 'connected');
  const chosen = useReviewStore((state) => state.changesSession);
  const sessionId = useLayoutStore((state) => changesSessionOf({ changesSession: chosen }, state, workKey, entry));
  const session = sessionId === null ? undefined : entry.map.sessions.find((candidate) => candidate.id === sessionId);
  const ref: SessionRef | null = sessionId === null ? null : { projectPath: entry.projectPath, workId: entry.map.work.id, sessionId };
  const key = ref === null ? null : refKey(ref);
  const discarded = useReviewStore((state) => key !== null && state.discarded[key] === true);
  const working = useActivityStore((state) => key !== null && state.byRef[key]?.activity.activity === 'working');

  // Старый хост, нет связи или отброшенный worktree — загрузки нет вовсе: sessionId: null.
  const loadable = supported && !discarded ? sessionId : null;
  const { source, error, refresh } = useChanges({ bridge, entry, sessionId: loadable });

  // Файлы ответа `conflict` слияния — до следующего обновления: живут, пока `source` тот же объект.
  const [mergeConflicts, setMergeConflicts] = useState<{ files: string[]; source: ChangesSource } | null>(null);
  const [collapsed, setCollapsed] = useState<Partial<Record<SectionKey, boolean>>>({});
  const [discardFirst, setDiscardFirst] = useState(false);
  const [discardSecond, setDiscardSecond] = useState(false);
  // Замок Discard (D7-12): повтор после успеха падал на отсутствующей ветке и давал ложный тост.
  // Ставится до закрытия вкладок, снимается при отказе диалога о буферах и по завершении вызова.
  const discarding = useRef(false);
  // Прокрутчик секций — элементом в состоянии: см. `VirtualRows`.
  const [scroller, setScroller] = useState<HTMLDivElement | null>(null);

  if (connected && !supported) {
    return (
      <div className="flex flex-1 items-center justify-center p-4">
        <Button type="button" variant="outline" size="sm" onClick={() => useUiStore.getState().confirmRestartHost()}>
          {S.statusBar.hostOutdated}
        </Button>
      </div>
    );
  }

  const toggle = (section: SectionKey): void => setCollapsed((current) => ({ ...current, [section]: current[section] !== true }));
  const isOpen = (section: SectionKey): boolean => collapsed[section] !== true;

  const openDiff = (commit: string | null): string | null => {
    if (sessionId === null) return null;
    const id = tabId.diff(sessionId, commit);
    useLayoutStore.getState().apply(workKey, (layout) => openTab(layout, { kind: 'diff', id, sessionId, commit }));
    return id;
  };
  // Переход к файлу во вкладке диффа делает 8.3 по разовой записи стора ревью.
  const openFile = (path: string): void => {
    const id = openDiff(null);
    if (id !== null) useReviewStore.getState().revealFile(workKey, id, path);
  };

  const worktree = session?.worktree ?? null;
  // Папку копии убрала уборка хоста: остаётся ветка (или, если она слита, ничего).
  const removed = worktree !== null && Boolean(worktree.removedAt);
  const branchDeleted = source?.kind === 'worktree' && source.diff.branchDeleted === true;
  const canDiscard = ref !== null && worktree !== null && worktree.createdAt !== null && !discarded && !branchDeleted;
  const discard = (force: boolean): void => {
    if (ref === null || key === null || discarding.current) return;
    discarding.current = true;
    // Вкладки файлов этого worktree — сначала, с вопросом о несохранённых (раунд fix-final-c, п. 3),
    // как у «Delete» сессии: иначе папка уходит из-под буферов с правками молча. «Отмена» — worktree
    // не отбрасывается.
    const store = useLayoutStore.getState();
    const own = fileTabIds(store.layouts[workKey], (root) => root.kind === 'worktree' && root.sessionId === ref.sessionId);
    const closing = own.length === 0 ? Promise.resolve(true) : store.requestCloseTabs(workKey, own);
    void closing.then(
      (closed) => {
        if (closed) callDiscard(ref, key, force);
        else discarding.current = false;
      },
      () => {
        discarding.current = false;
      },
    );
  };
  const callDiscard = (ref: SessionRef, key: string, force: boolean): void => {
    bridge.call('worktrees.discard', { ref, force }).then(
      // Своё обновление не нужно: отброшенному worktree `worktrees.diff` отвечать нечем — состояние из стора.
      () => {
        discarding.current = false;
        useReviewStore.getState().markDiscarded(key);
      },
      (err: unknown) => {
        discarding.current = false;
        const info = decodeIpcError(err);
        console.warn('[parley] worktrees.discard', info.code, info.message);
        toast.error(errorText(info.code, S.errors.actions.discardWorktree));
        // Первый вызов мог уже отбросить worktree (таймаут): обновление даст `worktreeMissing`.
        refresh();
      },
    );
  };

  const header = (
    <div className="flex h-9 shrink-0 items-center gap-1 px-1">
      <Select value={sessionId ?? ''} onValueChange={(next) => useReviewStore.getState().selectChangesSession(workKey, next)}>
        <SelectTrigger
          aria-label={S.changes.sessionPicker}
          // Выбор сессии — заголовок панели (спека окна 2026-09-29, 1.8: Caprasimo 17px), как в «Файлах».
          className="h-8 min-w-0 flex-1 border-transparent bg-transparent px-2 font-heading text-[17px] leading-[1.2] hover:border-transparent hover:bg-foreground/6"
          title={session === undefined ? S.changes.sessionPicker : sessionRowLabel(session.id, session.label)}
        >
          <SelectValue placeholder={S.changes.sessionPicker} />
        </SelectTrigger>
        <SelectContent>
          {entry.map.sessions.map((candidate) => {
            const label = sessionRowLabel(candidate.id, candidate.label);
            return (
              <SelectItem key={candidate.id} value={candidate.id} title={label} className="text-xs">
                <span className="block max-w-[min(480px,80vw)] truncate">{label}</span>
              </SelectItem>
            );
          })}
        </SelectContent>
      </Select>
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
          {canDiscard ? (
            <DropdownMenuItem className="text-destructive" onSelect={() => setDiscardFirst(true)}>
              {S.changes.discardWorktreeEllipsis}
            </DropdownMenuItem>
          ) : null}
        </DropdownMenuContent>
      </DropdownMenu>
    </div>
  );

  let summary: JSX.Element | null = null;
  if (source?.kind === 'worktree') {
    const heading = `${source.branch} → ${source.base}`;
    summary = (
      <div className="flex min-w-0 shrink-0 items-center gap-2 px-3 py-1 text-xs">
        <span className="min-w-0 flex-1 truncate font-mono text-[11px] text-muted-foreground" title={heading}>
          {heading}
        </span>
        {/* Два цвета (1.8): `+N` accent-2-700, `−N` accent-700; не --destructive — тот в светлой accent-800. */}
        <span className="shrink-0 font-bold tabular-nums">
          <span className="text-status-success-text">{`+${source.diff.stats.additions}`}</span>{' '}
          <span className="text-accent-700">{`−${source.diff.stats.deletions}`}</span>
        </span>
        <span className="shrink-0 text-muted-foreground">{S.changes.commitCount(source.diff.commits.length)}</span>
      </div>
    );
  } else if (source?.kind === 'project') {
    const folder = S.changes.projectFolder(source.changes.branch);
    summary = (
      <div className="flex min-w-0 shrink-0 flex-col gap-0.5 px-3 py-1 text-xs">
        <span className="truncate font-mono text-[11px] text-muted-foreground" title={folder}>
          {folder}
        </span>
        <span className="text-status-warning-text">{S.changes.projectFolderWarning}</span>
      </div>
    );
  } else if (source?.kind === 'pending') {
    summary = <div className="shrink-0 px-3 py-1 text-xs text-muted-foreground">{S.changes.worktreePending}</div>;
  }

  let body: JSX.Element;
  if (ref === null) body = <Centered>{S.changes.noSession}</Centered>;
  else if (discarded) body = <Centered>{S.changes.worktreeDiscarded}</Centered>;
  else if (error !== null) body = <Centered>{checking ? S.changes.loading : error}</Centered>;
  else if (source === null) body = <Centered>{S.changes.loading}</Centered>;
  else {
    const { uncommitted, branch, moreUntracked } = changesSections(source);
    const fileRows = (files: DiffFile[]): JSX.Element => (
      <VirtualRows
        scroller={scroller}
        items={files}
        rowHeight={FILE_ROW_HEIGHT}
        itemKey={(file) => file.path}
        renderRow={(file, style) => <FileRow key={file.path} file={file} style={style} onOpen={() => openFile(file.path)} />}
      />
    );
    const conflicts =
      mergeConflicts !== null && mergeConflicts.source === source
        ? mergeConflicts.files
        : source.kind === 'worktree' && source.check?.status === 'conflicts'
          ? source.check.files
          : [];
    body = (
      <>
        <PrimaryAction
          // Черновик сообщения — одной сессии: смена сессии в шапке начинает с пустого поля.
          key={key}
          bridge={bridge}
          workKey={workKey}
          sessionRef={ref}
          source={source}
          working={working}
          sendDeps={sendDeps}
          onChanged={refresh}
          onConflicts={(files) => {
            setMergeConflicts({ files, source });
            setCollapsed((current) => ({ ...current, conflicts: false }));
          }}
        />
        <div ref={setScroller} data-rows-scroll className="flex min-h-0 flex-1 flex-col overflow-y-auto py-1">
          <ConflictsSection files={conflicts} open={isOpen('conflicts')} onToggle={() => toggle('conflicts')} onOpenFile={openFile} />
          {source.kind === 'pending' ? null : (
            <Section
              title={S.changes.sections.uncommitted}
              count={uncommitted.length + moreUntracked}
              open={isOpen('uncommitted')}
              onToggle={() => toggle('uncommitted')}
            >
              {fileRows(uncommitted)}
              {moreUntracked > 0 ? <MoreUntrackedRow count={moreUntracked} /> : null}
            </Section>
          )}
          {source.kind === 'worktree' ? (
            <>
              <Section title={S.changes.sections.branchChanges} count={branch.length} open={isOpen('branch')} onToggle={() => toggle('branch')}>
                {fileRows(branch)}
              </Section>
              <Section title={S.changes.sections.commits} count={source.diff.commits.length} open={isOpen('commits')} onToggle={() => toggle('commits')}>
                {source.diff.commits.map((commit) => (
                  <CommitRow key={commit.hash} commit={commit} onOpen={() => openDiff(commit.hash)} />
                ))}
              </Section>
            </>
          ) : null}
        </div>
      </>
    );
  }

  const removedNote =
    removed && worktree !== null && ref !== null && !discarded && error === null && source?.kind === 'worktree' ? (
      <div className="shrink-0 px-3 py-1 text-xs text-muted-foreground">
        {branchDeleted ? S.changes.branchMergedDeleted : S.changes.copyRemoved(worktree.branch)}
      </div>
    ) : null;

  return (
    <div data-testid="changes-panel" className="flex min-h-0 flex-1 flex-col">
      {header}
      {ref !== null && !discarded && error === null ? summary : null}
      {removedNote}
      {body}
      <ConfirmDialog
        open={discardFirst}
        title={S.changes.discardWorktreeTitle(sessionTag(sessionId ?? ''))}
        description={removed ? S.changes.discardBranchDescription : S.changes.discardWorktreeDescription}
        confirmLabel={S.changes.discard}
        onConfirm={() => {
          // Незакоммиченное пропадёт — только второй вопрос шлёт force: true.
          if (source?.kind === 'worktree' && source.diff.uncommitted) setDiscardSecond(true);
          else discard(false);
        }}
        onOpenChange={setDiscardFirst}
      />
      <ConfirmDialog
        open={discardSecond}
        title={S.changes.discardAllConfirmTitle}
        confirmLabel={S.changes.discardAllConfirm}
        onConfirm={() => discard(true)}
        onOpenChange={setDiscardSecond}
      />
    </div>
  );
}
