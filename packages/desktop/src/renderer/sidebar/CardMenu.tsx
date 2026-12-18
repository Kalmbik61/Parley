/**
 * Меню карточки работы по правой кнопке (кусок 3.4, спека 6.4). Действия без внешнего
 * состояния меню делает само — сторы и мост; наружу — только то, что живёт у карточки:
 * переименование на месте и вкладка почты.
 *
 * Пункты с методами, которых хост не знает, спрятаны (`useHostSupports`, спека 3.2).
 * Ошибка хоста или main — тост `errorText(код, действие)`; текст хоста — только в
 * консоль (сквозное правило E.1).
 *
 * «Delete…»: хост отвечает `conflict`, пока у работы есть живая сессия. Поэтому после
 * подтверждения окно закрывает вкладки файлов работы (вопрос о правках, 7.3a), останавливает
 * живые сессии и только затем удаляет работу.
 * Подтверждение — согласие человека на остановку (рамка 15.1); без него ни одного вызова.
 */

import { useRef, useState, type ReactNode } from 'react';
import { toast } from 'sonner';
import type { WindowWorkEntry, WorkStatus } from '@parley/core';
import type { ParleyBridge } from '../../shared/bridge.js';
import { decodeIpcError } from '../../shared/ipc-error.js';
import { errorText, S } from '../../shared/strings.js';
import { ConfirmDialog } from '../components/dialogs/ConfirmDialog.js';
import { GuestCreateDialog } from '../components/dialogs/GuestAccess.js';
import { fileTabIds } from '../files/close-guard.js';
import { useLayoutStore } from '../layout/store.js';
import { useHostSupports } from '../lib/capabilities.js';
import { workTitleText } from '../lib/participant.js';
import { workKey } from '../lib/tree-order.js';
import { useUiStore } from '../store/ui.js';
import { useWorksStore } from '../store/works.js';
import {
  ContextMenu,
  ContextMenuCheckboxItem,
  ContextMenuContent,
  ContextMenuItem,
  ContextMenuSeparator,
  ContextMenuTrigger,
} from '../ui/context-menu.js';
import { useSidebarHold } from './use-sidebar-hold.js';
import { focusSidebarItem, returnCursorFocus } from './use-sidebar-keys.js';

/** Пункты спеки 6.4 — они же `data-card-action` пунктов. */
export type CardAction = 'pin' | 'unpin' | 'new-session' | 'new-room' | 'new-guest' | 'open-mail' | 'rename'
  | 'reveal' | 'copy-path' | 'finish' | 'reopen' | 'archive' | 'delete';

/** Действия без внешнего состояния меню делает само (сторы, мост); наружу — то, что у карточки. */
export interface CardMenuProps {
  entry: WindowWorkEntry;
  pinned: boolean;
  bridge: ParleyBridge;
  /** InlineRename своей карточки. */
  onRename(): void;
  /** Вкладка mail этой работы. */
  onOpenMail(): void;
  /** Карточка — триггер ui/context-menu. */
  children: ReactNode;
}

/**
 * «Разрушитель» читается и на подсветке фокуса: фон — общий `--accent` пункта, текст — свой
 * токен `--menu-destructive` (≥ 4.5:1 в обеих темах, `tokens.test.ts`). Прежний
 * `SessionMenu` красил фокус в `--destructive`, и в тёмной теме текст пропадал.
 */
export const DESTRUCTIVE_ITEM = 'text-menu-destructive focus:bg-accent focus:text-menu-destructive';

/** Ошибка вызова — в консоль как есть, человеку — английский текст по коду. */
function reportError(label: string, action: string): (error: unknown) => void {
  return (error) => {
    console.warn(`[parley] ${label}`, error);
    toast(errorText(decodeIpcError(error).code, action));
  };
}

export function CardMenu({ entry, pinned, bridge, onRename, onOpenMail, children }: CardMenuProps): JSX.Element {
  const { projectPath, map } = entry;
  const workId = map.work.id;
  const key = workKey(projectPath, workId);
  const [open, setOpen] = useState(false);
  const [guestOpen, setGuestOpen] = useState(false);
  const [confirm, setConfirm] = useState<'archive' | 'delete' | null>(null);
  // «Rename» открывает поле на месте заголовка; закрытое меню вернуло бы фокус на карточку
  // уже после того, как поле его взяло, — поле потеряло бы фокус и закрылось.
  const renameChosen = useRef(false);
  useSidebarHold(`card-menu ${key}`, open || guestOpen || confirm !== null);

  const canRename = useHostSupports('works.rename');
  const canSetStatus = useHostSupports('works.setStatus');
  const canSetCloseFinished = useHostSupports('works.setCloseFinished');
  const canDelete = useHostSupports('works.delete');
  const canCreateSession = useHostSupports('sessions.create');
  const canCreateRoom = useHostSupports('rooms.create');

  const status = map.work.status;
  const setStatus = (next: WorkStatus, action: string): void => {
    bridge.call('works.setStatus', { projectPath, workId, status: next }).catch(reportError('works.setStatus', action));
  };

  const setCloseFinished = (closeFinished: boolean): void => {
    bridge
      .call('works.setCloseFinished', { projectPath, workId, closeFinished })
      .catch(reportError('works.setCloseFinished', S.errors.actions.setCloseFinished));
  };

  const togglePin = (): void => {
    const { ui, patchUi } = useUiStore.getState();
    patchUi({ pinnedWorks: pinned ? ui.pinnedWorks.filter((item) => item !== key) : [...ui.pinnedWorks.filter((item) => item !== key), key] });
  };

  // Подтверждение открыто пунктом меню, которого уже нет: фокус — карточке (раунд 2).
  const focusCard = (event: Event): void => focusSidebarItem(event, { workKey: key, sessionId: null });

  const deleteWork = async (): Promise<void> => {
    // Сначала вкладки файлов работы (кусок 7.3a): вопрос о несохранённых правках до остановки
    // сессий. «Отмена» — ни `sessions.stop`, ни `works.delete`.
    const fileTabs = fileTabIds(useLayoutStore.getState().layouts[key], () => true);
    if (fileTabs.length > 0 && !(await useLayoutStore.getState().requestCloseTabs(key, fileTabs))) return;
    // Сессии — из свежего снимка: пока меню было открыто, какая-то могла запуститься.
    const fresh = useWorksStore.getState().entries.find((item) => workKey(item.projectPath, item.map.work.id) === key) ?? entry;
    for (const session of fresh.map.sessions) {
      if (session.lifecycle !== 'active') continue;
      await bridge.call('sessions.stop', { ref: { projectPath, workId, sessionId: session.id } });
    }
    await bridge.call('works.delete', { projectPath, workId });
    // Иначе удалённая работа осталась бы в ui.json навсегда.
    const { ui, patchUi } = useUiStore.getState();
    if (ui.pinnedWorks.includes(key)) patchUi({ pinnedWorks: ui.pinnedWorks.filter((item) => item !== key) });
  };

  return (
    <>
      <ContextMenu onOpenChange={setOpen}>
        <ContextMenuTrigger asChild>{children}</ContextMenuTrigger>
        <ContextMenuContent
          onCloseAutoFocus={(event) => {
            if (!renameChosen.current) {
              returnCursorFocus(event);
              return;
            }
            renameChosen.current = false;
            event.preventDefault();
          }}
        >
          <ContextMenuItem data-card-action={pinned ? 'unpin' : 'pin'} onSelect={togglePin}>
            {pinned ? S.cardMenu.unpin : S.cardMenu.pin}
          </ContextMenuItem>
          <ContextMenuSeparator />
          {canCreateSession ? (
            <ContextMenuItem
              data-card-action="new-session"
              onSelect={() => useUiStore.getState().openNewSessionDialog({ projectPath, workId })}
            >
              {S.cardMenu.newSession}
            </ContextMenuItem>
          ) : null}
          {canCreateRoom ? (
            <ContextMenuItem
              data-card-action="new-room"
              onSelect={() => useUiStore.getState().openNewSessionDialog({ projectPath, workId }, { room: true })}
            >
              {S.cardMenu.newRoom}
            </ContextMenuItem>
          ) : null}
          {status === 'active' ? <ContextMenuItem data-card-action="new-guest" onSelect={() => setGuestOpen(true)}>{S.guestAccess.create}</ContextMenuItem> : null}
          <ContextMenuItem data-card-action="open-mail" onSelect={onOpenMail}>
            {S.cardMenu.openMail}
          </ContextMenuItem>
          <ContextMenuSeparator />
          {canRename ? (
            <ContextMenuItem
              data-card-action="rename"
              onSelect={() => {
                renameChosen.current = true;
                onRename();
              }}
            >
              {S.cardMenu.rename}
            </ContextMenuItem>
          ) : null}
          <ContextMenuItem
            data-card-action="reveal"
            onSelect={() => {
              bridge.app.revealWork(projectPath, workId).catch(reportError('app.revealWork', S.errors.actions.revealWorkspace));
            }}
          >
            {S.cardMenu.reveal}
          </ContextMenuItem>
          <ContextMenuItem
            data-card-action="copy-path"
            onSelect={() => {
              navigator.clipboard.writeText(projectPath).catch((error: unknown) => console.warn('[parley] clipboard', error));
            }}
          >
            {S.cardMenu.copyPath}
          </ContextMenuItem>
          {canSetStatus ? (
            <>
              <ContextMenuSeparator />
              {status === 'active' ? (
                <ContextMenuItem data-card-action="finish" onSelect={() => setStatus('done', S.errors.actions.markWorkspaceDone)}>
                  {S.cardMenu.markDone}
                </ContextMenuItem>
              ) : (
                // У `done` и у `archived` (временный показ архивных, 6.3) — вернуть в работу.
                <ContextMenuItem data-card-action="reopen" onSelect={() => setStatus('active', S.errors.actions.reopenWorkspace)}>
                  {S.cardMenu.reopen}
                </ContextMenuItem>
              )}
              {status !== 'archived' ? (
                <ContextMenuItem data-card-action="archive" className={DESTRUCTIVE_ITEM} onSelect={() => setConfirm('archive')}>
                  {S.cardMenu.archive}
                </ContextMenuItem>
              ) : null}
            </>
          ) : null}
          {canSetCloseFinished ? (
            <>
              <ContextMenuSeparator />
              <ContextMenuCheckboxItem
                checked={map.work.closeFinished === true}
                onCheckedChange={setCloseFinished}
                title={S.cardMenu.closeFinishedHint}
              >
                {S.cardMenu.closeFinished}
              </ContextMenuCheckboxItem>
            </>
          ) : null}
          {canDelete ? (
            <>
              <ContextMenuSeparator />
              <ContextMenuItem data-card-action="delete" className={DESTRUCTIVE_ITEM} onSelect={() => setConfirm('delete')}>
                {S.cardMenu.deleteEllipsis}
              </ContextMenuItem>
            </>
          ) : null}
        </ContextMenuContent>
      </ContextMenu>

      {guestOpen ? <GuestCreateDialog bridge={bridge} work={{ projectPath, workId }} onOpenChange={setGuestOpen} onCloseAutoFocus={focusCard} /> : null}

      <ConfirmDialog
        open={confirm === 'archive'}
        title={S.cardMenu.archiveConfirmTitle(workTitleText(map.work.title))}
        description={S.cardMenu.archiveConfirmDescription}
        confirmLabel={S.cardMenu.archive}
        onConfirm={() => setStatus('archived', S.errors.actions.archiveWorkspace)}
        onOpenChange={(next) => setConfirm(next ? 'archive' : null)}
        onCloseAutoFocus={focusCard}
      />
      <ConfirmDialog
        open={confirm === 'delete'}
        title={S.cardMenu.deleteConfirmTitle(workTitleText(map.work.title))}
        description={S.cardMenu.deleteConfirmDescription(map.sessions.length)}
        confirmLabel={S.common.delete}
        onConfirm={() => {
          deleteWork().catch(reportError('works.delete', S.errors.actions.deleteWorkspace));
        }}
        onOpenChange={(next) => setConfirm(next ? 'delete' : null)}
        onCloseAutoFocus={focusCard}
      />
    </>
  );
}
