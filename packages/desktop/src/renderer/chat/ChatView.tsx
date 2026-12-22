/**
 * Вид «Chat» вкладки сессии (план 2026-10-01, Task 3): тулбар (сегмент, модель, Stop), лента
 * (`FeedList`) и поле ввода (`Composer`).
 *
 * Подписку на ленту держит слой поверхностей (`FeedSubscription` в `SurfaceLayer.tsx`), здесь лента
 * только читается. Поверхности терминала в этом виде нет (решение контролёра Ж), поэтому «видимость»
 * сессии для «просмотрено» и уведомлений (`attention/seen.ts`) ставит сам вид — как `TerminalSurface`.
 * Карточки разрешения, вопроса и плана — с кнопками (`cards/`, кусок 4a): решения уходят `feed.decide`.
 *
 * Ввод (решение 8, очередь — спека 2026-10-16, 4.3): поле и вложения очищаются сразу, а сообщение встаёт в очередь
 * окна (`chat-outbox.ts`) — серым в конце ленты — и уходит `pty.send` с Enter строго по одному. Пока идёт ход, сообщение
 * держит окно (серый «Queued» с «Send now» и ×) и уходит само, когда ход закрылся, в том числе по Stop; «Send now»
 * отдаёт его в CLI сразу. После Enter тот же пузырь остаётся серым до записи промпта и уже не отменяется.
 * Очередь сама повторяет `busy` и `blocked`; окончательный отказ — «Not sent» с Retry и ×, тост прежний
 * (`showSendToast`). Поле больше не возвращает набранное: не ушедшее видно в ленте. Очередь живёт вне вида, поэтому
 * переживает смену вида и вкладки. За очередью окна — письма этой сессии, которые она ещё не забрала
 * (`metrics.pendingLetters`): серые, без кнопок, с причиной ожидания; письмо доставит хост.
 * «Stop» — `feed.interrupt` хоста (Esc агенту и присмотр за исходом); у хоста без метода — Esc в терминал (`pty.input`).
 * Тоста «Sent to S01» в чате нет — отправленное видно в самой ленте; отказы и их тосты прежние.
 * Черновик и привязки отправленных промптов живут в `ui-store.ts` по сессии, очередь окна — в `lib/outbox.ts`; всё переживает смену вида и вкладки.
 *
 * Codex (спека 2026-10-07, 5.4): лента из журнала; меню модели, effort и режима — подписи; подсказок `/` нет;
 * вложения — списком путей, как в комнате.
 *
 * Подсказка про хуки (Codex, спека 2026-10-07, 5.7): режим «Ask in Parley» (`codexWriteApprovals: 'parley'`, спека
 * 2026-10-21, 5.2), а Codex хуки не одобрил (`decisions: 'terminal'` ленты) — строка над полем ввода с кнопками «Open
 * terminal» и «Got it» (прячет до закрытия окна). Настройку читает `store/config.ts`: пока хост её не отдал, строки нет.
 *
 * Согласие на папку (Codex, спека 2026-10-21, 4.2 п. 2): запуск без доверия удержан, у сессии без процесса (`pending`,
 * `sleeping`) есть ждущая карточка её проекта — строка «Waiting for folder trust» над полем ввода и кнопка «Trust
 * folder», которая открывает тот же диалог, что и карточка в окне (`ConsentPrompt`).
 *
 * Агенты (кусок 4b): «N agents running» в тулбаре — по карточкам `agent` ленты со статусом `running`; клик по ней и по
 * бейджу агентов в сайдбаре и комнате ведут в панель Agents правого сайдбара (`agents/open-agents.ts`); нет места — ставят просьбу показать карточку (`ui-store.ts`), которую исполняет лента. Пока
 * сессию держат одни фоновые субагенты (`heldByBackground`), лента кончается `turn`: хода нет, Stop не показывается,
 * поле ввода открыто — карточки агентов `turnActive` не считает.
 *
 * Меню режима в тулбаре (кусок 4a, решения К и Л): подпись — `mode` ленты, выбор — `sessions.setMode`;
 * пока запрос в пути или сессия не живая (хост ответил бы `not_found`), меню выключено; `verified: false` — тост «откройте терминал». Баннер «ждёт в
 * терминале» (решение Н) — когда активность сессии `blocked`, а карточки `pending` в ленте нет (диалог
 * без хука) и так держится 300 мс подряд; с карточкой ждёт человека сама карточка.
 *
 * Меню «модель · effort» (нормалайзер модели и effort 2026-10-06, 5.9): подпись модели — из ленты, иначе из карты
 * (`WorkSession.model` подписью каталога), уровень — из карты; пункты — модели провайдера и уровни модели из карты
 * (`effortChoices`). Выбор уходит `sessions.setModel` (хост перезапускает живую сессию через resume) и
 * `sessions.setEffort` (ползунок `/effort` с клавишей `s`): ни текста `/model`, ни записи в настройки CLI. Хост без
 * обоих методов — меню нет. Пункты неактивны, пока агент работает или его держат фоновые задачи, уровни — ещё и у
 * неживой сессии.
 *
 * Подсказки и вложения поля ввода (живая проверка 2026-10-02): команды, скиллы и субагенты берутся у хоста
 * (`capabilities-store.ts`), файлы — из рабочей папки сессии (`files.list`). Файлы,
 * брошенные на вид, скриншот из буфера и скрепка встают чипами над полем (`Composer`; список путей — в
 * `ui-store.ts`), а при отправке уходят упоминаниями `@"путь"` после текста (`attachments.ts`) — отправляет
 * их только человек. Серый элемент очереди хранит уже собранный текст; промпт ленты (`PromptItem`) снова
 * показывает хвостовые упоминания чипами.
 *
 * Картинки из результатов инструментов (скриншоты MCP браузера): под вызовом миниатюры (`ToolImages`), клик открывает
 * просмотр. Диалог просмотра один на вид и стоит над лентой (`ImagePreviewHost`), а не в строке: строка со скриншотом
 * уходит из виртуального окна, пока человек смотрит картинку, и просмотр должен остаться. Он закрывается, когда вид
 * уходит с экрана, сессия вида другая или работа скрыта.
 *
 * Гостевая сессия с терминалом — этот же вид с параметром `guest` (`guest-chat.tsx`): отправка идёт только в гостевой
 * журнал, а меню, которые Host гостю запрещает, не показываются. Без терминала — `GuestOwnerConversation`.
 *
 * Ход считается только у живой сессии (`live`: lifecycle `active`): у уснувшей или закрытой Stop и
 * Queue не показываются, даже если лента кончилась промптом без конца хода.
 */

import { useCallback, useEffect, useMemo, useState, type DragEvent } from 'react';
import { toast } from 'sonner';
import type { FeedItem, WorkSession } from '@parley/core';
import { pendingCards } from '@parley/core/card-gist';
import { needReason } from '@parley/core/stuck';
import { GROK_SHARED_TERMINAL_FEATURE, HOST_ERROR_REASONS, KIMI_PTY_GENERATION_FEATURE, isCustomProviderId, refKey, type ModelOption, type PendingLetter, type SessionRef } from '@parley/protocol';
import type { ParleyBridge } from '../../shared/bridge.js';
import { decodeIpcError } from '../../shared/ipc-error.js';
import { errorText, providerName, S } from '../../shared/strings.js';
import type { FileRoot } from '../../shared/files-types.js';
import { useGuestWithoutPty, type TerminalTab } from '../lib/feed-view.js';
import { useHostFeature, useHostSupports } from '../lib/capabilities.js';
import { useLayoutStore } from '../layout/store.js';
import { updateTab } from '../layout/tree.js';
import { claimCardDraft } from '../board/board-drafts.js';
import { useFeedDropTarget } from '../sidebar/use-drop-target.js';
import { Button } from '../ui/button.js';
import { defaultRoot } from '../files/store.js';
import { cn } from '../lib/cn.js';
import { effortChoices } from '../lib/effort-choices.js';
import { sessionRowLabel } from '../lib/participant.js';
import { terminalStatusLabel } from '../lib/terminal-status-label.js';
import { AgentWorkingSpinner } from '../components/AgentWorkingSpinner.js';
import { mailWaitText } from '../attention/derive.js';
import { activityFor, useActivityStore, type ActivityEntry } from '../store/activity.js';
import { useHostConfigStore } from '../store/config.js';
import { trustCardFor, useConsentsStore } from '../store/consents.js';
import { useProviderMissing } from '../store/provider-missing.js';
import { useProvidersStore } from '../store/providers.js';
import { useUiStore } from '../store/ui.js';
import { useWorksStore } from '../store/works.js';
import { NotRunningCard } from '../terminal/NotRunningCard.js';
import { dragHasFiles } from '../terminal/drop.js';
import { resumeSession, type SendWithToastDeps } from '../terminal/send.js';
import { composeRoomMessage } from '../components/rooms/attachments.js';
import { ContextChip } from '../components/context/ContextChip.js';
import { WaitingForTrust } from '../components/WaitingForTrust.js';
import { fitDefaultInstructions } from '../lib/context-format.js';
import { addAttachments, composePrompt } from './attachments.js';
import { isImagePath } from '../../shared/image-path.js';
import { useAssistantSent, viaAssistantIds } from './assistant-sent.js';
import { ChatEnvContext, type ChatEnv } from './chat-env.js';
import { chatOutbox } from './chat-outbox.js';
import { promptHistory } from './history.js';
import { useOutboxFlying, useOutboxItems, useOutboxRetrying } from '../lib/outbox.js';
import { ChatFindBar, type FindView } from './ChatFindBar.js';
import { ChatToolbar, modeLabel, type ModeChoice } from './ChatToolbar.js';
import { openAgentsPanel } from '../agents/open-agents.js';
import { focusComposer } from '../keys/type-to-focus.js';
import { useCapabilitiesStore } from './capabilities-store.js';
import { CardItem } from './items/CardItem.js';
import { Composer } from './Composer.js';
import { currentModel, runningAgents, switchDividers, turnActive, type SwitchDivider } from './feed-model.js';
import { FeedList, type PendingLetterRow, type QueuedPrompt } from './FeedList.js';
import { useConversationHistory } from './use-conversation-history.js';
import { ImagePreviewHost } from './ImagePreview.js';
import { useKimiControl } from './kimi-control.js';
import { GrokConfigMenu, useGrokState } from './GrokConfigMenu.js';
import { useGuestChat, type GuestChat } from './guest-chat.js';
import { GuestOwnerConversation } from './GuestOwnerConversation.js';
import { KimiConfigMenu } from './KimiConfigMenu.js';
import { pasteClipboardImage } from './paste-image.js';
import { isSlashCommand, withQuote } from './reply.js';
import { ReplyPlate } from './ReplyPlate.js';
import { useFeedStore, type FeedEntry } from './store.js';
import type { SuggestionSource } from './use-suggestions.js';
import { useChatUiStore, type ChatPromptEcho } from './ui-store.js';
import { useFeed } from './use-feed.js';
import { SwitchBanner, switchBannerKind } from './SwitchBanner.js';
import { openShare } from '../store/share.js';
import { Share2 } from 'lucide-react';
import { WaitingBanner } from './WaitingBanner.js';
import { TerminalPromptPanel } from './TerminalPromptPanel.js';

export interface ChatViewProps {
  workKey: string;
  tab: TerminalTab;
  grokState?: ReturnType<typeof useGrokState>;
  sessionRef: SessionRef;
  /** Работа активна; вкладка активна в группе по построению — тело рисуется только у активной. */
  visible: boolean;
  /** Сессия живая (lifecycle `active`): только тогда может идти ход. */
  live: boolean;
  bridge: ParleyBridge;
  /** `SendWithToastDeps` окна (из `AppShell` через раскладку). */
  sendDeps: SendWithToastDeps;
  /** Провайдер сессии: по нему берутся модели и уровни для меню «модель · effort». */
  provider: string;
  /** Модель из карты (`WorkSession.model`); `null` — «Default», без флага. */
  storedModel: string | null;
  /** Уровень effort из карты (`WorkSession.effort`); `null` — «Default», без флага. */
  storedEffort: string | null;
}

/**
 * Баннер ждёт, пока условие держится столько подряд: `Notification` с `permission_prompt` приходит на
 * доли секунды раньше карточки `PermissionRequest`, и без паузы баннер мигал бы перед каждой карточкой.
 */
const BANNER_DELAY_MS = 300;

/** `true`, только когда `condition` держится `delayMs` подряд; пропажа условия снимает сразу. */
function useHeldFor(condition: boolean, delayMs: number): boolean {
  const [held, setHeld] = useState(false);
  useEffect(() => {
    if (!condition) {
      setHeld(false);
      return undefined;
    }
    const timer = setTimeout(() => setHeld(true), delayMs);
    return () => clearTimeout(timer);
  }, [condition, delayMs]);
  return condition && held;
}

const NO_ITEMS: readonly FeedItem[] = [];
const NO_DIVIDERS: readonly SwitchDivider[] = [];
const NO_ECHOES: readonly ChatPromptEcho[] = [];
const NO_PENDING: readonly PendingLetter[] = [];
const NO_LETTERS: readonly PendingLetterRow[] = [];
// Те же литералы, что `HUMAN` и `SYSTEM` в `core/work/types.ts`: из корня core рендерер берёт только типы.
const HUMAN = 'human';
const SYSTEM = 'system';
const NO_MODELS: readonly ModelOption[] = [];
const NO_PATHS: readonly string[] = [];

/** Подпись модели по каталогу провайдера; нет в каталоге или подпись пустая — сам id. */
function modelCaption(models: readonly ModelOption[], id: string): string {
  const label = models.find((option) => option.id === id)?.label;
  return label === undefined || label === '' ? id : label;
}

/**
 * Чем занята сессия для меню «модель · effort» — по тем же признакам хост ответит отказом (спека 5.7, 5.8): агент
 * работает сам или ждёт человека — `agent`; ход окончен, а держат фоновые задачи — `background`; иначе (`idle`,
 * `unseen`, активность ещё неизвестна) — `idle`.
 */
function occupation(activity: ActivityEntry['activity'] | undefined): 'idle' | 'agent' | 'background' {
  if (activity === undefined) return 'idle';
  if (activity.activity === 'blocked' || (activity.activity === 'working' && !activity.heldByBackground)) return 'agent';
  return activity.heldByBackground || activity.tasks.some((task) => task.background) ? 'background' : 'idle';
}

/**
 * Отказ смены модели или уровня. `conflict` с причиной `busy` — сессия занята (так отвечает хост: агент работает, держат
 * фоновые задачи, в поле терминала черновик, открыт ползунок, идёт другая смена); прочее — общий текст по коду.
 */
function choiceFailed(method: string, action: string, error: unknown): void {
  const { code, message, data } = decodeIpcError(error);
  console.warn(`[parley] ${method}`, message);
  const busy = code === 'conflict' && data?.['reason'] === HOST_ERROR_REASONS.busy;
  toast.error(busy ? S.chat.choice.sessionBusy : errorText(code, action));
}

function noteOf(feed: FeedEntry | null): string | null {
  if (feed?.status === 'error') return S.chat.feedUnavailable;
  if (feed === null || feed.status === 'loading') return S.chat.loading;
  return S.chat.empty;
}

export function ChatView(props: ChatViewProps): JSX.Element {
  const session = useWorksStore((state) => state.entries
    .find(entry => entry.projectPath === props.sessionRef.projectPath && entry.map.work.id === props.sessionRef.workId)
    ?.map.sessions.find(item => item.id === props.sessionRef.sessionId));
  return session !== undefined && Object.hasOwn(session, 'guest')
    ? <GuestView key={refKey(props.sessionRef)} session={session} {...props} />
    : <SessionChatView {...props} />;
}

function GuestView({ session, ...props }: ChatViewProps & { session: WorkSession }): JSX.Element {
  return useGuestWithoutPty(session) ? <GuestOwnerConversation {...props} /> : <GuestSessionChat {...props} />;
}

function GuestSessionChat(props: ChatViewProps): JSX.Element {
  return <SessionChatView {...props} guest={useGuestChat(props)} />;
}

function SessionChatView({ workKey, tab, sessionRef, visible, live, bridge, sendDeps, provider, storedModel, storedEffort, grokState, guest }: ChatViewProps & { guest?: GuestChat }): JSX.Element {
  const feed = useFeed(sessionRef);
  const chatFold = useUiStore((state) => state.ui.chatFold);
  const codex = provider === 'codex';
  const kimi = provider === 'kimi';
  const grok = provider === 'grok';
  // With the shared terminal the feed comes from the journal of the native TUI; an older host runs Grok through ACP.
  const grokShared = useHostFeature(GROK_SHARED_TERMINAL_FEATURE);
  const grokNative = grok && grokShared;
  const grokAcp = grok && !grokShared;
  const canReadGrokState = useHostSupports('grok.getState');
  const localGrokState = useGrokState(bridge, sessionRef, grokAcp && canReadGrokState && grokState === undefined);
  const grokControls = grokState ?? localGrokState;
  const providerInfo = useProvidersStore((state) => state.providers.find((item) => item.id === provider));
  const items = guest?.items ?? feed?.items ?? NO_ITEMS;
  const sent = useAssistantSent(bridge, sessionRef, useHostSupports('assistant.sent'));
  const viaIds = useMemo(() => viaAssistantIds(items, sent), [items, sent]);
  const activityEntry = useActivityStore((state) => activityFor(state.byRef, sessionRef));
  const activity = activityEntry?.activity;
  const blocked = activity?.activity === 'blocked';
  const metrics = useActivityStore((state) => activityFor(state.byRef, sessionRef)?.metrics ?? null);
  const session = useWorksStore((state) =>
    state.entries
      .find((item) => item.projectPath === sessionRef.projectPath && item.map.work.id === sessionRef.workId)
      ?.map.sessions.find((item) => item.id === sessionRef.sessionId),
  );
  const { readOnly: kimiReadOnly, shared: kimiShared } = useKimiControl(bridge, sessionRef, kimi, session?.kimiTerminal !== undefined, live);
  const grokSwitching = grokControls.state?.owner === 'switching';
  const grokReadOnly = grokAcp && (grokSwitching || (live && (grokControls.state === null || grokControls.state.sessionId === null)));
  const readOnly = kimiReadOnly || grokReadOnly;
  const compactionStatus = codex && !readOnly && session !== undefined && activityEntry?.terminalStatus?.state === 'compacting'
    ? terminalStatusLabel(session, activityEntry) : null;
  // Идёт ли ход — только по настоящей ленте: строки гостевого журнала на это не влияют.
  const liveItems = feed?.items ?? NO_ITEMS;
  const feedActive = turnActive(liveItems);
  // Shared Kimi activity can arrive before the feed, including turns without a new prompt row; so can that of Grok.
  const sharedTui = kimiShared || grokNative;
  const nativeWorking = sharedTui && activity?.activity === 'working' && !activity.heldByBackground;
  const nativeEnded = sharedTui && (activity?.activity === 'idle' || activity?.activity === 'unseen') && activity.turnEndedAt !== null;
  const active = live && (grokControls.state?.busy === true || nativeWorking || (feedActive && !nativeEnded));
  const kimiGenerationHost = useHostFeature(KIMI_PTY_GENERATION_FEATURE);
  const kimiWaitsForCard = kimi && (kimiGenerationHost || kimiShared);
  const sessionName = session === undefined ? null : sessionRowLabel(session.id, session.label);
  const activeCards = useMemo(() => pendingCards(items), [items]);
  const showPendingCards = live && !readOnly && activeCards.length > 0;
  const transcript = useMemo(() => {
    if (!showPendingCards) return items;
    const pinned = new Set(activeCards.map(card => card.id));
    return items.filter(item => !pinned.has(item.id));
  }, [items, activeCards, showPendingCards]);
  const waiting = blocked && activeCards.length === 0;
  // Панель вопроса терминала: когда хост умеет читать экран; вопрос старта (доверие папке, вход) её тоже показывает.
  const canReadScreen = useHostSupports('pty.screenText');
  const need = useActivityStore((state) => activityFor(state.byRef, sessionRef)?.activity.need ?? null);
  // Общая нужда blocked приходит раньше классификации вопроса и метаданных провайдера. У Qwen
  // экран автоматически открывается лишь для старта, входа и лимита; вопрос молча ждёт карточку, вкладка Terminal доступна.
  const qwenWaitsForCard = canReadScreen && (provider === 'qwen' || providerInfo?.family === 'qwen' ||
    (isCustomProviderId(provider) && providerInfo?.family == null)) &&
    need?.kind !== 'startup' && need?.kind !== 'sign-in' && need?.kind !== 'limit';
  const startupWait = (kimiShared || (!kimiWaitsForCard && canReadScreen)) && need?.kind === 'startup' && activeCards.length === 0;
  // The native Grok TUI has written no journal yet (the folder trust question, a first start): only its screen says why.
  const activityLoaded = useActivityStore((state) => state.loaded);
  const grokStarting = grokNative && live && activityLoaded && (activity?.lastEventAt ?? null) === null;
  // A card of the native Grok TUI takes one key: while the host cannot confirm its menu, it is answered in the terminal.
  const cardsInTerminal = grokNative && feed?.decisions === 'terminal';
  const showBanner = useHeldFor((waiting || startupWait || grokStarting || (cardsInTerminal && activeCards.length > 0)) &&
    !qwenWaitsForCard, BANNER_DELAY_MS);
  const canSwitch = useHostSupports('sessions.switchAgent');
  const providerMissing = useProviderMissing(provider);
  const providerList = useProvidersStore((state) => state.providers);
  const providerLabel = useCallback((id: string): string => providerName(id, providerList.find((item) => item.id === id)?.label ?? ''), [providerList]);
  const switchKind = guest === undefined && canSwitch && session !== undefined ? switchBannerKind(session, providerMissing) : null;
  const boundary = JSON.stringify([
    feed?.conversation?.provider, feed?.conversation?.providerSessionId, feed?.conversation?.agentRevision,
    provider, session?.providerSessionId, session?.agentRevision, session?.previousAgents?.at(-1)?.endedAt,
  ]);
  const previous = useConversationHistory(bridge, sessionRef, visible, boundary);
  const noteArchive = guest?.noteArchive;
  useEffect(() => { noteArchive?.(previous.sections.flatMap(section => section.page ?? [])); }, [noteArchive, previous.sections]);
  const { dividers, boundarySwitch } = useMemo(() => {
    if (session === undefined) return { dividers: NO_DIVIDERS, boundarySwitch: undefined };
    const switches = switchDividers(session, providerLabel);
    const latest = previous.segments.at(-1);
    const lastSwitch = session.previousAgents?.at(-1);
    // A represented switch no longer belongs among the live rows, except as the live boundary itself.
    return {
      dividers: switches.filter((divider, i) => !previous.segments.some(
        segment => segment.endedAt === divider.at && segment.provider === session.previousAgents?.[i]?.provider,
      )),
      boundarySwitch: latest?.endedAt === lastSwitch?.endedAt && latest?.provider === lastSwitch?.provider ? switches.at(-1) : undefined,
    };
  }, [session, providerLabel, previous.segments]);
  const canSetMode = useHostSupports('sessions.setMode');
  const canInterrupt = useHostSupports('feed.interrupt');
  const canInterruptGrok = useHostSupports('grok.interrupt');
  const canSetModel = useHostSupports('sessions.setModel');
  const canSetEffort = useHostSupports('sessions.setEffort');
  const canReadKimiConfig = useHostSupports('kimi.getState');
  const canSetKimiConfig = useHostSupports('kimi.setConfig');
  const [modeBusy, setModeBusy] = useState(false);
  const [choiceBusy, setChoiceBusy] = useState(false);
  // Текст ожидания без известной нужды: у Qwen и OpenCode свой (одобрения идут в терминале), у прочих общий.
  const waitingText = grokNative ? S.chat.grok.waiting : providerInfo?.family === 'qwen' ? S.chat.waitingBanner.qwenApproval : providerInfo?.family === 'opencode' ? S.chat.waitingBanner.opencodeApproval : S.chat.waitingBanner.text;
  const models = providerInfo?.models ?? NO_MODELS;
  // Уровни модели из карты — тот же список, по которому хост проверит выбор; модели в карте нет — уровни «Default».
  const efforts = effortChoices(providerInfo, storedModel);
  // Подпись модели: что CLI запустил на деле (лента), иначе выбор из карты подписью каталога.
  const knownModel = currentModel(items) ?? (storedModel === null ? null : modelCaption(models, storedModel));
  const modelLabel = kimi || grok ? null : knownModel;
  const liveBoundary = previous.segments.length === 0 ? undefined : boundarySwitch ?? {
    current: true as const,
    text: [S.chat.previous.current, providerLabel(provider), knownModel].filter(Boolean).join(' · '),
  };
  const occupied = useActivityStore((state) => occupation(activityFor(state.byRef, sessionRef)?.activity));
  const busyReason = occupied === 'agent' ? S.chat.choice.agentWorking : occupied === 'background' ? S.chat.choice.backgroundTasks : null;
  const kimiDisabled = canSetKimiConfig ? (active ? S.chat.choice.agentWorking : busyReason) : S.chat.kimi.readOnly;
  // Модель неживой сессии меняется только в карте (хост ответит `restarted: false`), уровень — только у живой: его ставит
  // ползунок самого CLI.
  const modelDisabled = live ? busyReason : null;
  const effortDisabled = live ? busyReason : S.chat.choice.notLive;
  const showChoice = guest === undefined && !codex && !kimi && !grok && canSetModel && canSetEffort && (models.length > 0 || efforts !== null);
  // Карточка неживой сессии — то же правило, что у `TerminalSurface`.
  const showCard = useWorksStore((state) => {
    const entry = state.entries.find((item) => item.projectPath === sessionRef.projectPath && item.map.work.id === sessionRef.workId);
    const lifecycle = entry?.map.sessions.find((item) => item.id === sessionRef.sessionId)?.lifecycle;
    return lifecycle === 'sleeping' || lifecycle === 'closed' || lifecycle === 'pending';
  });

  const sessionKey = refKey(sessionRef);
  const entry = useWorksStore((state) => state.entries.find((item) => item.projectPath === sessionRef.projectPath && item.map.work.id === sessionRef.workId));
  const capabilities = useCapabilitiesStore((state) => state.byProject[sessionRef.projectPath]?.capabilities ?? null);
  useEffect(() => {
    useCapabilitiesStore.getState().load(bridge, sessionRef.projectPath, provider);
  }, [bridge, sessionRef.projectPath, provider]);
  // Файлы подсказок — корень сессии, как у «Файлов»: рабочая копия (worktree), иначе проект.
  const filesRoot = useMemo<FileRoot | null>(
    () => (entry === undefined ? null : { workKey, spec: defaultRoot(entry, sessionRef.sessionId) }),
    [entry, workKey, sessionRef.sessionId],
  );
  const listDir = useCallback(
    (dir: string) => (filesRoot === null ? Promise.resolve([]) : bridge.files.list(filesRoot, dir)),
    [bridge, filesRoot],
  );
  const suggestionSource = useMemo<SuggestionSource>(() => ({ capabilities, listDir }), [capabilities, listDir]);
  const [dropping, setDropping] = useState(false);
  const draft = useChatUiStore((state) => state.drafts[sessionKey] ?? '');
  const attachments = useChatUiStore((state) => state.attachments[sessionKey] ?? NO_PATHS);
  const echoes = useChatUiStore((state) => state.promptEchoes[sessionKey] ?? NO_ECHOES);
  const outboxItems = useOutboxItems(chatOutbox, sessionKey);
  const flyingId = useOutboxFlying(chatOutbox, sessionKey);
  const retryingId = useOutboxRetrying(chatOutbox, sessionKey);
  const { queued, localPromptIds, outbox } = useMemo(() => {
    const queued: QueuedPrompt[] = [];
    const localPromptIds = new Map<string, string>();
    const sentIds = new Set<string>();
    for (const echo of echoes) {
      if (echo.state === 'sending') continue;
      sentIds.add(echo.id);
      if (echo.state === 'confirmed') {
        // A confirmed prompt keeps its local bubble's React key.
        if (!localPromptIds.has(echo.promptId)) localPromptIds.set(echo.promptId, echo.id);
      } else if (echo.state !== 'evicted') {
        queued.push({
          id: echo.id,
          text: echo.text,
          state: echo.batchProvider === 'kimi' && echo.state !== 'local' ? 'awaiting-kimi' : echo.state,
          ...(echo.state === 'local' ? { placement: { afterId: echo.afterId, since: echo.since, attemptedAt: echo.attemptedAt } } : {}),
        });
      }
    }
    // Лента может подтвердить промпт раньше ответа на pty.send. Не показываем вторую строку из очереди.
    const outbox = outboxItems.filter((item) => !sentIds.has(item.id)).map((item) => ({
      id: item.id, text: item.payload.text, failed: item.status === 'failed', flying: item.id === flyingId, retrying: item.id === retryingId,
    }));
    return { queued, localPromptIds, outbox };
  }, [echoes, outboxItems, flyingId, retryingId]);
  // Письма, которые сессия ещё не забрала, — серыми за очередью окна. Причина та же, что в строке доставки комнаты, а пока
  // сжатие ждёт или идёт — сжатие: будильник тогда пишет просто `busy`.
  const letters = useMemo(() => {
    const pending = metrics?.pendingLetters ?? NO_PENDING;
    if (pending.length === 0) return NO_LETTERS;
    const compacting = metrics?.compaction === 'pending' || metrics?.compaction === 'running';
    const reason = compacting ? S.chat.letter.compacting : mailWaitText(metrics?.mailWaiting ?? null, need, Date.now());
    const sender = (from: string): string => {
      if (from === HUMAN) return S.chat.letter.you;
      if (from === SYSTEM) return S.participants.system;
      const author = entry?.map.sessions.find((item) => item.id === from);
      return author === undefined ? from : sessionRowLabel(author.id, author.label);
    };
    return pending.map((letter) => ({
      id: letter.id,
      from: sender(letter.from),
      room: letter.roomId === null ? null : (entry?.map.rooms.find((room) => room.id === letter.roomId)?.title ?? null),
      text: letter.text,
      reason,
    }));
  }, [metrics, need, entry]);
  const ownHistory = useMemo(
    () => promptHistory(items, [...queued.map((entry) => entry.text), ...outbox.map((item) => item.text)]),
    [items, queued, outbox],
  );
  const guestHistory = useMemo(() => (guest === undefined ? null : promptHistory(guest.historyItems, guest.historyPending)),
    [guest?.historyItems, guest?.historyPending]);
  const history = guestHistory ?? ownHistory;
  // Новый массив на каждый рендер пересчитывал бы строки ленты.
  const shownDividers = useMemo(() => (guest === undefined ? dividers : [...dividers, ...guest.dividers]), [dividers, guest?.dividers]);
  // Просьба показать карточку агента — только про эту сессию (бейдж в сайдбаре и комнате, тулбар); исполняет лента.
  const reveal = useChatUiStore((state) => (state.reveal?.sessionKey === sessionKey ? state.reveal : null));
  const clearReveal = useChatUiStore((state) => state.clearReveal);
  // Поиск ⌘F по ленте (`ChatFindBar`): открыта ли полоса — в сторе (⌘F и палитра ставят её снаружи), запрос и цель — здесь.
  // Подсветка общая на окно, а ChatView скрытой вкладки живёт дальше: красит только видимая, скрытая лента `find` не получает.
  const findOpen = useChatUiStore((state) => state.find[sessionKey]?.open === true);
  const findFocusNonce = useChatUiStore((state) => state.find[sessionKey]?.focusNonce ?? 0);
  const [findView, setFindView] = useState<FindView | null>(null);
  const setFindQuery = useCallback((query: string): void => useChatUiStore.getState().setFindQuery(sessionKey, query), [sessionKey]);
  const closeFind = useCallback((): void => {
    useChatUiStore.getState().closeFind(sessionKey);
    setFindView(null);
    focusComposer();
  }, [sessionKey]);
  const agents = runningAgents(items);
  useEffect(() => {
    useUiStore.getState().setSessionVisible(sessionKey, visible);
  }, [sessionKey, visible]);
  useEffect(() => () => useUiStore.getState().setSessionVisible(sessionKey, false), [sessionKey]);

  // Цитата Reply (`reply.ts`) — своя у сессии вида: другая сессия во вкладке её не видит.
  const [replyTo, setReplyTo] = useState<{ sessionKey: string; quote: string } | null>(null);
  const quote = replyTo?.sessionKey === sessionKey ? replyTo.quote : null;

  // Поле и вложения очищаются сразу; сообщение — в очередь окна (`chat-outbox.ts`): серым сразу, уходит строго по одному.
  const submit = (typed: string, paths: readonly string[]): void => {
    if (readOnly) return;
    const { setDraft, setAttachments } = useChatUiStore.getState();
    // Гостевому журналу вложения уходят файлами, а не путями в тексте.
    const composed = guest !== undefined ? typed : codex ? composeRoomMessage(typed, paths) : composePrompt(typed, paths);
    // Слэш-команду CLI узнаёт только в начале строки: цитата перед ней сломала бы её — команда уходит как есть, плашка ждёт.
    const quoting = quote !== null && !isSlashCommand(typed);
    const text = quoting ? withQuote(quote, composed) : composed;
    if (guest !== undefined && !guest.submit(text, paths)) return;
    setDraft(sessionKey, '');
    if (paths.length > 0) setAttachments(sessionKey, []);
    if (quoting) setReplyTo(null);
    if (guest === undefined) chatOutbox.enqueue(sessionKey, { ref: sessionRef, text, deps: sendDeps, requestedAt: Date.now() });
    // Карточка доски, лежавшая в поле черновиком, уходит в работу, если её номер остался в тексте.
    void claimCardDraft(bridge, sessionKey, text, { projectPath: sessionRef.projectPath, workId: sessionRef.workId, sessionId: sessionRef.sessionId });
  };

  const setMode = (mode: ModeChoice): void => {
    if (modeBusy || !live || mode === feed?.mode) return;
    setModeBusy(true);
    bridge
      .call('sessions.setMode', { ref: sessionRef, mode })
      .then((result) => {
        if (!result.verified) toast(S.chat.mode.openTerminal);
      })
      .catch((error: unknown) => {
        const { code, message } = decodeIpcError(error);
        console.warn('[parley] sessions.setMode', message);
        toast.error(errorText(code, S.errors.actions.switchMode));
      })
      .finally(() => setModeBusy(false));
  };

  // Модель: хост пишет её в карту и, если сессия живая, перезапускает её через resume с флагами из карты (спека 5.8).
  const selectModel = (id: string): void => {
    if (choiceBusy || modelDisabled !== null || id === storedModel) return;
    setChoiceBusy(true);
    bridge
      .call('sessions.setModel', { ref: sessionRef, model: id })
      .then((result) => {
        // Уровня из карты у новой модели нет — хост вернул «Default»; человек выбирал уровень сам и должен об этом узнать.
        if (storedEffort !== null && result.effort === null) {
          const level = efforts?.find((option) => option.id === storedEffort)?.label ?? storedEffort;
          toast(S.chat.choice.effortReset(modelCaption(models, id), level));
        }
      })
      .catch((error: unknown) => choiceFailed('sessions.setModel', S.errors.actions.switchModel, error))
      .finally(() => setChoiceBusy(false));
  };

  // Уровень: хост ставит его ползунком `/effort` с клавишей `s` — «только для этой сессии» — и сверяет подвал (спека 5.7).
  const selectEffort = (id: string): void => {
    if (choiceBusy || effortDisabled !== null || id === storedEffort) return;
    setChoiceBusy(true);
    bridge
      .call('sessions.setEffort', { ref: sessionRef, effort: id })
      .then((result) => {
        if (!result.verified) toast(S.chat.choice.openTerminal);
      })
      .catch((error: unknown) => choiceFailed('sessions.setEffort', S.errors.actions.switchEffort, error))
      .finally(() => setChoiceBusy(false));
  };

  // Скриншот из буфера → drops/ (main) → путь; отказы — теми же тостами, что у терминала.
  const pasteImage = useCallback((): Promise<string | null> => pasteClipboardImage(bridge), [bridge]);
  // Codex читает вложение инструментом по пути; контейнер исходного приложения может быть недоступен CLI.
  const importImages = useCallback(async (paths: string[]): Promise<string[]> => {
    if (!codex) return paths;
    const saved: string[] = [];
    for (const path of paths) {
      try {
        saved.push(isImagePath(path) ? await bridge.app.importDropImage(path) : path);
      } catch (error) {
        const { code, message } = decodeIpcError(error);
        console.warn('[parley] importDropImage', message);
        toast.error(code === 'drops:too-large' ? S.terminal.imageTooLarge : S.terminal.imageImportFailed);
      }
    }
    return saved;
  }, [bridge, codex]);
  const pickFiles = useCallback(async (): Promise<string[]> => {
    try {
      return await importImages(await bridge.app.chooseFiles());
    } catch (error) {
      console.warn('[parley] chooseFiles', decodeIpcError(error).message);
      return [];
    }
  }, [bridge, importImages]);

  // Файлы из Finder на весь вид: подсветка, затем пути вложениями над полем ввода.
  const onDragOver = (event: DragEvent<HTMLDivElement>): void => {
    if (!dragHasFiles(event.dataTransfer)) return;
    event.preventDefault();
    event.dataTransfer.dropEffect = 'copy';
    setDropping(true);
  };
  const onDragLeave = (event: DragEvent<HTMLDivElement>): void => {
    if (!event.currentTarget.contains(event.relatedTarget as Node | null)) setDropping(false);
  };
  const onDrop = (event: DragEvent<HTMLDivElement>): void => {
    setDropping(false);
    if (!dragHasFiles(event.dataTransfer)) return;
    event.preventDefault();
    // Пустой путь — у `File` нет места на диске (синтетический): пропускаем.
    const paths = Array.from(event.dataTransfer.files)
      .map((file) => bridge.app.pathForFile(file))
      .filter((path) => path !== '');
    const attach = (saved: string[]): void => {
      const state = useChatUiStore.getState();
      state.setAttachments(sessionKey, addAttachments(state.attachments[sessionKey] ?? [], saved));
    };
    if (codex) void importImages(paths).then(attach);
    else attach(paths);
  };

  // Агент работает, а видимого признака в ленте нет: последний элемент не пишущийся текст и нет карточки.
  const lastItem = liveItems.at(-1);
  const showWorking = !readOnly && active && !(sharedTui && blocked) &&
    !(lastItem?.kind === 'text' && lastItem.streaming) && activeCards.length === 0;
  const turnStart = (feedActive ? liveItems.findLast((item) => item.kind === 'prompt')?.at : undefined) ??
    (nativeWorking ? activity?.lastEventAt ?? null : null);

  // Stop — метод хоста: он шлёт Esc и сам закрывает ход, который CLI бросил без записи (ответа ещё не было),
  // стирая возвращённый в поле терминала текст промпта. Хост без метода — прежний Esc в терминал.
  const stop = (): void => {
    if (grokAcp) {
      if (canInterruptGrok && grokControls.state?.owner === 'chat') {
        void bridge.call('grok.interrupt', { ref: sessionRef, generation: grokControls.state.generation }).catch((error: unknown) => {
          console.warn('[parley] grok.interrupt', decodeIpcError(error).message);
        });
      }
      return;
    }
    if (!canInterrupt) {
      bridge.notify('pty.input', { ref: sessionRef, data: '\x1b' });
      return;
    }
    bridge.call('feed.interrupt', { ref: sessionRef }).catch((error: unknown) => {
      console.warn('[parley] feed.interrupt', decodeIpcError(error).message);
    });
  };
  // К первой работающей карточке; у только что созданной (`SubagentStart` ещё не пришёл) `agentId` нет — прокручивать не к чему.
  const showAgent = (): void => {
    const agentId = agents.map((agent) => agent.agentId).find((id): id is string => id !== null) ?? null;
    openAgentsPanel(sessionRef, agentId);
  };
  const hooksHintDismissed = useChatUiStore((state) => state.hooksHintDismissed[sessionKey] === true);
  // Хуки Parley Codex одобряет сам человек только в режиме «Ask in Parley»; в `auto` и `terminal` их нет вовсе.
  const hooksWanted = useHostConfigStore((state) => state.config?.codexWriteApprovals === 'parley');
  const showHooksHint = codex && hooksWanted && feed?.decisions === 'terminal' && !hooksHintDismissed;
  const trustCard = useConsentsStore((state) => trustCardFor(state.cards, sessionRef.projectPath, session?.lifecycle, provider));
  const showTerminal = (): void => {
    useLayoutStore.getState().apply(workKey, (layout) => updateTab(layout, tab.id, { view: 'terminal' }));
  };
  const env = useMemo<ChatEnv>(
    () => ({
      bridge,
      sessionRef,
      provider,
      workKey,
      tabId: tab.id,
      readOnly,
      ...(grokNative ? { keysOnly: true, cardsInTerminal } : {}),
      ...(readOnly ? {} : {
        // У гостевой сессии Send again даёт сам промпт (`promptGuests`): в PTY отсюда ничего не уходит.
        ...(guest !== undefined ? {} : { resend: (text: string) => {
          chatOutbox.enqueue(sessionKey, { ref: sessionRef, text, deps: sendDeps, requestedAt: Date.now() });
        } }),
        reply: (text: string) => setReplyTo({ sessionKey, quote: text }),
      }),
    }),
    [bridge, sessionKey, provider, workKey, tab.id, sendDeps, readOnly, grokNative, cardsInTerminal, guest === undefined],
  );

  // Лента — цель броска карточки доски (письмо сессии); нативный drop файлов выше не затронут.
  const { setNodeRef: setFeedRef, over: cardOver } = useFeedDropTarget(workKey, { sessionId: sessionRef.sessionId });
  return (
    <ChatEnvContext.Provider value={env}>
      <div
        ref={setFeedRef}
        data-testid="chat-view" data-chat-feed-root=""
        {...(dropping ? { 'data-dropping': '' } : {})}
        onDragOver={onDragOver}
        onDragLeave={onDragLeave}
        onDrop={onDrop}
        className={cn('flex h-full min-h-0 w-full min-w-0 flex-col', (dropping || cardOver) && 'ring-2 ring-inset ring-ring')}
      >
        <ChatToolbar
          workKey={workKey}
          tabId={tab.id}
          view="chat"
          compactingInComposer={compactionStatus !== null}
          available
          provider={provider}
          processes={{ bridge, sessionRef, active: visible && live }}
          metrics={metrics}
          contextChip={
            metrics === null || session === undefined || sessionName === null ? undefined : (
              <ContextChip
                bridge={bridge}
                sessionRef={sessionRef}
                provider={session.provider}
                label={sessionName}
                running={session.lifecycle === 'active'}
                context={metrics.context}
                compaction={metrics.compaction}
                defaultInstructions={fitDefaultInstructions(S.context.sessionDefault, sessionName)}
                compactable={guest === undefined}
                testId="chat-context-chip"
              />
            )
          }
          model={codex && modelLabel !== null && storedEffort !== null ? `${modelLabel} · ${storedEffort}` : modelLabel}
          sessionConfig={guest !== undefined ? undefined : kimi && !kimiReadOnly && live && canReadKimiConfig && (!kimiShared || canSetKimiConfig) ? (
            <KimiConfigMenu key={sessionKey} bridge={bridge} sessionRef={sessionRef}
              disabledReason={kimiDisabled} />
          ) : grokControls.state?.owner === 'chat' && grokControls.state.sessionId !== null ? (
            <GrokConfigMenu state={grokControls.state} busy={active || grokControls.changing || grokSwitching} change={grokControls.change} />
          ) : undefined}
          {...(codex && feed?.mode != null ? { modeLabelText: modeLabel(feed.mode) } : {})}
          {...(guest === undefined && canSetMode && !codex && !kimi && !grok ? { modeMenu: { mode: feed?.mode ?? null, busy: modeBusy || !live, onSelect: setMode } } : {})}
          {...(showChoice
            ? {
                choiceMenu: {
                  models,
                  model: storedModel,
                  modelLabel: modelLabel ?? S.chat.choice.default,
                  efforts,
                  effort: storedEffort,
                  modelDisabled,
                  effortDisabled,
                  busy: choiceBusy,
                  onSelectModel: selectModel,
                  onSelectEffort: selectEffort,
                },
              }
            : {})}
          {...(agents.length > 0 ? { agents: { running: agents.length, onShow: showAgent } } : {})}
        />
        {guest?.header}
        <ImagePreviewHost bridge={bridge} sessionKey={sessionKey} visible={visible}>
          <FeedList
            items={transcript}
            dividers={shownDividers}
            {...(guest === undefined ? {} : { promptGuests: guest.promptGuests, archivedPrompt: guest.archivedPrompt })}
            {...(liveBoundary === undefined ? {} : { liveBoundary })}
            history={previous}
            providerLabel={providerLabel}
            viaIds={viaIds}
            queued={guest?.queued ?? queued}
            outbox={guest?.outbox ?? outbox}
            localPromptIds={localPromptIds}
            {...(readOnly ? {} : guest !== undefined ? { onRetryOutbox: guest.retry } : {
              onRetryOutbox: (id: string) => chatOutbox.retry(sessionKey, id, { requestedAt: Date.now() }),
              // The host never types into a running turn of a native Grok TUI.
              ...(grokNative ? {} : { onSendNowOutbox: (id: string) => chatOutbox.prioritize(sessionKey, id, { now: true }) }),
            })}
            onRemoveOutbox={(id) => guest === undefined ? chatOutbox.remove(sessionKey, id) : guest.remove(id)}
            letters={letters}
            note={showPendingCards && feed?.status === 'ready' ? null : noteOf(feed)}
            {...(feed?.status === 'error' ? { onRetry: () => useFeedStore.getState().retry(sessionRef) } : {})}
            {...(showWorking ? { working: { since: turnStart } } : {})}
            {...(reveal === null ? {} : { reveal, onRevealed: clearReveal })}
            fold={chatFold}
            {...(findOpen && visible && findView !== null ? { find: findView } : {})}
          >
            {findOpen ? <ChatFindBar items={items} focusNonce={findFocusNonce} onChange={setFindView} initialQuery={useChatUiStore.getState().find[sessionKey]?.query ?? ''} onQueryChange={setFindQuery} onClose={closeFind} /> : null}
          </FeedList>
        </ImagePreviewHost>
        {showCard && !kimiReadOnly ? <NotRunningCard sessionRef={sessionRef} onResume={() => resumeSession(bridge, sessionRef)} /> : null}
        {switchKind !== null && session !== undefined ? <SwitchBanner session={session} kind={switchKind} sessionRef={sessionRef} label={providerLabel} /> : null}
        {!readOnly && !grokAcp && showBanner && kimiWaitsForCard ? (
          <WaitingBanner workKey={workKey} tabId={tab.id} text={S.chat.kimi.waitingForRequest} showTerminal={kimiShared} />
        ) : !readOnly && !grokAcp && showBanner && canReadScreen ? (
          <TerminalPromptPanel
            workKey={workKey}
            tabId={tab.id}
            sessionRef={sessionRef}
            bridge={bridge}
            title={need === null ? waitingText : needReason(need, new Date(), providerName(provider, providerInfo?.label ?? ''))}
            active={visible}
          />
        ) : !readOnly && !grokAcp && showBanner ? (
          <WaitingBanner workKey={workKey} tabId={tab.id} {...(grokNative || providerInfo?.family === 'qwen' || providerInfo?.family === 'opencode' ? { text: waitingText } : {})} />
        ) : null}
        {trustCard === undefined ? null : <WaitingForTrust cardId={trustCard.id} testId="chat-waiting-for-trust" className="mx-3 mb-2" />}
        {showHooksHint ? (
          <div data-testid="codex-hooks-hint" className="mx-3 mb-2 flex min-w-0 items-center gap-2 rounded-lg bg-foreground/5 px-3 py-2 text-xs">
            <span className="min-w-0 flex-1 [overflow-wrap:anywhere]">{S.chat.codexHooksHint}</span>
            <Button type="button" size="xs" variant="ghost" className="shrink-0" onClick={showTerminal}>
              {S.chat.openTerminal}
            </Button>
            <Button type="button" size="xs" variant="ghost" className="shrink-0" onClick={() => useChatUiStore.getState().dismissHooksHint(sessionKey)}>
              {S.chat.gotIt}
            </Button>
          </div>
        ) : null}
        {quote === null || readOnly ? null : <ReplyPlate quote={quote} onRemove={() => setReplyTo(null)} />}
        {session?.shared !== true ? null : (
          <button type="button" data-testid="chat-shared-note" onClick={() => openShare(sessionRef)}
            className="mx-3 mb-2 flex min-w-0 shrink-0 items-center gap-2 rounded-lg bg-foreground/5 px-3 py-1.5 text-left text-xs text-muted-foreground hover:text-foreground">
            <Share2 className="size-3.5 shrink-0" aria-hidden="true" />
            <span className="min-w-0 [overflow-wrap:anywhere]">{S.share.audience}</span>
          </button>
        )}
        {showPendingCards ? (
          <div data-testid="chat-pending-cards" className="mx-3 mb-2 flex max-h-[45%] min-h-0 shrink-0 flex-col gap-2 overflow-y-auto overscroll-contain">
            {activeCards.map(card => (
              <div key={card.id} data-pending-card="" data-feed-id={card.id}>
                <CardItem item={card} />
              </div>
            ))}
          </div>
        ) : null}
        {compactionStatus === null ? null : (
          <div role="status" className="mx-3 mb-2 flex min-w-0 shrink-0 items-center gap-2 px-3 text-xs text-muted-foreground">
            <AgentWorkingSpinner className="size-3 shrink-0" />
            <span className="min-w-0 [overflow-wrap:anywhere]">{compactionStatus}</span>
          </div>
        )}
        {readOnly ? (
          <div className="mx-3 mb-3 flex items-center justify-between gap-2 rounded-lg bg-foreground/5 px-3 py-2 text-sm">
            <span role="status">{grokReadOnly ? (grokSwitching ? S.chat.grok.switching : S.chat.grok.starting) : S.chat.kimiNative.readOnly}</span>
            {kimiReadOnly ? (
              <Button type="button" size="sm" variant="outline" onClick={showTerminal}>{S.chat.openTerminal}</Button>
            ) : null}
          </div>
        ) : <>
        <Composer
          {...(guest === undefined ? {} : { note: <p data-testid="guest-chat-audience" role="status" className="m-0 text-xs text-muted-foreground">{guest.audience}</p> })}
          history={history}
          source={suggestionSource}
          // Раунд гостевого чата приходит агенту JSON-ом: слэш-команда в нём не сработает.
          slashCommands={guest === undefined && !codex && !grok}
          codex={codex}
          qwen={providerInfo?.family === 'qwen'}
          opencode={providerInfo?.family === 'opencode'}
          kimi={kimi}
          grok={grok}
          onPickFiles={pickFiles}
          onPasteImage={pasteImage}
          dictationId={`chat:${sessionKey}`}
          dropSession={sessionRef}
          bridge={bridge}
          busy={active || outboxItems.length > 0 || guest?.busy === true}
          visible={visible}
          text={draft}
          onTextChange={(text) => useChatUiStore.getState().setDraft(sessionKey, text)}
          attachments={attachments}
          onAttachmentsChange={(next) => useChatUiStore.getState().setAttachments(sessionKey, next)}
          onSubmit={submit}
          {...(active && (grokAcp ? canInterruptGrok : guest === undefined && !sharedTui ? true : canInterrupt) ? { onStop: stop } : {})}
        />
        </>}
      </div>
    </ChatEnvContext.Provider>
  );
}
