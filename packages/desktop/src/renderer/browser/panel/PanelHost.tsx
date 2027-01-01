/**
 * Вид хозяина с местом под панель браузера (спека браузера 3.10, 4.11; этап B2, часть 1). Оборачивает вид сессии (Chat и
 * терминал) или комнаты: рядом с видом стоит «участок панели» — пустой блок с именем CSS-якоря, на который встаёт сама
 * панель из слоя поверхностей работы (`PanelSurface`): `<webview>` страниц не должен пересоздаваться, когда человек уходит
 * на другую вкладку группы и возвращается.
 * - Широкий вид: участок рядом с видом, шириной панели от 320 px до 70 % вида (виду остаётся не меньше 240 px); ширину тянет ручка между ними
 *   (`shell/Resizer.tsx`, в раскладку — на `pointerup`). Терминал сессии уступает ему место по якорю `reserve`.
 * - Вид уже 560 px (в том числе окно 800×500): участок поверх вида целиком, ручки нет; вид под ним недоступен (`inert`) —
 *   чат до нечитаемого не сжимается, вернуться к нему можно кнопкой «Back to chat» полоски панели.
 * Вид сообщает о себе стору окна (`runtime.ts`): панель видна, только пока вид хозяина на экране, а узкий он или нет —
 * нужно полоске панели.
 * На том же участке у сессии стоит панель плана (`plan/PlanPanel.tsx`) — вместо браузера, по тем же правилам ширины. Она
 * рисуется прямо в участке, поэтому якоря `area` у него тогда нет.
 */

import { useCallback, useLayoutEffect, useRef, useState, type ReactNode } from 'react';
import type { BrowserOwner } from '../../../shared/layout-types.js';
import { ownerKey } from '../../layout/ids.js';
import { useLayoutStore } from '../../layout/store.js';
import { PANEL_LIMITS } from '../../layout/tree.js';
import { setPlanOpen, setPlanWidth } from '../../layout/panels.js';
import { PlanPanel } from '../../plan/PlanPanel.js';
import { Resizer } from '../../shell/Resizer.js';
import { openLinkInPanel, resizePanel } from './actions.js';
import { panelAnchor } from './anchor.js';
import { PanelLinkContext } from './link-context.js';
import { panelRuntimeKey, usePanelRuntime } from './runtime.js';

export interface PanelHostProps {
  workKey: string;
  owner: BrowserOwner;
  children: ReactNode;
}

export function PanelHost({ workKey, owner, children }: PanelHostProps): JSX.Element {
  const key = ownerKey(owner);
  const panel = useLayoutStore((state) => state.layouts[workKey]?.panels?.[key]);
  const sessionId = owner.kind === 'session' ? owner.sessionId : null;
  const planPanel = useLayoutStore((state) => (sessionId === null ? undefined : state.layouts[workKey]?.planPanels?.[sessionId]));
  const planOpen = planPanel?.open === true && panel?.open !== true;
  const open = panel?.open === true || planOpen;
  // Выезжает только план, открытый при человеке: возврат на вкладку с открытым планом его не повторяет.
  const slideRef = useRef(false);
  if (!planOpen) slideRef.current = true;
  const hostRef = useRef<HTMLDivElement>(null);
  const viewRef = useRef<HTMLDivElement>(null);
  const areaRef = useRef<HTMLDivElement>(null);
  // Ширина вида вместе с панелью, CSS-пиксели; 0 — ещё не мерили (и jsdom): вид считается широким.
  const [width, setWidth] = useState(0);

  useLayoutEffect(() => {
    const host = hostRef.current;
    if (host === null) return undefined;
    setWidth(host.getBoundingClientRect().width);
    if (typeof ResizeObserver === 'undefined') return undefined;
    const observer = new ResizeObserver((entries) => {
      const next = entries[entries.length - 1]?.contentRect.width;
      if (next !== undefined) setWidth(next);
    });
    observer.observe(host);
    return () => observer.disconnect();
  }, []);

  // Ссылки ленты хозяина открываются в его панели (`link-context.ts`).
  const openLink = useCallback((url: string) => openLinkInPanel(workKey, owner, url), [workKey, key]);

  const narrow = width > 0 && width < PANEL_LIMITS.narrowBelow;
  const measured = width > 0;
  const maxWidth = Math.max(PANEL_LIMITS.minWidth, Math.min(Math.floor(width * PANEL_LIMITS.maxShare), width - PANEL_LIMITS.minView));
  const wanted = Math.max((planOpen ? planPanel?.width : panel?.width) ?? PANEL_LIMITS.defaultWidth, PANEL_LIMITS.minWidth);
  const areaWidth = width > 0 ? Math.min(wanted, maxWidth) : wanted;

  // Стору окна: этот вид хозяина на экране (пока смонтирован) и узок ли он.
  const runtimeKey = panelRuntimeKey(workKey, owner);
  useLayoutEffect(() => () => usePanelRuntime.getState().unmountHost(runtimeKey), [runtimeKey]);
  useLayoutEffect(() => {
    usePanelRuntime.getState().mountHost(runtimeKey, narrow, measured);
  }, [runtimeKey, narrow, measured]);

  // Якоря — через `setProperty`: в `CSSProperties` @types/react 18 их нет (как у `GroupView`). `reserve` — только у участка
  // рядом с видом: терминал отнимает у себя ровно его ширину, а под участком поверх вида остаётся прежним.
  useLayoutEffect(() => {
    const area = areaRef.current;
    if (area === null) return;
    const names = [...(planOpen ? [] : [panelAnchor(workKey, owner, 'area')]), ...(narrow ? [] : [panelAnchor(workKey, owner, 'reserve')])];
    area.style.setProperty('anchor-name', names.join(', '));
  }, [open, planOpen, narrow, workKey, key]);

  // Вид под панелью поверх него ни фокуса, ни кликов не получает.
  useLayoutEffect(() => {
    viewRef.current?.toggleAttribute('inert', open && narrow);
  }, [open, narrow]);

  // Кнопка и поле ввода — внутри вида: фокус им отдаётся кадром позже, когда вид уже не `inert` и перерисован.
  const focusInView = (selector: string): void => {
    requestAnimationFrame(() => viewRef.current?.querySelector<HTMLElement>(selector)?.focus());
  };
  const plan =
    !planOpen || sessionId === null ? null : (
      <div className={`h-full w-full${slideRef.current ? ' animate-in slide-in-from-right duration-200 motion-reduce:animate-none' : ''}`}>
        <PlanPanel
          workKey={workKey}
          sessionId={sessionId}
          narrow={narrow}
          onClose={() => {
            useLayoutStore.getState().apply(workKey, (layout) => setPlanOpen(layout, sessionId, false));
            focusInView('[data-testid="plan-panel-toggle"]');
          }}
          onAsked={() => {
            // В узком виде поле ввода под панелью: она уступает ему место.
            if (narrow) useLayoutStore.getState().apply(workKey, (layout) => setPlanOpen(layout, sessionId, false));
            focusInView('[data-testid="chat-composer"] textarea');
          }}
        />
      </div>
    );

  return (
    <div ref={hostRef} data-testid="panel-host" className="relative flex h-full min-h-0 w-full min-w-0">
      <div ref={viewRef} className="h-full min-h-0 min-w-0 flex-1">
        <PanelLinkContext.Provider value={openLink}>{children}</PanelLinkContext.Provider>
      </div>
      {/* Участок — один элемент в обоих режимах: при смене ширины панель не пересоздаётся (раскрытые шаги, прокрутка). */}
      {!open ? null : (
        <>
          {narrow ? null : (
            <Resizer
              side="right"
              width={areaWidth}
              min={PANEL_LIMITS.minWidth}
              max={maxWidth}
              target={areaRef}
              onCommit={(next) => {
                if (planOpen && sessionId !== null) useLayoutStore.getState().apply(workKey, (layout) => setPlanWidth(layout, sessionId, next));
                else resizePanel(workKey, owner, next);
              }}
            />
          )}
          <div
            ref={areaRef}
            data-panel-area={key}
            data-panel-mode={narrow ? 'covering' : 'beside'}
            className={narrow ? (planOpen ? 'absolute inset-0 z-10 overflow-hidden' : 'absolute inset-0') : planOpen ? 'h-full shrink-0 overflow-hidden border-l border-border' : 'h-full shrink-0'}
            style={narrow ? undefined : { width: areaWidth }}
          >
            {plan}
          </div>
        </>
      )}
    </div>
  );
}
