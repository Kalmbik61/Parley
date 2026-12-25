/** Документы задачи в панели (6.4б): файл проекта открывается вкладкой Parley, пропавший помечен и остаётся в списке. */
import { ArrowUp, X } from 'lucide-react';
import type { ParleyBridge } from '../../shared/bridge.js';
import { decodeIpcError } from '../../shared/ipc-error.js';
import { S } from '../../shared/strings.js';
import { openFile } from '../files/Tree.js';
import { Button } from '../ui/button.js';
import type { TaskDetailsView } from './task-extras.js';
import type { Edit } from './task-edit.js';
import type { FlowBridge } from './task-store.js';

const icon = 'inline-flex size-7 shrink-0 items-center justify-center rounded-full hover:bg-foreground/10 disabled:opacity-40';

export function TaskDocuments({ bridge, documents, files, workKey, edit }: {
  bridge: FlowBridge; documents: TaskDetailsView['documents']; edit: Edit;
  /** Выбор файлов окна; без него добавить нечем. */
  files?: Pick<ParleyBridge['app'], 'chooseFiles'> | undefined;
  /** Работа проекта, во вкладках которой открывается файл. */
  workKey?: string | undefined;
}): JSX.Element {
  const T = S.flow.extras;
  const attach = async (kind: 'project' | 'attachment'): Promise<void> => {
    let paths: string[];
    try {
      paths = await files!.chooseFiles();
    } catch (error) {
      console.warn('[parley] chooseFiles', decodeIpcError(error).message);
      return;
    }
    // По одному: у каждого добавления своя версия задачи, и панель берёт следующую после ответа.
    let version: number | undefined;
    for (const path of paths) {
      const done = await edit(async change => {
        const result = await bridge.call('tasks.document.add', { ...change, version: version ?? change.version, kind, path });
        version = result.task.version;
      });
      if (!done) return;
    }
  };
  return (
    <section aria-label={T.documents} className="flex min-w-0 flex-col gap-1">
      <h3 className="text-xs font-medium uppercase text-muted-foreground">{T.documents}</h3>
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
            <button type="button" className={icon} aria-label={T.up(name)} disabled={index === 0}
              onClick={() => { void edit(change => bridge.call('tasks.document.move', { ...change, documentId: document.id, afterDocumentId: documents[index - 2]?.id ?? null })); }}>
              <ArrowUp className="size-3.5" aria-hidden="true" />
            </button>
            <button type="button" className={icon} aria-label={T.removeItem(name)}
              onClick={() => { void edit(change => bridge.call('tasks.document.remove', { ...change, documentId: document.id })); }}>
              <X className="size-3.5" aria-hidden="true" />
            </button>
          </div>
        );
      })}
      {files !== undefined && (
        <div className="flex flex-wrap gap-1.5">
          <Button type="button" size="sm" variant="secondary" onClick={() => { void attach('project'); }}>{T.addProjectFile}</Button>
          <Button type="button" size="sm" variant="secondary" onClick={() => { void attach('attachment'); }}>{T.attachFile}</Button>
        </div>
      )}
    </section>
  );
}
