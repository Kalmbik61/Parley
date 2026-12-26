/**
 * Массовые Sleep/Close сессий и Archive комнат из меню выделения (план 2026-11-30, §2.2–2.3, T8–T9).
 * Правая кнопка (или Shift+F10) на одной из нескольких выбранных строк открывает вместо одиночного
 * меню меню выделения (`SelectionMenu`); `BatchActions` — один на сайдбар, держит подтверждение и
 * серию, поэтому они переживают закрытие меню. Пункты показывают фактическое число целей (eligible по lifecycle и архивности,
 * см. `batch-actions.ts`) и прячутся, когда целей нет или хост не знает метода (`sessions.stop`/
 * `sessions.close`/`rooms.archive`). Каждое действие — одно подтверждение со списком целей (длинный
 * список прокручивается), Cancel не производит ни одного вызова. Подтверждение Archive обобщает
 * одиночный диалог комнаты: перечисляет комнаты, суммирует ждущие решения и живые планы и несёт
 * единственный флажок «Also stop N agents…», включённый по умолчанию и скрытый при N = 0; его
 * значение уходит каждому вызову неизменным. Подтверждение замораживает упорядоченный список refs:
 * строки, появившиеся позже, в серию не попадают. Серия идёт последовательно (`runBatch`) — для
 * Archive это обязательно: следующий вызов видит карту с уже архивированной комнатой; пункты меню и
 * повторный confirm на это время блокируются; в конце — один итог-тост, набор очищается,
 * автоматического retry нет.
 */

import { openRetiredPlan } from '../lib/retired-mode.js';
import { createContext, useContext, useMemo, useRef, useState, type ReactNode } from 'react';
import { toast } from 'sonner';
import type { ParleyBridge } from '../../shared/bridge.js';
import { S } from '../../shared/strings.js';
import { Button } from '../ui/button.js';
import { Checkbox } from '../ui/checkbox.js';
import { ContextMenuItem, ContextMenuLabel, ContextMenuSeparator } from '../ui/context-menu.js';
import { Dialog, DialogClose, DialogContent, DialogDescription, DialogFooter, DialogTitle } from '../ui/dialog.js';
import { useHostSupports } from '../lib/capabilities.js';
import { useWorksStore, listedWorks } from '../store/works.js';
import {
  archivePreview,
  batchRoomTargets,
  batchTargets,
  eligibleTargets,
  runBatch,
  type BatchArchivePreview,
  type BatchRoomTarget,
  type BatchSessionAction,
  type BatchTarget,
} from './batch-actions.js';
import { selectionClear, selectionCounts, selectionId, useMultiSelectionStore, type SelectionItem } from './selection.js';
import { useSidebarHold } from './use-sidebar-hold.js';
import { focusSidebarItem, type SidebarCursor } from './use-sidebar-keys.js';

export interface BatchActionsProps {
  bridge: ParleyBridge;
  /** Список сайдбара: меню его строк берут действия выделения отсюда. */
  children: ReactNode;
}

/** Что меню строки может попросить у обработчика сайдбара. */
interface BatchMenuApi {
  running: boolean;
  /** Открыть подтверждение по текущему набору; `origin` — строка меню, ей вернётся фокус. */
  open(action: BatchSessionAction | 'archive', origin: SidebarCursor): void;
}

const BatchContext = createContext<BatchMenuApi | null>(null);

/** Открытое подтверждение: действие и список целей, замороженный в момент нажатия кнопки. */
interface PendingBatch {
  action: BatchSessionAction;
  targets: BatchTarget[];
}

/** Открытое подтверждение Archive: замороженные комнаты и сводка, посчитанная по ним же. */
interface PendingArchive {
  targets: BatchRoomTarget[];
  preview: BatchArchivePreview;
}

export function BatchActions({ bridge, children }: BatchActionsProps): JSX.Element {
  const [pending, setPending] = useState<PendingBatch | null>(null);
  const [pendingArchive, setPendingArchive] = useState<PendingArchive | null>(null);
  // Флажок «Also stop N agents…»: включён при каждом открытии подтверждения, как в одиночном меню.
  const [stopAgents, setStopAgents] = useState(true);
  const [running, setRunning] = useState(false);
  // Повторный confirm и вторая серия во время выполнения не создают вызовов (§2.3): ref —
  // синхронный барьер до перерисовки, `running` — отметка для пунктов меню.
  const runningRef = useRef(false);
  // Строка, чьё меню открыло подтверждение: пункта уже нет, фокус после диалога — ей.
  const originRef = useRef<SidebarCursor | null>(null);
  // Открытое подтверждение и идущая серия держат порядок сайдбара, как одиночное меню строки.
  useSidebarHold('batch-actions', pending !== null || pendingArchive !== null || running);

  // Заморозка при выборе пункта: подтверждение показывает и исполняет именно этот список.
  // Сторы читаются разом по требованию — сам обработчик на них не подписан.
  const api = useMemo<BatchMenuApi>(
    () => ({
      running,
      open: (action, origin) => {
        if (runningRef.current) return;
        originRef.current = origin;
        const { ids, order } = useMultiSelectionStore.getState();
        const { entries } = useWorksStore.getState();
        if (action === 'archive') {
          const targets = batchRoomTargets(ids, order, entries);
          // Сводка (решения, планы, останавливаемые) замораживается вместе со списком комнат.
          setStopAgents(true);
          setPendingArchive({ targets, preview: archivePreview(entries, targets) });
          return;
        }
        setPending({ action, targets: eligibleTargets(action, batchTargets(ids, order, entries)) });
      },
    }),
    [running],
  );

  const focusOrigin = (event: Event): void => {
    if (originRef.current !== null) focusSidebarItem(event, originRef.current);
  };

  const finish = (action: string, failedHint: string, outcome: { succeeded: unknown[]; failed: unknown[] }): void => {
    runningRef.current = false;
    setRunning(false);
    // Набор очищается после завершения: повторный клик не исполнит операцию случайно (§2.3).
    selectionClear();
    const summary = S.sidebar.batch.summary(action, outcome.succeeded.length, outcome.failed.length);
    if (outcome.failed.length === 0) toast(summary);
    else toast.error(summary, { description: failedHint });
  };

  const confirm = (): void => {
    const current = pending;
    if (current === null || runningRef.current) return;
    runningRef.current = true;
    setRunning(true);
    setPending(null);
    const call =
      current.action === 'sleep'
        ? (target: BatchTarget) => bridge.call('sessions.stop', { ref: target.ref })
        : (target: BatchTarget) => bridge.call('sessions.close', { ref: target.ref });
    void runBatch(current.targets, call).then((outcome) => {
      for (const failure of outcome.failed) console.warn('[parley] batch', failure.target.ref.sessionId, failure.error);
      finish(current.action === 'sleep' ? S.sidebar.batch.sleepConfirm : S.common.close, S.sidebar.batch.summaryFailedHint, outcome);
    });
  };

  const confirmArchive = (): void => {
    const current = pendingArchive;
    if (current === null || runningRef.current) return;
    runningRef.current = true;
    setRunning(true);
    setPendingArchive(null);
    // Значение единственного флажка уходит каждому вызову неизменным; без целей остановки
    // флажка нет, и каждый вызов получает false — как одиночная архивация без archiveStops.
    const stopSessions = current.preview.stops.length > 0 && stopAgents;
    void runBatch(current.targets, (target) => bridge.call('rooms.archive', { ...target.ref, stopSessions })).then((outcome) => {
      for (const failure of outcome.failed) console.warn('[parley] batch', failure.target.ref.roomId, failure.error);
      finish(S.sidebar.roomMenu.archive, S.sidebar.batch.archiveSummaryFailedHint, outcome);
    });
  };

  return (
    <BatchContext.Provider value={api}>
      {children}

      <Dialog open={pending !== null} onOpenChange={(open) => { if (!open) setPending(null); }}>
        <DialogContent className="w-96 max-w-[calc(100vw-2rem)]" onCloseAutoFocus={focusOrigin}>
          <DialogTitle>
            {pending === null
              ? null
              : pending.action === 'sleep'
                ? S.sidebar.batch.sleepConfirmTitle(pending.targets.length)
                : S.sidebar.batch.closeConfirmTitle(pending.targets.length)}
          </DialogTitle>
          <DialogDescription>
            {pending?.action === 'close' ? S.sidebar.batch.closeConfirmDescription : S.sidebar.batch.sleepConfirmDescription}
          </DialogDescription>
          {/* Доступный список целей: длинный прокручивается телом диалога (`DialogContent`). */}
          <ul aria-label={S.sidebar.batch.targetsList} className="flex max-h-60 flex-col gap-0.5 text-sm">
            {(pending?.targets ?? []).map((target) => (
              <li key={target.ref.sessionId} className="truncate">
                {target.label}
              </li>
            ))}
          </ul>
          <DialogFooter>
            <DialogClose asChild>
              <Button type="button" variant="ghost">
                {S.common.cancel}
              </Button>
            </DialogClose>
            <Button type="button" variant="destructive" data-batch-confirm disabled={running} onClick={confirm}>
              {pending?.action === 'close' ? S.common.close : S.sidebar.batch.sleepConfirm}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      <Dialog open={pendingArchive !== null} onOpenChange={(open) => { if (!open) setPendingArchive(null); }}>
        <DialogContent className="w-96 max-w-[calc(100vw-2rem)]" onCloseAutoFocus={focusOrigin}>
          <DialogTitle>{pendingArchive === null ? null : S.sidebar.batch.archiveConfirmTitle(pendingArchive.targets.length)}</DialogTitle>
          <DialogDescription>
            {S.sidebar.batch.archiveConfirmDescription}
            {pendingArchive === null
              ? null
              : S.sidebar.batch.archiveConfirmOpenWork(pendingArchive.preview.decisions, pendingArchive.preview.plans)}
          </DialogDescription>
          <ul aria-label={S.sidebar.batch.roomsList} className="flex max-h-60 flex-col gap-0.5 text-sm">
            {(pendingArchive?.targets ?? []).map((target) => (
              <li key={target.ref.roomId} className="truncate">
                {target.label}
              </li>
            ))}
          </ul>
          {/* Флажка нет, когда останавливать некого: «Also stop 0 agents» ничего бы не значил. Включён по умолчанию. */}
          {pendingArchive !== null && pendingArchive.preview.stops.length > 0 ? (
            <label className="flex items-center gap-2 text-sm">
              <Checkbox checked={stopAgents} onCheckedChange={(value) => setStopAgents(value === true)} />
              {S.sidebar.batch.archiveStopAgents(pendingArchive.preview.stops.length)}
            </label>
          ) : null}
          <DialogFooter>
            <DialogClose asChild>
              <Button type="button" variant="ghost">
                {S.common.cancel}
              </Button>
            </DialogClose>
            {/* Архив обратим (Reopen), поэтому кнопка обычная, а не красная, как у Close. */}
            <Button type="button" variant="default" data-batch-confirm disabled={running} onClick={confirmArchive}>
              {S.sidebar.roomMenu.archive}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </BatchContext.Provider>
  );
}

/**
 * Содержимое меню строки: у одной из нескольких выбранных строк — действия выделения, у остальных —
 * её обычные пункты (`children`), так что массовое действие не заденет невыбранную строку. Живёт
 * внутри `ContextMenuContent`, поэтому на сторы подписано только открытое меню.
 */
export function SelectionMenu({ item, children }: { item: SelectionItem; children: ReactNode }): JSX.Element {
  const api = useContext(BatchContext);
  const selected = useMultiSelectionStore((state) => state.ids.length > 1 && state.ids.includes(selectionId(item)));
  return api !== null && selected ? <SelectionItems item={item} api={api} /> : <>{children}</>;
}

function SelectionItems({ item, api }: { item: SelectionItem; api: BatchMenuApi }): JSX.Element {
  const ids = useMultiSelectionStore((state) => state.ids);
  const order = useMultiSelectionStore((state) => state.order);
  const entries = useWorksStore((state) => listedWorks(state.entries));
  const canSleep = useHostSupports('sessions.stop');
  const canClose = useHostSupports('sessions.close');
  const canArchive = useHostSupports('rooms.archive');
  const targets = batchTargets(ids, order, entries);
  const sleep = canSleep ? eligibleTargets('sleep', targets).length : 0;
  const close = canClose ? eligibleTargets('close', targets).length : 0;
  const rooms = canArchive ? batchRoomTargets(ids, order, entries) : [];
  const archive = rooms.length;
  // Комната с незакрытым планом снятого режима не архивируется.
  const planToClose = rooms.some(({ ref }) => {
    const map = entries.find((entry) => entry.projectPath === ref.projectPath && entry.map.work.id === ref.workId)?.map;
    return map !== undefined && openRetiredPlan(map, ref.roomId) !== null;
  });
  const counts = selectionCounts(ids);
  const origin: SidebarCursor =
    item.kind === 'room' ? { workKey: item.workKey, sessionId: null, roomId: item.id } : { workKey: item.workKey, sessionId: item.id };
  const action = (name: BatchSessionAction | 'archive', label: string, blocked = false): JSX.Element => (
    <ContextMenuItem data-batch-action={name} disabled={api.running || blocked} onSelect={() => api.open(name, origin)}>
      {label}
    </ContextMenuItem>
  );

  return (
    <>
      <ContextMenuLabel>{S.sidebar.selectionSummary(counts.sessions, counts.rooms)}</ContextMenuLabel>
      {sleep > 0 ? action('sleep', S.sidebar.batch.sleep(sleep)) : null}
      {close > 0 ? action('close', S.sidebar.batch.close(close)) : null}
      {archive > 0 ? action('archive', S.sidebar.batch.archive(archive), planToClose) : null}
      {planToClose ? <p className="m-0 px-2 py-1 text-xs text-muted-foreground">{S.plans.closeFirst}</p> : null}
      <ContextMenuSeparator />
      <ContextMenuItem data-batch-action="clear" onSelect={() => selectionClear()}>
        {S.sidebar.clearSelection}
      </ContextMenuItem>
    </>
  );
}
