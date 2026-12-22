import { useCallback, useEffect, useMemo, useState } from 'react';
import { ChevronDown, Lock } from 'lucide-react';
import { toast } from 'sonner';
import { refKey, type SessionRef } from '@parley/protocol';
import type { GuestChatMessage, GuestClientMessage, GuestServerMessage } from '@parley/protocol/remote';
import type { ParleyBridge } from '../../shared/bridge.js';
import { appI18n } from '../../shared/app-locale.js';
import { decodeIpcError } from '../../shared/ipc-error.js';
import { S } from '../../shared/strings.js';
import type { TerminalTab } from '../lib/feed-view.js';
import { useUiStore } from '../store/ui.js';
import { ChatEnvContext, type ChatEnv } from './chat-env.js';
import { ChatToolbar } from './ChatToolbar.js';
import { FeedList } from './FeedList.js';
import { GuestConversation, type GuestDraftAttachment } from './GuestConversation.js';
import { GuestOwnerJournal } from './GuestOwnerJournal.js';
import { contextDrafts, GuestHeader, guestWritable, phaseOf, useGuestStatus } from './guest-owner.js';
import { ImagePreviewHost } from './ImagePreview.js';
import { useFeedStore } from './store.js';
import { useChatUiStore } from './ui-store.js';
import { useFeed } from './use-feed.js';

interface Props {
  sessionRef: SessionRef;
  bridge: ParleyBridge;
  workKey: string;
  tab: TerminalTab;
  provider: string;
  visible: boolean;
  live: boolean;
}
const NO_ITEMS: readonly never[] = [];
const NO_MESSAGES: readonly GuestChatMessage[] = [];
const unavailable = (): GuestServerMessage => ({ type: 'guest.error', code: 'unavailable' });
const NO_PATHS: readonly string[] = [];
const NO_DRAFTS: readonly GuestDraftAttachment[] = [];

/** Гостевая сессия без терминала: её лента неполная, поэтому владелец читает журнал G10; инструменты и разрешения — локально. */
export function GuestOwnerConversation({ sessionRef, bridge, workKey, tab, provider, visible, live }: Props): JSX.Element {
  const key = refKey(sessionRef);
  const [transportRevision, setTransportRevision] = useState(0);
  const { scope, status, failed, publish, acceptStatus } = useGuestStatus(bridge, sessionRef, visible, live);
  const phase = phaseOf(status);
  const language = appI18n.locale;
  const ru = language === 'ru';
  const feed = useFeed(sessionRef);
  const [journalMessages, setJournalMessages] = useState<readonly GuestChatMessage[]>(NO_MESSAGES);
  const [journalBusy, setJournalBusy] = useState(false);
  const acceptHistory = useCallback((messages: readonly GuestChatMessage[], busy: boolean): void => {
    setJournalMessages(messages);
    setJournalBusy(busy);
  }, []);
  const localItems = useMemo(() => (feed?.items ?? NO_ITEMS).filter(item => item.kind !== 'prompt' && item.kind !== 'text' && item.kind !== 'turn'), [feed?.items]);
  const env = useMemo<ChatEnv>(() => ({ bridge, sessionRef: scope.ref, provider, workKey, tabId: tab.id,
    readOnly: !live, cardsInTerminal: feed?.decisions === 'terminal' }), [bridge, scope, provider, workKey, tab.id, live, feed?.decisions]);

  // «Добавить в чат» панели браузера пишет пути в общий стор (`deliver.ts`) — забираем их в черновик карточками.
  const contextPaths = useChatUiStore((state) => state.attachments[key] ?? NO_PATHS);
  const [drafts, setDrafts] = useState(NO_DRAFTS);
  const draftsReady = status !== null && status.sharedSeq !== undefined && status.closedSeq !== undefined;
  useEffect(() => {
    if (!draftsReady || contextPaths.length === 0) return;
    let cancelled = false;
    void (async () => {
      const loaded: GuestDraftAttachment[] = [];
      for (const path of contextPaths) {
        try {
          loaded.push(...await contextDrafts(bridge, path));
        } catch (error) {
          if (cancelled) return;
          console.warn('[parley] readContext', decodeIpcError(error).message);
          toast.error(S.errors.actions.addToChat);
        }
      }
      if (cancelled) return;
      setDrafts((current) => [...current, ...loaded]);
      const store = useChatUiStore.getState();
      store.setAttachments(key, (store.attachments[key] ?? NO_PATHS).filter((path) => !contextPaths.includes(path)));
    })();
    return () => { cancelled = true; };
  }, [bridge, key, contextPaths, draftsReady]);

  useEffect(() => {
    useUiStore.getState().setSessionVisible(key, visible);
  }, [key, visible]);
  useEffect(() => () => useUiStore.getState().setSessionVisible(key, false), [key]);

  const recoverTransport = useMemo(() => async (): Promise<void> => {
    const current = ++scope.statusEpoch;
    try {
      const next = await bridge.guest.status({ ref: scope.ref });
      if (current !== scope.statusEpoch) throw new Error('conversation recovery superseded');
      scope.status = next;
      scope.ready = next.sharedSeq !== undefined && next.closedSeq !== undefined;
      publish(next, !scope.ready);
      if (!scope.ready || !scope.live || phaseOf(next) !== phase || (next.state === 'closed' || next.state === 'revoked')
        || next.result.state !== 'none' || !next.continuation.available) throw new Error('conversation recovery unavailable');
      // Local RPC responses are correlated; a fresh, phase-checked exchange can replay the same upload.
      scope.generation++;
      setTransportRevision(value => value + 1);
    } catch (error) {
      if (current === scope.statusEpoch) {
        scope.ready = false;
        publish(scope.status, true);
      }
      throw error;
    }
  }, [bridge, scope, phase, publish]);
  const exchange = useMemo(() => {
    const generation = scope.generation;
    return async (message: GuestClientMessage): Promise<GuestServerMessage> => {
      if (generation !== scope.generation) return unavailable();
      const current = scope.status;
      const reading = message.type === 'chat.history' || message.type === 'guest.resume' || message.type === 'attachment.get';
      if (!reading && message.type !== 'attachment.cancel' && (!scope.ready || !scope.live || phaseOf(current) !== phase || (current?.state === 'closed' || current?.state === 'revoked')
        || current?.result.state !== 'none' || !current.continuation.available)) return unavailable();
      return bridge.guest.request({ ref: scope.ref, message, ...(message.type === 'chat.send' ? { expectedPhase: phase } : {}) });
    };
  }, [bridge, scope, phase, transportRevision]);

  const writable = guestWritable(status, failed, live);
  // Гостевая сессия без PTY (G32): сохранённая позиция «Terminal» — журнал и активность владельца,
  // а не пустой xterm; в чат возвращаются без потери черновика (колонка чата остаётся смонтированной).
  const journal = tab.view === 'terminal';
  return (
    <div data-testid="guest-owner-chat" className="flex h-full min-h-0 min-w-0 flex-col">
      <ChatToolbar workKey={workKey} tabId={tab.id} view={journal ? 'terminal' : 'chat'} available provider={provider}
        terminalLabel={S.chat.guestJournal.segment.journal} />
      <GuestHeader sessionRef={scope.ref} status={status} failed={failed} writable={writable} structured onStatusChange={acceptStatus} />
      <div className="flex min-h-0 flex-1 flex-col">
        {journal ? <GuestOwnerJournal bridge={bridge} sessionRef={scope.ref} visible={visible} env={env} feed={feed}
          messages={journalMessages} historyBusy={journalBusy} /> : null}
        <div className={journal ? 'hidden min-h-0 flex-1 flex-col' : 'flex min-h-0 flex-1 flex-col'}>
          {status !== null && status.sharedSeq !== undefined && status.closedSeq !== undefined ? (
            <div className="min-h-0 flex-1">
              <GuestConversation key={phase} exchange={exchange} recoverTransport={recoverTransport} language={language} author="owner" visible={visible && !journal} disabled={!writable}
                sharedSeq={status.sharedSeq} closedSeq={status.closedSeq} onHistory={acceptHistory}
                draftAttachments={drafts} onDraftConsumed={() => setDrafts((current) => current.filter((item) => !drafts.includes(item)))} />
            </div>
          ) : null}
          <ChatEnvContext.Provider value={env}>
            <details open={localItems.some(item => (item.kind === 'permission' || item.kind === 'question' || item.kind === 'plan') && item.state === 'pending')} data-testid="guest-owner-local-feed" className="group mx-2 mb-2 max-h-[45%] shrink-0 overflow-y-auto rounded-lg border border-dashed border-border">
              <summary className="flex cursor-pointer list-none items-center gap-1.5 px-3 py-2 text-xs text-muted-foreground [&::-webkit-details-marker]:hidden"><Lock className="size-3.5 shrink-0" aria-hidden="true" /><span>{ru ? 'Локальные инструменты и разрешения · только владелец' : 'Local tools and permissions · owner only'}</span><ChevronDown className="ml-auto size-3.5 shrink-0 transition-transform group-open:rotate-180" aria-hidden="true" /></summary>
              <div className="flex h-72 min-h-0 flex-col">
                <ImagePreviewHost bridge={bridge} sessionKey={key} visible={visible}>
                  <FeedList items={localItems} queued={[]} note={feed?.status === 'error' ? (ru ? 'Не удалось загрузить локальную ленту' : 'Could not load local feed') : null}
                    {...(feed?.status === 'error' ? { onRetry: () => useFeedStore.getState().retry(scope.ref) } : {})} />
                </ImagePreviewHost>
              </div>
            </details>
          </ChatEnvContext.Provider>
        </div>
      </div>
    </div>
  );
}
