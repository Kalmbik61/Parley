/**
 * Меню строки сессии в карточке (кусок 3.4, спека 6.4): пункты прежнего `SessionMenu.tsx`
 * (тот живёт у старого сайдбара до 3.5) плюс «Open to the side» и «Copy worktree path».
 * Действия меню делает само — через мост, сторы раскладки и зеркала `ui`; наружу — только
 * «Open», тот же вход, что клик по строке.
 *
 * «Open to the side»: сначала работа строки становится активной, затем сплит вправо в её
 * раскладке. Группа и размеры берутся внутри операции: у ещё не гидрированной работы
 * операция ждёт в очереди `apply` до `hydrate` и должна увидеть уже её раскладку.
 *
 * «Make lead» — у участника развёрнутой комнаты, не ведущего (`★`) и не закрытого, когда хост знает `rooms.setLead`:
 * сразу, без подтверждения, — смена ведущего обратима тем же пунктом у другого участника.
 *
 * «Rename» — первым пунктом, когда хост знает `sessions.rename`: поле на месте ярлыка открывает строка (`SessionInlineRename`),
 * меню лишь зовёт `onRename`. Закрытую сессию тоже можно переименовать.
 *
 * «Keep awake» — галочка у незакрытой сессии, когда хост знает `sessions.setKeepAwake`: человек запрещает хосту усыплять
 * сессию (спека сна агентов, 4.1). Галочка стоит по карте (`session.keepAwake`), клик шлёт обратное значение без подтверждения.
 *
 * У одной из нескольких выбранных строк вместо всех этих пунктов — меню выделения (`SelectionMenu`, `BatchActions.tsx`).
 */

import { useRetiredRoom } from '../lib/retired-mode.js';
import { useRef, useState, type ReactNode } from 'react';
import { toast } from 'sonner';
import type { SessionStatus, WorkSession } from '@parley/core';
import { liveStatus } from '@parley/core/session-state';
import { HOST_ERROR_REASONS } from '@parley/protocol';
import type { ParleyBridge } from '../../shared/bridge.js';
import { ownerKey } from '../../shared/browser-panels.js';
import { decodeIpcError } from '../../shared/ipc-error.js';
import type { TabSpec } from '../../shared/layout-types.js';
import { errorText, S, startErrorText } from '../../shared/strings.js';
import { pausePanel } from '../browser/panel/actions.js';
import { useServicePages } from '../browser/panel/service-feed.js';
import { ConfirmDialog } from '../components/dialogs/ConfirmDialog.js';
import { GuestAccessDialog } from '../components/dialogs/GuestAccess.js';
import { fileTabIds } from '../files/close-guard.js';
import { tabId } from '../layout/ids.js';
import { measureGroupSizes } from '../layout/measure.js';
import { useLayoutStore } from '../layout/store.js';
import { splitGroup } from '../layout/tree.js';
import { cn } from '../lib/cn.js';
import { useHostSupports } from '../lib/capabilities.js';
import { sessionRowLabel } from '../lib/participant.js';
import { useReviewStore } from '../review/store.js';
import { useProviderMissing } from '../store/provider-missing.js';
import { openShare, useShareable } from '../store/share.js';
import { openSwitchAgent } from '../store/switch-agent.js';
import { useUiStore } from '../store/ui.js';
import { canResume } from '../terminal/send.js';
import {
  ContextMenu,
  ContextMenuCheckboxItem,
  ContextMenuContent,
  ContextMenuItem,
  ContextMenuSeparator,
  ContextMenuTrigger,
} from '../ui/context-menu.js';
import { DESTRUCTIVE_ITEM } from './CardMenu.js';
import { SelectionMenu } from './BatchActions.js';
import { useSidebarHold } from './use-sidebar-hold.js';
import { focusSidebarItem, returnCursorFocus } from './use-sidebar-keys.js';

const STOPPABLE: ReadonlySet<SessionStatus> = new Set(['active', 'pending']);

export interface SessionRowMenuProps {
  workKey: string;
  projectPath: string;
  workId: string;
  session: WorkSession;
  bridge: ParleyBridge;
  /** «Open» — как клик по строке. */
  onOpen(): void;
  /** «Rename» — поле на месте ярлыка в строке. */
  onRename(): void;
  /** Комната участника и ведёт ли он её (`★`): только у строки развёрнутой комнаты — для «Make lead». */
  room?: { id: string; lead: boolean };
  /** Строка — триггер ui/context-menu. */
  children: ReactNode;
}

export function SessionRowMenu({ workKey, projectPath, workId, session, bridge, onOpen, onRename, room, children }: SessionRowMenuProps): JSX.Element {
  const [open, setOpen] = useState(false);
  const [guestOpen, setGuestOpen] = useState(false);
  const [confirm, setConfirm] = useState<'stop' | 'close' | 'delete' | null>(null);
  // «Rename» открывает поле на месте ярлыка; закрытое меню вернуло бы фокус строке уже после того, как поле его
  // взяло, — поле потеряло бы фокус и закрылось (тот же приём, что у `RoomRowMenu`).
  const renameChosen = useRef(false);
  useSidebarHold(`session-menu ${workKey} ${session.id}`, open || guestOpen || confirm !== null);

  const canRename = useHostSupports('sessions.rename');
  // Комнате снятого режима ведущего не меняют: хост откажет.
  const retiredRoom = useRetiredRoom(workKey, room?.id).retired;
  const canSetLead = useHostSupports('rooms.setLead') && !retiredRoom;
  const canKeepAwake = useHostSupports('sessions.setKeepAwake');
  const canSwitch = useHostSupports('sessions.switchAgent');
  const canLink = useHostSupports('link.create');
  // Провайдера сессии нет в списке окна (удалён): пункт подсвечен. Пока список не пришёл, судить рано.
  const providerMissing = useProviderMissing(session.provider);
  // Панель браузера сессии (страницы сервиса): пункт паузы есть, только когда в ней есть страницы.
  const browser = useServicePages((state) => state.panels[workKey]?.[ownerKey({ kind: 'session', sessionId: session.id })]);
  const status = liveStatus(session);
  const closed = session.lifecycle === 'closed';
  const guest = session.guest !== undefined || session.guestLaunch !== undefined;
  // Сессии движка autonomous заменять нельзя (спека 6.7); подсвечены те, кому нужен другой аккаунт.
  const canContinueElsewhere = canSwitch && !guest && !closed && (session.workspace ?? null) === null;
  const needsSwitch = session.stuck?.kind === 'limit' || session.stuck?.kind === 'sign-in' || providerMissing;
  const label = sessionRowLabel(session.id, session.label);
  const ref = { projectPath, workId, sessionId: session.id };
  const shareable = useShareable(ref);
  // Ошибки управления сессией — как у прежнего меню: в консоль, строка сама покажет исход.
  const call = (method: 'sessions.resume' | 'sessions.stop' | 'sessions.close' | 'sessions.delete'): void => {
    bridge.call(method, { ref }).catch((error: unknown) => {
      console.warn(`[parley] ${method}`, error);
      // Возобновление отказывает по бюджету или по роли после замены агента: человеку нужна причина и что делать,
      // строка её не покажет.
      const failure = decodeIpcError(error);
      const explained = failure.data?.['code'] === 'resource-budget' || failure.data?.['reason'] === HOST_ERROR_REASONS.roleChange;
      if (method === 'sessions.resume' && explained) toast(startErrorText(failure, S.errors.actions.resumeNamed(label)));
    });
  };

  const finishGuest = (): void => {
    bridge.guest.finish({ ref }).catch(() => toast(S.guestAccess.failed));
  };

  const openBeside = (): void => {
    const tab: TabSpec = { kind: 'terminal', id: tabId.terminal(session.id), sessionId: session.id };
    const store = useLayoutStore.getState();
    store.setActiveWork(workKey);
    // Отказ сообщается изнутри операции: у негидрированной работы она выполняется позже, в
    // `hydrate`, а тот ошибки очереди молча отбрасывает — ответ `apply` тогда всегда `null`
    // (раунд исправлений 1, находка 1). Одна пустая группа (работу ни разу не открывали) —
    // не отказ: `splitGroup` просто кладёт вкладку в неё, сплитить там нечего.
    store.apply(workKey, (layout) => {
      const result = splitGroup(layout, layout.activeGroupId, 'row', tab, measureGroupSizes());
      if (result.error === 'too-many-groups') toast(S.tabs.tooManyGroups);
      else if (result.error === 'too-small') toast(S.tabs.tooSmall);
      return result;
    });
  };

  // «Изменения» — у каждой сессии (решение сверки M2): вкладка правого сайдбара умеет и папку
  // проекта. Порядок важен: смена работы стирает выбор в шапке (bindReviewToLayout, 8.2a).
  const openChanges = (): void => {
    useLayoutStore.getState().setActiveWork(workKey);
    useReviewStore.getState().selectChangesSession(workKey, session.id);
    useUiStore.getState().setSidebar('right', { open: true, tab: 'changes' });
  };

  // «Delete» удаляет и worktree сессии (`sessions.delete` хоста): сначала её вкладки файлов
  // `file:w:<id>:*` — с вопросом о правках (кусок 7.3a); «Отмена» — `sessions.delete` нет. Без
  // таких вкладок — сразу, как раньше.
  const deleteSession = (): void => {
    const store = useLayoutStore.getState();
    const own = fileTabIds(store.layouts[workKey], (root) => root.kind === 'worktree' && root.sessionId === session.id);
    if (own.length === 0) {
      call('sessions.delete');
      return;
    }
    void store.requestCloseTabs(workKey, own).then((closed) => {
      if (closed) call('sessions.delete');
    });
  };

  // Ошибки — в консоль, как у `call`: пункта у закрытой сессии нет, отказ возможен лишь при гонке, а галочка стоит по карте.
  const setKeepAwake = (keepAwake: boolean): void => {
    bridge.call('sessions.setKeepAwake', { ref, keepAwake }).catch((error: unknown) => {
      console.warn('[parley] sessions.setKeepAwake', error);
    });
  };

  const makeLead = (roomId: string): void => {
    bridge.call('rooms.setLead', { projectPath, workId, roomId, sessionId: session.id }).catch((error: unknown) => {
      console.warn('[parley] rooms.setLead', error);
      toast(errorText(decodeIpcError(error).code, S.errors.actions.makeLead));
    });
  };

  const worktree = session.worktree;
  // Подтверждение открыто пунктом меню, которого уже нет: фокус — строке (раунд 2).
  const focusRow = (event: Event): void => focusSidebarItem(event, { workKey, sessionId: session.id });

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
          <SelectionMenu item={{ workKey, kind: 'session', id: session.id }}>
            {session.guest !== undefined || session.guestLaunch !== undefined ? <ContextMenuItem data-session-action="guest-access" onSelect={() => setGuestOpen(true)}>{S.guestAccess.manage}</ContextMenuItem> : null}
            {canRename ? (
              <ContextMenuItem
                data-session-action="rename"
                onSelect={() => {
                  renameChosen.current = true;
                  onRename();
                }}
              >
                {S.sidebar.sessionMenu.rename}
              </ContextMenuItem>
            ) : null}
            <ContextMenuItem onSelect={onOpen}>{S.sidebar.sessionMenu.open}</ContextMenuItem>
            <ContextMenuItem onSelect={openBeside}>{S.sidebar.sessionMenu.openBeside}</ContextMenuItem>
            {canLink && shareable ? <ContextMenuItem data-session-action="share" onSelect={() => openShare(ref)}>{S.share.menu}</ContextMenuItem> : null}
            {/* Resume — по `canResume`: у закрытой хост `sessions.resume` отвергает, пункт ей не показываем. */}
            {!closed && !guest && canResume(session) ? (
              <ContextMenuItem onSelect={() => call('sessions.resume')}>{S.sidebar.sessionMenu.resume}</ContextMenuItem>
            ) : null}
            {guest && !closed && session.guest?.state !== 'closed' ? <ContextMenuItem onSelect={finishGuest}>{S.guestAccess.finish}</ContextMenuItem> : null}
            {!guest && STOPPABLE.has(status) ? (
              <ContextMenuItem onSelect={() => setConfirm('stop')}>{S.sidebar.sessionMenu.stop}</ContextMenuItem>
            ) : null}
            {!closed && (!guest || session.guest?.state === 'closed') ? (
              <ContextMenuItem onSelect={() => setConfirm('close')}>{S.sidebar.sessionMenu.closeEllipsis}</ContextMenuItem>
            ) : null}
            {canKeepAwake && !closed ? (
              <ContextMenuCheckboxItem checked={session.keepAwake === true} onCheckedChange={setKeepAwake}>
                {S.sidebar.sessionMenu.keepAwake}
              </ContextMenuCheckboxItem>
            ) : null}
            {room !== undefined && !room.lead && !closed && canSetLead ? (
              <ContextMenuItem onSelect={() => makeLead(room.id)}>{S.sidebar.sessionMenu.makeLead}</ContextMenuItem>
            ) : null}
            {canContinueElsewhere ? (
              <ContextMenuItem
                data-session-action="continue-elsewhere"
                data-highlight={needsSwitch ? 'true' : undefined}
                className={cn(needsSwitch && 'font-medium text-ring')}
                onSelect={() => openSwitchAgent(ref)}
              >
                {S.sidebar.sessionMenu.continueElsewhere}
              </ContextMenuItem>
            ) : null}
            <ContextMenuItem onSelect={openChanges}>{S.sidebar.sessionMenu.changes}</ContextMenuItem>
            {worktree !== null ? (
              <ContextMenuItem
                onSelect={() => {
                  navigator.clipboard.writeText(worktree.path).catch((error: unknown) => console.warn('[parley] clipboard', error));
                }}
              >
                {S.sidebar.sessionMenu.copyWorktreePath}
              </ContextMenuItem>
            ) : null}
            {browser !== undefined && browser.pages > 0 ? (
              <ContextMenuItem
                data-session-action="pause-agents"
                onSelect={() => pausePanel(workKey, { kind: 'session', sessionId: session.id }, !browser.paused)}
              >
                {browser.paused ? S.browser.panel.resumeAgents : S.browser.panel.pauseAgents}
              </ContextMenuItem>
            ) : null}
            <ContextMenuSeparator />
            <ContextMenuItem className={DESTRUCTIVE_ITEM} onSelect={() => setConfirm('delete')}>
              {S.common.delete}
            </ContextMenuItem>
          </SelectionMenu>
        </ContextMenuContent>
      </ContextMenu>

      {guestOpen ? <GuestAccessDialog sessionRef={ref} onOpenChange={setGuestOpen} onCloseAutoFocus={focusRow} /> : null}

      <ConfirmDialog
        open={confirm === 'stop'}
        title={S.sidebar.sessionMenu.stopConfirmTitle(label)}
        confirmLabel={S.sidebar.sessionMenu.stop}
        onConfirm={() => call('sessions.stop')}
        onOpenChange={(next) => setConfirm(next ? 'stop' : null)}
        onCloseAutoFocus={focusRow}
      />
      <ConfirmDialog
        open={confirm === 'close'}
        title={S.sidebar.sessionMenu.closeConfirmTitle(label)}
        description={S.sidebar.sessionMenu.closeConfirmDescription}
        confirmLabel={S.common.close}
        onConfirm={() => call('sessions.close')}
        onOpenChange={(next) => setConfirm(next ? 'close' : null)}
        onCloseAutoFocus={focusRow}
      />
      <ConfirmDialog
        open={confirm === 'delete'}
        title={S.sidebar.sessionMenu.deleteConfirmTitle(label)}
        confirmLabel={S.common.delete}
        onConfirm={deleteSession}
        onOpenChange={(next) => setConfirm(next ? 'delete' : null)}
        onCloseAutoFocus={focusRow}
      />
    </>
  );
}
