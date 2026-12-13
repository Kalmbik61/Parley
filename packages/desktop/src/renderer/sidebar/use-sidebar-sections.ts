/**
 * Общий источник секций и внимания сайдбара (кусок 3.3). Порядок работ нужен не только
 * самому списку: ⌘1–9 и ⌘⇧↑↓ (3.4), строка статуса и «следующая, где нужен ты» (4.2)
 * должны видеть ровно то, что на экране, — в том числе отложенный под указателем порядок.
 * Поэтому считает один писатель, а остальные читают готовое из стора.
 *
 * Писатель живёт в `AppShell`, а не в `WorkSidebar`: сайдбар прячется по ⌘B, а порядок
 * для клавиш и статуса должен обновляться и тогда. Но не в теле `AppShell`, а в маленьком
 * дочернем `SidebarSectionsWriter`: писатель подписан на активность, а хост шлёт
 * `activity.changed` на каждое изменение метрик — иначе на каждое событие перерисовывалась
 * бы вся оболочка (раунд исправлений 1 куска 3.3, ревью A).
 */

import { useEffect, useLayoutEffect, useMemo, useRef } from 'react';
import { create } from 'zustand';
import type { WindowWorkEntry } from '@parley/core';
import { refKey } from '@parley/protocol';
import { sameWorkAttention, workAttention, type WorkAttention } from '../attention/derive.js';
import { workKey } from '../lib/tree-order.js';
import { builderHiddenKey, useParleyAgentsStore } from '../parley-agents/agents-store.js';
import { useActivityStore } from '../store/activity.js';
import { useUiStore } from '../store/ui.js';
import { useWorksStore } from '../store/works.js';
import { buildSections, type SidebarSection } from './sort.js';
import { useDeferredOrder } from './use-deferred-order.js';

/** Сколько пересортировка ждёт под указателем (спека 6.2). */
const MAX_DEFER_MS = 3000;

interface SidebarSectionsState {
  sections: SidebarSection[];
  attention: Record<string, WorkAttention>;
  /**
   * Снимок работ (ссылка `useWorksStore.entries`), по которому посчитаны `sections` и
   * `attention`; `null` — ещё не считали. Обработчики клавиш (3.4) берут порядок через
   * `getState()`: соседа и работу на старте выбирают, только когда здесь текущий снимок.
   */
  entries: WindowWorkEntry[] | null;
}

/** Пишет только `useSidebarSectionsSync`; экспорт — для тестов. */
export const useSidebarSectionsStore = create<SidebarSectionsState>(() => ({ sections: [], attention: {}, entries: null }));

/** Секции в порядке на экране — общий источник WorkSidebar, ⌘1–9 и ⌘⇧↑↓ (3.4), nextAttentionTarget (4.2). */
export function useSidebarSections(): SidebarSection[] {
  return useSidebarSectionsStore((state) => state.sections);
}

/** Внимание работ того же расчёта (ключ — workKey): WorkSidebar и карточки его не пересчитывают. */
export function useSidebarAttention(): Record<string, WorkAttention> {
  return useSidebarSectionsStore((state) => state.attention);
}

/** Работы без сессии `key`; у остальных работ объекты прежние — их карточки не перерисовываются. */
function withoutSession(entries: WindowWorkEntry[], key: string | null): WindowWorkEntry[] {
  if (key === null) return entries;
  return entries.map((entry) => {
    const sessions = entry.map.sessions.filter(
      (session) => refKey({ projectPath: entry.projectPath, workId: entry.map.work.id, sessionId: session.id }) !== key,
    );
    return sessions.length === entry.map.sessions.length ? entry : { ...entry, map: { ...entry.map, sessions } };
  });
}

/**
 * Единственный писатель: buildSections из сторов работ, активности и зеркала ui.json,
 * затем useDeferredOrder по sidebarHovering. Зовётся один раз — в `SidebarSectionsWriter`
 * под AppShell — и живёт при свёрнутом сайдбаре. Возвращает секции своего рендера: стор
 * пишет эффект, поэтому useSidebarSections() отстаёт на рендер; обработчикам клавиш (3.4)
 * хватает `getState()`.
 */
export function useSidebarSectionsSync(): SidebarSection[] {
  const entries = useWorksStore((state) => state.entries);
  const byRef = useActivityStore((state) => state.byRef);
  // Сессия, что пишет агента из «Describe it», своей строкой не показывается и в счётчики не входит.
  const hiddenSession = useParleyAgentsStore(builderHiddenKey);
  const listed = useMemo(() => withoutSession(entries, hiddenSession), [entries, hiddenSession]);
  const pinned = useUiStore((state) => state.ui.pinnedWorks);
  const collapsed = useUiStore((state) => state.ui.collapsedProjects);
  const showDone = useUiStore((state) => state.ui.showDoneWorks);
  const showArchived = useUiStore((state) => state.showArchived);
  const hidden = useUiStore((state) => state.ui.hiddenProjects);
  const archivedShown = useUiStore((state) => state.archivedShownProjects);
  const hovering = useUiStore((state) => state.sidebarHovering);

  // Структурное разделение: работа, чьё внимание не изменилось, сохраняет прежний объект, а
  // если не изменилось ни у одной — прежней остаётся и вся карта. Тогда `memo`-карточка
  // чужой работы не перерисовывается, а порядок не пересчитывается на метрики.
  const previous = useRef<Record<string, WorkAttention>>({});
  const attention = useMemo(() => {
    const prev = previous.current;
    let reused = 0;
    const next: Record<string, WorkAttention> = {};
    for (const entry of listed) {
      const key = workKey(entry.projectPath, entry.map.work.id);
      const fresh = workAttention(entry, byRef);
      const old = prev[key];
      if (old !== undefined && sameWorkAttention(old, fresh)) {
        next[key] = old;
        reused += 1;
      } else {
        next[key] = fresh;
      }
    }
    return reused === listed.length && reused === Object.keys(prev).length ? prev : next;
  }, [listed, byRef]);
  previous.current = attention;
  const fresh = useMemo(
    () => buildSections({ entries: listed, attention, pinned, collapsed, showDone, showArchived, hidden, archivedShown }),
    [listed, attention, pinned, collapsed, showDone, showArchived, hidden, archivedShown],
  );

  // Убранный из списка проект возвращается, как только в нём появляется неархивная работа (спека архива, 6.3): новая из
  // диалога, от агента или CLI, Reopen в режиме «показать всё». Писатель один и живёт при свёрнутом сайдбаре, поэтому
  // правило здесь, а не в диалоге создания: работу в скрытом проекте создаёт не только он.
  useEffect(() => {
    if (hidden.length === 0) return;
    const live = new Set(entries.filter((entry) => entry.map.work.status !== 'archived').map((entry) => entry.projectPath));
    const rest = hidden.filter((path) => !live.has(path));
    if (rest.length !== hidden.length) useUiStore.getState().patchUi({ hiddenProjects: rest });
  }, [entries, hidden]);
  const sections = useDeferredOrder(fresh, hovering, MAX_DEFER_MS);

  // Layout-эффект, а не обычный: читатели получают новый порядок до отрисовки кадра,
  // и сайдбар не мигает прежним порядком после смены данных.
  useLayoutEffect(() => {
    useSidebarSectionsStore.setState({ sections, attention, entries });
  }, [sections, attention, entries]);

  return sections;
}

/**
 * Писатель как компонент: `AppShell` монтирует его и сам на активность не подписан. Ничего
 * не рисует.
 */
export function SidebarSectionsWriter(): null {
  useSidebarSectionsSync();
  return null;
}
