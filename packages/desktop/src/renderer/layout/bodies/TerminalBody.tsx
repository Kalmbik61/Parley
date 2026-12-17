/**
 * Тело вкладки терминала (кусок 2.5, спека 5.5): пустое место-заглушка. Сам
 * терминал живёт в слое поверхностей работы (`layout/SurfaceLayer.tsx`) и
 * привязан CSS-якорем к телу группы (`GroupView.tsx`, `--g-<groupId>`) —
 * поэтому перенос вкладки между группами не пересоздаёт xterm.
 *
 * Вид «Chat» (план 2026-10-01, решение 6): при эффективном виде `chat` тело рисует `ChatView`, а
 * поверхности терминала у вкладки нет. В виде терминала, когда хост знает ленту, сверху — тулбар
 * с сегментом «Chat | Terminal», а поверхность опускается под него (`TAB_TOOLBAR_PX`). Пока доступность
 * вида неизвестна (версия `claude` ещё не пришла), тело — пустая заглушка, а слой поверхностей не
 * монтирует ни терминал, ни подписку на ленту.
 */

import { useEffect, useMemo } from 'react';
import type { WorkSession } from '@parley/core';
import { GROK_SHARED_TERMINAL_FEATURE, refKey, type SessionRef } from '@parley/protocol';
import type { ParleyBridge } from '../../../shared/bridge.js';
import { PanelHost } from '../../browser/panel/PanelHost.js';
import { ChatToolbar } from '../../chat/ChatToolbar.js';
import { useGrokState } from '../../chat/GrokConfigMenu.js';
import { ChatView } from '../../chat/ChatView.js';
import { useChatUiStore } from '../../chat/ui-store.js';
import { FilePathLinksContext, type FilePathLinks } from '../../components/rooms/FilePathText.js';
import { useHostFeature } from '../../lib/capabilities.js';
import { effectiveView, guestOwnerView, useFeedAvailability, useGuestWithoutPty, useHostHasFeed, useSessionStarted, type TerminalTab } from '../../lib/feed-view.js';
import { sessionCwd } from '../../terminal/links.js';
import type { SendWithToastDeps } from '../../terminal/send.js';
import { useDictationStore } from '../../voice/dictation-store.js';
import { joinTranscript } from '../../voice/insert.js';
import { useLayoutStore } from '../store.js';
import { updateTab } from '../tree.js';

export interface TerminalBodyProps {
  workKey: string;
  tab: TerminalTab;
  session: WorkSession;
  sessionRef: SessionRef;
  /** Работа активна (`LayoutBodyContext.active`). */
  active: boolean;
  bridge: ParleyBridge;
  sendDeps: SendWithToastDeps;
}

export function TerminalBody({ workKey, tab, session, sessionRef, active, bridge, sendDeps }: TerminalBodyProps): JSX.Element {
  const hasFeed = useHostHasFeed();
  const available = useFeedAvailability()(session.provider);
  const started = useSessionStarted(sessionRef);
  const grok = session.provider === 'grok';
  // A host with the shared terminal has no ACP state of Grok to read.
  const grokShared = useHostFeature(GROK_SHARED_TERMINAL_FEATURE);
  const grokState = useGrokState(bridge, sessionRef, grok && available === true && !grokShared);
  // Гостевая сессия структурированного провайдера без PTY (G32): позиция «Terminal» — журнал и
  // активность владельца внутри `GuestOwnerConversation`, поверхность xterm не монтируется никогда.
  // Гостевой Codex с G34 — с настоящим PTY, как Claude: вид решает `effectiveView`.
  const guestNoPty = useGuestWithoutPty(session);
  const view = guestNoPty ? guestOwnerView(tab) : effectiveView(tab, available, started);
  const key = refKey(sessionRef);
  const chatDraft = available === true && session.provider !== 'kimi';
  useEffect(() => {
    if (!chatDraft) return;
    return useDictationStore.getState().register({
      id: `chat-draft:${key}`,
      // Цель тулбара живёт и без Composer; горячая клавиша по-прежнему выбирает цель по фокусу.
      element: () => null,
      insert(text) {
        const ui = useChatUiStore.getState();
        const draft = ui.drafts[key] ?? '';
        ui.setDraft(key, draft + joinTranscript(draft, text));
        useLayoutStore.getState().apply(workKey, (layout) => updateTab(layout, tab.id, { view: 'chat' }));
      },
    });
  }, [chatDraft, key, workKey, tab.id]);
  // Пути в тексте ленты «Chat» (⌘/Ctrl-ссылки, `FilePathText`): относительные — от папки сессии, как в терминале.
  const cwd = sessionCwd(session, sessionRef.projectPath);
  const pathLinks = useMemo<FilePathLinks>(() => ({ bridge, workKey, cwd }), [bridge, workKey, cwd]);
  if (view === null) return <div data-testid="tab-view-pending" className="h-full w-full" />;
  // Панель браузера сессии (спека браузера 4.11) стоит справа от вида — и от Chat, и от терминала (его поверхность в слое
  // уступает ей ширину, `TerminalSurface#reserveAnchor`).
  return (
    <PanelHost workKey={workKey} owner={{ kind: 'session', sessionId: session.id }}>
      {view === 'chat' || guestNoPty ? (
        <FilePathLinksContext.Provider value={pathLinks}>
          <ChatView
            workKey={workKey}
            tab={tab}
            sessionRef={sessionRef}
            visible={active}
            live={session.lifecycle === 'active'}
            bridge={bridge}
            sendDeps={sendDeps}
            provider={session.provider}
            {...(grok ? { grokState } : {})}
            storedModel={session.model ?? null}
            storedEffort={session.effort ?? null}
          />
        </FilePathLinksContext.Provider>
      ) : (
        <div data-testid="terminal-body" className="flex h-full w-full flex-col">
          {hasFeed ? <ChatToolbar workKey={workKey} tabId={tab.id} view="terminal" available={available === true} provider={session.provider} processes={{ bridge, sessionRef, active: active && session.lifecycle === 'active' }} micTargetId={`${chatDraft ? 'chat-draft' : 'terminal'}:${key}`} /> : null}
        </div>
      )}
    </PanelHost>
  );
}
