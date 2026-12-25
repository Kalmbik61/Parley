/** Строки документов задачи и цели: файл проекта открывается вкладкой Parley, пропавший помечен и остаётся в списке. */
import { ArrowUp, X } from 'lucide-react';
import { S } from '../../shared/strings.js';
import { openFile } from '../files/Tree.js';
import { Button } from '../ui/button.js';
import type { TaskDetailsView } from './task-extras.js';

const icon = 'inline-flex size-7 shrink-0 items-center justify-center rounded-full hover:bg-foreground/10 disabled:opacity-40';

export type DocumentView = TaskDetailsView['documents'][number];

export function DocumentList({ documents, workKey, onMove, onRemove, onFind }: {
  documents: readonly DocumentView[];
  /** Работа проекта, во вкладках которой открывается файл. */
  workKey?: string | undefined;
  onMove(documentId: string, afterDocumentId: string | null): void;
  onRemove(documentId: string): void;
  /** «Указать файл» у пропавшего; без него строка только помечена. */
  onFind?: ((document: DocumentView) => void) | undefined;
}): JSX.Element {
  const T = S.flow.extras;
  return (
    <>
      {documents.map((document, index) => {
        const name = document.label ?? document.path.split('/').at(-1)!;
        return (
          <div key={document.id} className="flex min-w-0 items-center gap-1.5 text-sm" data-document={name} data-missing={document.missing ? '' : undefined}>
            <span className="min-w-0 flex-1 [overflow-wrap:anywhere]" title={document.path}>
              {document.kind === 'project' && !document.missing && workKey !== undefined
                ? <button type="button" className="text-left underline-offset-2 hover:underline" onClick={() => openFile({ workKey, spec: { kind: 'project' } }, document.path, false)}>{name}</button>
                : name}
              <span className="block text-xs text-muted-foreground">
                {document.kind === 'project' ? document.path : T.attached}{document.missing && <span className="text-destructive"> · {T.missing}</span>}
              </span>
            </span>
            {document.kind === 'attachment' && !document.missing && (
              <Button type="button" size="sm" variant="secondary" onClick={() => { void navigator.clipboard.writeText(document.path).catch(() => {}); }}>{T.copyPath}</Button>
            )}
            {document.missing && onFind !== undefined && (
              <Button type="button" size="sm" variant="secondary" onClick={() => onFind(document)}>{T.find}</Button>
            )}
            <button type="button" className={icon} aria-label={T.up(name)} disabled={index === 0}
              onClick={() => onMove(document.id, documents[index - 2]?.id ?? null)}>
              <ArrowUp className="size-3.5" aria-hidden="true" />
            </button>
            <button type="button" className={icon} aria-label={T.removeItem(name)} onClick={() => onRemove(document.id)}>
              <X className="size-3.5" aria-hidden="true" />
            </button>
          </div>
        );
      })}
    </>
  );
}
