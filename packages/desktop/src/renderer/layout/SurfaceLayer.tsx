/**
 * Слой поверхностей одной работы (кусок 2.5, спека 5.5): `TerminalSurface` на
 * каждую вкладку `terminal` раскладки, чья сессия есть в карте работы, и
 * `BrowserSurface` на каждую вкладку `browser` (кусок 9.2a, спека 12.2). Слой
 * стоит в контейнере работы следом за `LayoutView` (`AppShell.tsx`) и своего
 * containing block не создаёт — ни `position`, ни `transform`, ни `contain`,
 * ни `filter`: containing block поверхностей — контейнер работы, а тела групп
 * — его потомки, иначе `anchor()` недействительны.
 *
 * Ключ React — id вкладки, поэтому перенос вкладки между группами ключ не
 * меняет. Порядок — по id вкладки, а не по дереву групп: иначе перенос
 * переставлял бы узлы DOM, а перенесённый узел xterm теряет прокрутку, узел
 * `<webview>` — страницу (гость перезагружается).
 *
 * У вкладки удалённой сессии поверхности нет: её `pty.attach` падает, и
 * пустой xterm закрыл бы `MissingBody` с «Закрыть» (спека 5.10).
 *
 * Вид «Chat» (план 2026-10-01, решение 6, решение контролёра Ж): у вкладки в эффективном виде `chat`
 * поверхности терминала нет — размонтирование и есть `pty.detach`, переход в терминал монтирует её
 * заново обычным `pty.attach` со снимком экрана. Вместо неё слой держит подписку на ленту сессии
 * (`FeedSubscription`) — на каждую открытую вкладку, а не только активную в группе. У Grok на старом хосте
 * (ACP, без `grok-shared-terminal`) подписка остаётся и в виде Terminal.
 * Когда хост знает
 * ленту, поверхность опускается под тулбар вкладки с сегментом (`TAB_TOOLBAR_PX`). Пока доступность
 * вида неизвестна (`effectiveView` — `null`: первый ответ `providers.list` не пришёл), у вкладки нет ни
 * поверхности, ни подписки: иначе она мигнула бы одним видом и перескочила в другой. Без явного выбора
 * вкладка сессии, что ещё не стартовала (нет `lastEventAt` активности), — терминал (решение М куска 4a); пока снимок
 * активности не пришёл (`loaded` ложно), вид тоже не выбран.
 */

import { useLayoutEffect, useMemo } from 'react';
import { GROK_SHARED_TERMINAL_FEATURE, refKey, type SessionRef } from '@parley/protocol';
import type { ParleyBridge } from '../../shared/bridge.js';
import type { ViewportSpec } from '../../shared/browser-devtools.js';
import type { BrowserOwner, BrowserPanelSpec, BrowserTarget } from '../../shared/layout-types.js';
import { BrowserSurface } from '../browser/BrowserSurface.js';
import { panelAnchor } from '../browser/panel/anchor.js';
import { PanelSurface } from '../browser/panel/PanelSurface.js';
import { panelRuntimeKey, usePanelRuntime } from '../browser/panel/runtime.js';
import { TAB_TOOLBAR_PX } from '../chat/ChatToolbar.js';
import { FeedSubscription } from '../chat/use-feed.js';
import { useHostFeature } from '../lib/capabilities.js';
import { effectiveView, guestOwnerView, guestProviderWithoutPty, useFeedAvailability, useHostHasFeed, useStartedKeys } from '../lib/feed-view.js';
import { workKey as workKeyOf } from '../lib/tree-order.js';
import { useProvidersStore } from '../store/providers.js';
import { useWorksStore } from '../store/works.js';
import type { SendWithToastDeps } from '../terminal/send.js';
import { TerminalSurface } from '../terminal/TerminalSurface.js';
import { ownerKey, ownerOfKey } from './ids.js';
import { useLayoutStore } from './store.js';
import { groups } from './tree.js';

export interface SurfaceLayerProps {
  workKey: string;
  active: boolean;
  bridge: ParleyBridge;
  fontFamily: string;
  fontSize: number;
  /**
   * Отправка агенту окна (7.2) — строке «To» вкладки браузера (этап B). Слой — сосед `LayoutView`, контекст тел
   * групп до него не доходит, поэтому пропом.
   */
  sendDeps: SendWithToastDeps;
}

type SurfaceSpec =
  | { kind: 'terminal'; tabId: string; sessionId: string; groupId: string; visible: boolean; reserveAnchor: string | undefined }
  | { kind: 'feed'; tabId: string; sessionId: string }
  | { kind: 'browser'; tabId: string; url: string; viewport: ViewportSpec | null; target: BrowserTarget | undefined; groupId: string; visible: boolean };

export function SurfaceLayer({ workKey, active, bridge, fontFamily, fontSize, sendDeps }: SurfaceLayerProps): JSX.Element {
  const layout = useLayoutStore((state) => state.layouts[workKey]);
  const entry = useWorksStore((state) =>
    state.entries.find((item) => workKeyOf(item.projectPath, item.map.work.id) === workKey),
  );
  const feedAvailable = useFeedAvailability();
  const providerRecords = useProvidersStore((state) => state.providers);
  const grokShared = useHostFeature(GROK_SHARED_TERMINAL_FEATURE);
  const started = useStartedKeys();
  const topInset = useHostHasFeed() ? TAB_TOOLBAR_PX : 0;

  // Один объект sessionRef на сессию, пока не сменились проект и работа: новый литерал на каждый
  // рендер слоя заставлял бы поверхность снимать и заново вешать слушатель paste (он зависит от ref).
  const projectPath = entry?.projectPath;
  const workId = entry?.map.work.id;
  const sessionRefs = useMemo(() => new Map<string, SessionRef>(), [projectPath, workId]);
  const sessionRefOf = (sessionId: string): SessionRef => {
    let ref = sessionRefs.get(sessionId);
    if (ref === undefined) {
      ref = { projectPath: projectPath ?? '', workId: workId ?? '', sessionId };
      sessionRefs.set(sessionId, ref);
    }
    return ref;
  };

  // Панели браузера хозяев (спека браузера 3.10): страницы живут здесь, а не в виде хозяина, и переживают уход вкладки хозяина
  // из группы. Видна панель, пока работа активна, панель открыта и вид хозяина на экране (`PanelHost`). Живых панелей в окне
  // не больше шести (`browser/panel/runtime.ts`): слои работ публикуют свои панели в общий стор, остальные страницы помнят
  // адреса в раскладке и грузятся, когда панель показывают.
  const hosts = usePanelRuntime((state) => state.hosts);
  const live = usePanelRuntime((state) => state.live);
  const panels: Array<{ owner: BrowserOwner; panel: BrowserPanelSpec; runtimeKey: string; visible: boolean }> = [];
  for (const [key, panel] of Object.entries(layout?.panels ?? {})) {
    const owner = ownerOfKey(key);
    if (owner === null) continue;
    const runtimeKey = panelRuntimeKey(workKey, owner);
    panels.push({ owner, panel, runtimeKey, visible: active && panel.open && hosts[runtimeKey] !== undefined });
  }
  const panelsSig = JSON.stringify(panels.map((item) => [item.runtimeKey, item.visible]));
  // `useLayoutEffect`: панель, которую только что открыли, становится живой до отрисовки кадра, а не кадром позже.
  useLayoutEffect(() => {
    usePanelRuntime.getState().publish(
      workKey,
      panels.map((item) => ({ key: item.runtimeKey, visible: item.visible })),
    );
    // Состав и видимость — в подписи; сами панели в эффекте только читаются.
  }, [workKey, panelsSig]);
  useLayoutEffect(() => () => usePanelRuntime.getState().retract(workKey), [workKey]);

  const surfaces: SurfaceSpec[] = [];
  if (layout !== undefined && entry !== undefined) {
    const providers = new Map(entry.map.sessions.map((session) => [session.id, session.provider]));
    const sessions = new Map(entry.map.sessions.map((session) => [session.id, session]));
    for (const group of groups(layout)) {
      for (const tab of group.tabs) {
        const visible = active && group.activeTabId === tab.id;
        if (tab.kind === 'browser') {
          surfaces.push({ kind: 'browser', tabId: tab.id, url: tab.url, viewport: tab.viewport ?? null, target: tab.target, groupId: group.id, visible });
          continue;
        }
        if (tab.kind !== 'terminal') continue;
        const provider = providers.get(tab.sessionId);
        const session = sessions.get(tab.sessionId);
        if (provider === undefined || session === undefined) continue;
        // Гостевая сессия без PTY (G32): вместо поверхности xterm — журнал владельца в теле вкладки;
        // подписка на ленту нужна в обеих позициях (чат и журнал читают локальную ленту). Гостевой
        // Codex с G34 — с настоящим PTY, как Claude: штатный путь `effectiveView` и TerminalSurface.
        const guestNoPty = session.guest !== undefined && guestProviderWithoutPty(provider, providerRecords.find((record) => record.id === provider)?.family ?? null, session.guestLaunch?.trusted === true);
        const available = feedAvailable(provider);
        const view = guestNoPty ? guestOwnerView(tab) : effectiveView(tab, available, started(refKey(sessionRefOf(tab.sessionId))));
        if (view === null) continue;
        // The ACP runtime of an older host keeps the Grok feed beside its terminal.
        if (view === 'chat' || guestNoPty || (provider === 'grok' && available && !grokShared)) {
          surfaces.push({ kind: 'feed', tabId: tab.id, sessionId: tab.sessionId });
        }
        if (view === 'chat' || guestNoPty) continue;
        // Открытая панель сессии (браузер или план) отнимает у терминала свою ширину (якорь `reserve` ставит `PanelHost`,
        // когда участок рядом с видом). План в узком виде закрывает терминал целиком: тот прячется, чтобы не брать клавиатуру.
        const owner: BrowserOwner = { kind: 'session', sessionId: tab.sessionId };
        const planOpen = layout.planPanels?.[tab.sessionId]?.open === true;
        const reserveAnchor = planOpen || layout.panels?.[ownerKey(owner)]?.open === true ? panelAnchor(workKey, owner, 'reserve') : undefined;
        const covered = planOpen && hosts[panelRuntimeKey(workKey, owner)]?.narrow === true;
        surfaces.push({ kind: 'terminal', tabId: tab.id, sessionId: tab.sessionId, groupId: group.id, visible: visible && !covered, reserveAnchor });
      }
    }
    surfaces.sort((a, b) => (a.tabId < b.tabId ? -1 : a.tabId > b.tabId ? 1 : 0));
  }

  return (
    <div data-surface-layer={workKey}>
      {entry === undefined
        ? null
        : surfaces.map((surface) =>
            surface.kind === 'feed' ? (
              <FeedSubscription key={`feed:${surface.tabId}`} sessionRef={sessionRefOf(surface.sessionId)} />
            ) : surface.kind === 'browser' ? (
              <BrowserSurface
                key={surface.tabId}
                workKey={workKey}
                place={{ kind: 'tab', tabId: surface.tabId, groupId: surface.groupId, target: surface.target }}
                url={surface.url}
                viewport={surface.viewport}
                visible={surface.visible}
                bridge={bridge}
                entry={entry}
                sendDeps={sendDeps}
              />
            ) : (
              <TerminalSurface
                key={`term:${surface.tabId}`}
                bridge={bridge}
                sessionRef={sessionRefOf(surface.sessionId)}
                tabId={surface.tabId}
                groupId={surface.groupId}
                visible={surface.visible}
                fontFamily={fontFamily}
                fontSize={fontSize}
                topInset={topInset}
                {...(surface.reserveAnchor === undefined ? {} : { reserveAnchor: surface.reserveAnchor })}
              />
            ),
          )}
      {/* Панели — после поверхностей вкладок: узкий вид закрывает панелью терминал или страницу, а они в этом слое выше тела группы. */}
      {entry === undefined
        ? null
        : panels
            .filter((item) => live.has(item.runtimeKey))
            .map((item) => (
              <PanelSurface
                key={item.runtimeKey}
                workKey={workKey}
                owner={item.owner}
                panel={item.panel}
                visible={item.visible}
                bridge={bridge}
                entry={entry}
                sendDeps={sendDeps}
              />
            ))}
    </div>
  );
}
