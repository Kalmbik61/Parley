import { useCallback, useEffect, useMemo, useState } from 'react';
import { ChevronDown, Lock } from 'lucide-react';
import { toast } from 'sonner';
import { refKey, type SessionRef } from '@parley/protocol';
import type { GuestChatMessage, GuestClientMessage, GuestServerMessage } from '@parley/protocol/remote';
import type { ParleyBridge } from '../../shared/bridge.js';
import { appI18n } from '../../shared/app-locale.js';
import { SCREENSHOT_SLOT } from '../../shared/context-markdown.js';
import { decodeIpcError } from '../../shared/ipc-error.js';
import { S } from '../../shared/strings.js';
import { guestProviderWithoutPty } from '../lib/feed-view.js';
import { useProvidersStore } from '../store/providers.js';
import type { TerminalTab } from '../lib/feed-view.js';
import { useUiStore } from '../store/ui.js';
import { GuestAccessBar } from '../components/dialogs/GuestAccess.js';
import { ChatEnvContext, type ChatEnv } from './chat-env.js';
import { ChatToolbar } from './ChatToolbar.js';
import { FeedList } from './FeedList.js';
import { contextImageOf } from './context-attachments.js';
import { GuestConversation, type GuestDraftAttachment } from './GuestConversation.js';
import { GuestOwnerJournal } from './GuestOwnerJournal.js';
import { ImagePreviewHost } from './ImagePreview.js';
import { useFeedStore } from './store.js';
import { useChatUiStore } from './ui-store.js';
import { useFeed } from './use-feed.js';

type Status = Awaited<ReturnType<ParleyBridge['guest']['status']>>;
type Phase = 'preparation' | 'shared' | 'continuation';
const phaseOf = (status: Status | null): Phase => status?.state === 'revoked' || status?.state === 'closed' ? 'continuation'
  : status?.sharedSeq == null ? 'preparation' : 'shared';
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
const fileName = (filePath: string): string => filePath.slice(filePath.search(/[^\\/]*$/));

/** Файл-контекст браузера → вложения общего чата: путь снимка в тексте меняется на слот, локальный путь гостю не уходит. */
async function contextDrafts(bridge: ParleyBridge, mdPath: string): Promise<GuestDraftAttachment[]> {
  const md = await bridge.browser.readContext(mdPath);
  const pngPath = contextImageOf(mdPath);
  const png = pngPath === null ? null : await bridge.browser.readContext(pngPath);
  const screenshotId = png === null ? undefined : crypto.randomUUID();
  // Слот из данных страницы убираем: хост принимает его только вместе со снимком.
  const text = new TextDecoder().decode(md.data).replaceAll(SCREENSHOT_SLOT, '');
  const note: GuestDraftAttachment = { name: fileName(mdPath), mime: md.mime, attachmentId: crypto.randomUUID(),
    data: new TextEncoder().encode(pngPath === null ? text : text.replaceAll(pngPath, SCREENSHOT_SLOT)),
    ...(screenshotId === undefined ? {} : { screenshotId }) };
  return png === null || pngPath === null ? [note] : [note, { name: fileName(pngPath), mime: png.mime, data: png.data, attachmentId: screenshotId! }];
}

/** The owner reads the full G10 journal; raw tools and approval controls stay local. */
export function GuestOwnerConversation({ sessionRef, bridge, workKey, tab, provider, visible, live }: Props): JSX.Element {
  const key = refKey(sessionRef);
  const scope = useMemo(() => ({ ref: sessionRef, status: null as Status | null, ready: false, live, generation: 0, statusEpoch: 0 }), [bridge, key]);
  scope.live = live;
  const [transportRevision, setTransportRevision] = useState(0);
  const [snapshot, setSnapshot] = useState<{ scope: typeof scope; status: Status | null; error: boolean }>();
  const status = snapshot?.scope === scope ? snapshot.status : null;
  const failed = snapshot?.scope === scope && snapshot.error;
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
  const acceptStatus = useCallback((next: Status): void => {
    ++scope.statusEpoch;
    scope.status = next;
    scope.ready = next.sharedSeq !== undefined && next.closedSeq !== undefined;
    setSnapshot({ scope, status: next, error: !scope.ready });
  }, [scope]);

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

  useEffect(() => {
    let cancelled = false;
    let loading = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const load = async () => {
      if (loading || cancelled) return;
      loading = true;
      const current = ++scope.statusEpoch;
      clearTimeout(timer);
      try {
        const next = await bridge.guest.status({ ref: scope.ref });
        if (cancelled || current !== scope.statusEpoch) return;
        scope.status = next;
        scope.ready = next.sharedSeq !== undefined && next.closedSeq !== undefined;
        setSnapshot({ scope, status: next, error: !scope.ready });
      } catch {
        if (!cancelled && current === scope.statusEpoch) {
          scope.ready = false;
          setSnapshot({ scope, status: scope.status, error: true });
        }
      } finally {
        loading = false;
        if (!cancelled && visible) timer = setTimeout(() => { void load(); }, 1500);
      }
    };
    const refresh = () => { void load(); };
    refresh();
    if (visible) window.addEventListener('focus', refresh);
    return () => { cancelled = true; clearTimeout(timer); window.removeEventListener('focus', refresh); };
  }, [bridge, scope, visible]);

  const recoverTransport = useMemo(() => async (): Promise<void> => {
    const current = ++scope.statusEpoch;
    try {
      const next = await bridge.guest.status({ ref: scope.ref });
      if (current !== scope.statusEpoch) throw new Error('conversation recovery superseded');
      scope.status = next;
      scope.ready = next.sharedSeq !== undefined && next.closedSeq !== undefined;
      setSnapshot({ scope, status: next, error: !scope.ready });
      if (!scope.ready || !scope.live || phaseOf(next) !== phase || (next.state === 'closed' || next.state === 'revoked')
        || next.result.state !== 'none' || !next.continuation.available) throw new Error('conversation recovery unavailable');
      // Local RPC responses are correlated; a fresh, phase-checked exchange can replay the same upload.
      scope.generation++;
      setTransportRevision(value => value + 1);
    } catch (error) {
      if (current === scope.statusEpoch) {
        scope.ready = false;
        setSnapshot({ scope, status: scope.status, error: true });
      }
      throw error;
    }
  }, [bridge, scope, phase]);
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

  const writable = live && !failed && status?.state !== 'closed' && status?.state !== 'revoked' && status?.result.state === 'none' && status.continuation.available;
  // Гостевая сессия без PTY (G32): сохранённая позиция «Terminal» — журнал и активность владельца,
  // а не пустой xterm; в чат возвращаются без потери черновика (колонка чата остаётся смонтированной).
  // Гостевой Codex с G34 — с настоящим PTY: журнала нет, терминалом владеет `TerminalSurface`.
  const family = useProvidersStore((state) => state.providers.find((entry) => entry.id === provider)?.family ?? null);
  const structured = guestProviderWithoutPty(provider, family);
  const journal = tab.view === 'terminal' && structured;
  // Один статусный блок на обе вкладки (G32b): поле `agent` типизировано в @parley/protocol.
  const agent = status?.agent ?? null;
  // Подсказка о следующем шаге — для структурированной сессии без PTY и для гостевого Codex с PTY,
  // когда хост присылает поле agent (G34): у Claude/GLM с настоящим PTY хост agent не шлёт, и без
  // него подсказка журнала там неуместна.
  const closed = status?.state === 'closed';
  const agentHint = failed || status === null || (!structured && agent === null) ? null
    : agent?.state === 'stopped' || !writable ? closed ? S.chat.guestJournal.hintClosedResume : S.chat.guestJournal.hintResume
      : agent !== null && agent.issue !== undefined ? S.chat.guestJournal.afterIssue
        : agent === null ? S.chat.guestJournal.hintSend : null;
  const agentDot = agent === null ? '' : agent.state === 'working' ? 'bg-amber-500'
    : agent.state === 'ready' ? 'bg-emerald-500' : agent.issue === undefined ? 'bg-muted-foreground/50' : 'bg-red-500';
  const agentState = agent === null ? null : agent.state === 'working' ? S.chat.guestJournal.agentWorking
    : agent.state === 'ready' ? S.chat.guestJournal.agentReady : S.chat.guestJournal.agentStopped;
  return (
    <div data-testid="guest-owner-chat" className="flex h-full min-h-0 min-w-0 flex-col">
      <ChatToolbar workKey={workKey} tabId={tab.id} view={journal ? 'terminal' : 'chat'} available provider={provider}
        {...(structured ? { terminalLabel: S.chat.guestJournal.segment.journal } : {})} />
      <GuestAccessBar sessionRef={scope.ref} ownerStatus={failed ? null : status} onStatusChange={acceptStatus} />
      {agent === null ? (agentHint === null ? null : (
        <div data-testid="guest-agent-status" role="status" className="flex items-center gap-2 border-b border-border px-3 py-1.5 text-xs text-muted-foreground">
          <span className="min-w-0 [overflow-wrap:anywhere]">{agentHint}</span>
        </div>
      )) : (
        <div data-testid="guest-agent-status" role="status" className="flex items-center gap-2 border-b border-border px-3 py-1.5 text-xs text-muted-foreground">
          <span aria-hidden="true" className={`size-2 shrink-0 rounded-full ${agentDot}`} />
          <span className="min-w-0 [overflow-wrap:anywhere]">
            {agentState}
            {agent.issue === undefined ? '' : ` · ${S.chat.guestJournal.reason}: ${S.chat.guestJournal.issue[agent.issue]}`}
            {agentHint === null ? '' : ` — ${agentHint}`}
          </span>
        </div>
      )}
      {failed ? <p role="alert" className="px-3 py-2 text-sm">{ru ? 'Не удалось проверить границы и доступность чата. Отправка приостановлена.' : 'Could not verify chat boundaries and availability. Sending is paused.'}</p> : null}
      {status === null && !failed ? <p role="status">{ru ? 'Загрузка гостевого чата…' : 'Loading guest conversation…'}</p> : null}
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
