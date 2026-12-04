/**
 * Вызов инструмента в ленте (план 2026-10-01, решения 3 и 10): строка «статус · имя · сводка», по клику
 * раскрывается — аргументы JSON моноширинно, результат в `pre` с пределом высоты и прокруткой, дифф
 * хунками. Длинная команда или путь строку не раздвигают: сводка обрезается многоточием, целиком она
 * в подсказке и в раскрытых аргументах. Усечение результата (64 КБ хоста), входа и диффа — явной
 * пометкой «откройте терминал».
 *
 * Картинки результата (`response.images`, скриншот MCP браузера) — ряд миниатюр под строкой вызова: он виден
 * и у свёрнутого вызова, а в раскрытом блоке Result не повторяется (там текст с пометками `[image png, 120 KB]`).
 *
 * Сжатый вид (`compact`) — вложенный вызов в карточке субагента: строка мельче, хунков у него нет.
 * Раскрытие управляется снаружи (лента помнит его по `id`: виртуальный список размонтирует строки вне
 * экрана) или, без `expanded`, самим элементом.
 */

import { useMemo, useState } from 'react';
import { Ban, Check, ChevronRight, LoaderCircle, X } from 'lucide-react';
import type { FeedTool, FeedToolStatus } from '@parley/core';
import { appI18n } from '../../../shared/app-locale.js';
import { S } from '../../../shared/strings.js';
import { cn } from '../../lib/cn.js';
import { formatDuration } from '../../lib/metrics-line.js';
import { toolHeadline } from '../feed-model.js';
import { DiffHunks } from './DiffHunks.js';
import { ToolImages } from './ToolImages.js';

export interface ToolItemProps {
  item: FeedTool;
  compact?: boolean;
  archived?: boolean;
  expanded?: boolean;
  onToggle?: () => void;
}

export function ToolStatusIcon({ status }: { status: FeedToolStatus }): JSX.Element {
  const label = S.chat.toolStatus[status];
  const className = 'size-3.5 shrink-0';
  switch (status) {
    case 'running':
      return <LoaderCircle aria-label={label} data-status="running" className={cn(className, 'animate-spin text-muted-foreground motion-reduce:animate-none')} />;
    case 'done':
      return <Check aria-label={label} data-status="done" className={cn(className, 'text-[var(--status-success-text)]')} />;
    case 'failed':
      return <X aria-label={label} data-status="failed" className={cn(className, 'text-destructive')} />;
    case 'rejected':
      return <Ban aria-label={label} data-status="rejected" className={cn(className, 'text-muted-foreground')} />;
  }
}

const PRE = 'm-0 overflow-auto whitespace-pre-wrap rounded-sm bg-muted px-2 py-1.5 font-mono text-xs leading-[18px] [overflow-wrap:anywhere]';

function Note({ children }: { children: string }): JSX.Element {
  return <p className="m-0 text-xs text-[var(--status-warning-text)]">{children}</p>;
}

export function ToolItem({ item, compact = false, archived = false, expanded, onToggle }: ToolItemProps): JSX.Element {
  const [ownOpen, setOwnOpen] = useState(false);
  const hasDetails = item.mcp === undefined;
  const open = hasDetails && (expanded ?? ownOpen);
  const toggle = onToggle ?? (() => setOwnOpen((value) => !value));
  const headline = toolHeadline(item.name, item.input);
  // Вход `Write` бывает в сотни КБ: JSON строится, только пока вызов раскрыт, и лишь при новом входе.
  const args = useMemo(() => (open ? JSON.stringify(item.input, null, 2) : ''), [open, item.input]);
  const outcome = item.mcp?.outcome;
  const elapsed = outcome === undefined || item.endedAt === undefined ? Number.NaN : Date.parse(item.endedAt) - Date.parse(item.at);
  const duration = !Number.isFinite(elapsed) ? null : elapsed >= 1000 ? formatDuration(elapsed)
    : new Intl.NumberFormat(appI18n.locale, { style: 'unit', unit: 'millisecond' }).format(Math.max(0, elapsed));
  const statusText = outcome !== undefined ? [S.chat.mcpOutcome[outcome], duration].filter(Boolean).join(' · ')
    : item.status === 'failed' || item.status === 'rejected' ? S.chat.toolStatus[item.status] : null;
  const progress = item.status === 'running' ? item.mcp?.progress : undefined;
  const progressText = progress === undefined ? null : [
    progress.total === undefined ? String(progress.progress) : `${progress.progress} / ${progress.total}`,
    progress.message,
  ].filter(Boolean).join(' · ');
  const images = archived ? [] : item.response?.images ?? [];
  const truncated = archived ? S.chat.previous.truncated : null;

  return (
    <div data-testid="chat-tool" data-tool-status={item.status} className="flex min-w-0 flex-col gap-1.5">
      <button
        type="button"
        aria-expanded={hasDetails ? open : undefined}
        disabled={!hasDetails}
        title={headline.summary ?? headline.name}
        onClick={toggle}
        className={cn(
          'flex w-full min-w-0 items-center gap-2 rounded-sm px-1.5 text-left hover:bg-foreground/7',
          compact ? 'h-6 text-xs' : 'h-7 text-sm',
        )}
      >
        {hasDetails ? (
          <ChevronRight className={cn('size-3.5 shrink-0 text-muted-foreground transition-transform', open && 'rotate-90')} aria-hidden="true" />
        ) : <span aria-hidden="true" className="size-3.5 shrink-0" />}
        {archived && item.status === 'running' ? null : <ToolStatusIcon status={item.status} />}
        <span data-tool-name="" className="max-w-[45%] shrink-0 truncate font-mono font-semibold">
          {headline.name}
        </span>
        {headline.summary === null ? null : (
          <span data-tool-summary="" className="min-w-0 flex-1 truncate font-mono text-muted-foreground">
            {headline.summary}
          </span>
        )}
        {progressText === null ? null : (
          <span data-mcp-progress="" title={progressText} className="min-w-0 flex-1 truncate text-xs text-muted-foreground">
            {progressText}
          </span>
        )}
        {statusText === null ? null : <span className="ml-auto shrink-0 text-xs text-muted-foreground">{statusText}</span>}
      </button>
      {images.length === 0 ? null : (
        <div className="pl-6">
          <ToolImages images={images} />
        </div>
      )}
      {open ? (
        <div data-testid="chat-tool-details" className="flex min-w-0 flex-col gap-1.5 pl-6">
          <span data-find-label className="text-xs text-muted-foreground">{S.chat.arguments}</span>
          <pre className={cn(PRE, 'max-h-48')}>{args}</pre>
          {item.truncated === true ? <Note>{truncated ?? S.chat.inputTruncated}</Note> : null}
          {item.patch === undefined || item.patch.length === 0 ? null : (
            <>
              <span data-find-label className="text-xs text-muted-foreground">{S.chat.changes}</span>
              <DiffHunks hunks={item.patch} />
              {item.patchTruncated === true ? <Note>{truncated ?? S.chat.patchTruncated}</Note> : null}
            </>
          )}
          {/* Законченный вызов без результата (правка файла Codex: в журнале у неё нет вывода) — без раздела Result. */}
          {item.response === undefined && item.status !== 'running' ? null : (
            <span data-find-label className="text-xs text-muted-foreground">{S.chat.result}</span>
          )}
          {item.response === undefined ? (
            item.status === 'running' ? <span className="text-xs text-muted-foreground">{S.chat.noResult}</span> : null
          ) : (
            <>
              <pre data-testid="chat-tool-result" className={cn(PRE, 'max-h-60')}>
                {item.response.text}
              </pre>
              {item.response.truncated ? <Note>{truncated ?? S.chat.resultTruncated}</Note> : null}
            </>
          )}
        </div>
      ) : null}
    </div>
  );
}
