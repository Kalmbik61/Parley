/**
 * Файлы в поле ввода — общие для чата и формы New task (этап 7.5): скрепка, чипы над полем, пути брошенных и
 * вставленных файлов, снимок из буфера.
 */
import type { ClipboardEvent, ReactNode } from 'react';
import { Paperclip } from 'lucide-react';
import type { ParleyBridge } from '../../shared/bridge.js';
import { S } from '../../shared/strings.js';
import { pasteHasOnlyImage } from '../terminal/drop.js';
import { Button } from '../ui/button.js';
import { AttachmentChip } from './AttachmentChip.js';

/** Пути файлов на диске. Пустой путь — у `File` нет места на диске (синтетический, снимок из буфера): пропускаем. */
export function filePaths(data: DataTransfer, bridge: ParleyBridge): string[] {
  return Array.from(data.files ?? []).map(file => bridge.app.pathForFile(file)).filter(path => path !== '');
}

/** Вставка: скопированные файлы — вложениями, картинка без файла — снимком, всё остальное вставляется текстом само. */
export function pasteFiles(event: ClipboardEvent, bridge: ParleyBridge, attach: (paths: string[]) => void, pasteImage: () => Promise<string | null>): void {
  const paths = filePaths(event.clipboardData, bridge);
  if (paths.length > 0) {
    event.preventDefault();
    attach(paths);
    return;
  }
  if (!pasteHasOnlyImage(event.clipboardData)) return;
  event.preventDefault();
  void pasteImage().then(saved => { if (saved !== null) attach([saved]); });
}

export function AttachButton({ disabled, onClick, testId }: { disabled?: boolean; onClick(): void; testId?: string }): JSX.Element {
  return (
    <Button type="button" variant="outline" data-testid={testId} disabled={disabled} title={S.chat.composer.attach} aria-label={S.chat.composer.attach}
      onClick={onClick} className="size-[38px] shrink-0 rounded-full px-0">
      <Paperclip className="size-4" aria-hidden="true" />
    </Button>
  );
}

export function AttachmentRow({ paths, bridge, onRemove, testId, mark }: {
  paths: readonly string[]; bridge: ParleyBridge; onRemove(path: string): void; testId?: string;
  /** Обёртка чипа: форма выделяет файл, из-за которого задача не записалась. */
  mark?: (path: string, chip: ReactNode) => ReactNode;
}): JSX.Element | null {
  if (paths.length === 0) return null;
  return (
    // Предел высоты: десятки брошенных файлов не должны вытеснить поле и ленту — лишние прокручиваются.
    <div data-testid={testId} className="flex max-h-[124px] flex-wrap items-center gap-2 overflow-y-auto">
      {paths.map(path => {
        const chip = <AttachmentChip key={path} path={path} bridge={bridge} size="composer" onRemove={() => onRemove(path)} />;
        return mark === undefined ? chip : mark(path, chip);
      })}
    </div>
  );
}
