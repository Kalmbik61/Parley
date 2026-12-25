/** Документы задачи в панели (6.4б): файл проекта открывается вкладкой Parley, пропавший помечен и остаётся в списке. */
import type { ParleyBridge } from '../../shared/bridge.js';
import { decodeIpcError } from '../../shared/ipc-error.js';
import { S } from '../../shared/strings.js';
import { Button } from '../ui/button.js';
import { DocumentList } from './DocumentList.js';
import type { TaskDetailsView } from './task-extras.js';
import type { Edit } from './task-edit.js';
import type { FlowBridge } from './task-store.js';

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
      <DocumentList documents={documents} workKey={workKey}
        onMove={(documentId, afterDocumentId) => { void edit(change => bridge.call('tasks.document.move', { ...change, documentId, afterDocumentId })); }}
        onRemove={documentId => { void edit(change => bridge.call('tasks.document.remove', { ...change, documentId })); }} />
      {files !== undefined && (
        <div className="flex flex-wrap gap-1.5">
          <Button type="button" size="sm" variant="secondary" onClick={() => { void attach('project'); }}>{T.addProjectFile}</Button>
          <Button type="button" size="sm" variant="secondary" onClick={() => { void attach('attachment'); }}>{T.attachFile}</Button>
        </div>
      )}
    </section>
  );
}
