/**
 * Строки правого сайдбара «Изменений»: файл, коммит и хвост неотслеживаемых. Общие для панели сессии
 * (`ChangesPanel.tsx`) и вида вложенных репозиториев (`NestedChangesPanel.tsx`).
 */

import type { CSSProperties } from 'react';
import type { BranchCommit, DiffFile } from '@parley/core';
import { displayLocale } from '../../shared/app-locale.js';
import { S } from '../../shared/strings.js';
import { FileTypeIcon } from '../components/FileTypeIcon.js';
import { cn } from '../lib/cn.js';

const FILE_STATUS: Record<string, string> = S.changes.fileStatus;

export function Centered({ children }: { children: string }): JSX.Element {
  return <div className="flex flex-1 items-center justify-center p-4 text-center text-sm text-muted-foreground">{children}</div>;
}

/** Высота строки файла (`h-[30px]`, пилюли от 30px — спека окна 2026-09-29, 1.8) — шаг виртуального списка. */
export const FILE_ROW_HEIGHT = 30;

/**
 * Строка правого сайдбара — пилюля с заливкой hover `text 6 %`. Вторичный текст внутри (буква статуса, автор
 * коммита) на этой заливке ниже 4.5:1 (наследство куска 1), поэтому на hover его цвет — основной: класс
 * подменяет переменную вторичного цвета для всего поддерева строки. Так же цвет текста успеха (`+N`,
 * accent-2-700: 4.31:1 на этой заливке в светлой теме): токен подменяется ступенью 800 (правки ревью куска 2);
 * `−N` (accent-700, 4.55:1) порог держит сам.
 */
export const ROW_HOVER =
  'transition-colors hover:bg-foreground/6 hover:[--muted-foreground:var(--foreground)] hover:[--status-success-text:var(--color-accent-2-800)]';

/** `label` — показанный вместо полного путь (вложенные репозитории показывают путь от копии); `title` — всегда полный. */
export function FileRow({ file, label, onOpen, style }: { file: DiffFile; label?: string; onOpen(): void; style?: CSSProperties }): JSX.Element {
  const title = file.oldPath === null ? file.path : `${file.oldPath} → ${file.path}`;
  return (
    <li className="min-w-0" {...(style === undefined ? null : { style })}>
      <button
        type="button"
        title={title}
        className={cn('flex h-[30px] w-full min-w-0 items-center gap-2 rounded-full px-3 text-left text-xs', ROW_HOVER)}
        onClick={onOpen}
      >
        <span className="w-3 shrink-0 font-mono text-[11px] font-bold text-muted-foreground" title={FILE_STATUS[file.status] ?? file.status}>
          {file.status}
        </span>
        <FileTypeIcon path={file.path} />
        <span className="min-w-0 flex-1 truncate">{label ?? file.path}</span>
        {/* Двоичный файл чисел не имеет (numstat `-`). `+N` — accent-2-700, `−N` — accent-700 (1.8). */}
        {file.additions === null ? null : <span className="shrink-0 text-[11px] font-semibold tabular-nums text-status-success-text">{`+${file.additions}`}</span>}
        {file.deletions === null ? null : <span className="shrink-0 text-[11px] font-semibold tabular-nums text-accent-700">{`−${file.deletions}`}</span>}
      </button>
    </li>
  );
}

export function CommitRow({ commit, onOpen }: { commit: BranchCommit; onOpen(): void }): JSX.Element {
  const when = new Date(commit.at).toLocaleString(displayLocale(), { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' });
  return (
    <li className="min-w-0">
      <button
        type="button"
        title={`${commit.hash.slice(0, 7)} ${commit.subject}\n${commit.author} · ${when}`}
        className={cn('flex w-full min-w-0 flex-col rounded-2xl px-3 py-1.5 text-left text-xs', ROW_HOVER)}
        onClick={onOpen}
      >
        <span className="flex w-full min-w-0 items-center gap-2">
          <span className="shrink-0 font-mono text-muted-foreground">{commit.hash.slice(0, 7)}</span>
          <span className="truncate">{commit.subject}</span>
        </span>
        <span className="w-full truncate text-muted-foreground">{`${commit.author} · ${when}`}</span>
      </button>
    </li>
  );
}

/** Неотслеживаемые сверх предела хоста: без строк и чисел. */
export function MoreUntrackedRow({ count }: { count: number }): JSX.Element {
  return (
    <li className="flex h-6 min-w-0 items-center px-3 text-xs text-muted-foreground" title={S.changes.moreUntrackedHint}>
      <span className="truncate">{S.changes.moreUntracked(count)}</span>
    </li>
  );
}
