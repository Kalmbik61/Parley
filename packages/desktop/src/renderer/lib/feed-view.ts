/**
 * Вид вкладки сессии — «Chat» или терминал (план 2026-10-01, решение 6). Вид «Chat» доступен сессии,
 * когда у хоста есть лента (`feed.snapshot` в `hello.methods`), сессия — семейства Claude Code и её версия из
 * `providers.list` не ниже `FEED_MIN_VERSION`. Версия неизвестна (`null`: проба версий выключена или
 * сбоила) — вид недоступен: хост без версии HTTP-хуков ленты не пишет, и чат был бы пуст. Codex — вид
 * доступен, когда хост объявил признак `feed-codex` и версия не ниже `CODEX_FEED_MIN_VERSION` (лента
 * из журнала, спека 2026-10-07, 5.4). Старый `claude` — терминал. Без поля `view` у вкладки — умолчание по доступности; явный выбор
 * человека побеждает, только пока вид доступен.
 *
 * Третье состояние — «неизвестно» (`null`): хост ленту знает, сессия — Claude Code, но первый ответ
 * `providers.list` ещё не пришёл. Тогда вид не выбирается вовсе — ни поверхности терминала, ни подписки
 * на ленту, — иначе вкладка мигнула бы одним видом и перескочила в другой (лишний `pty.attach`).
 */

import { useMemo } from 'react';
import { useShallow } from 'zustand/react/shallow';
import type { WorkSession } from '@parley/core';
import { CODEX_FEED_MIN_VERSION, FEED_CODEX_FEATURE, FEED_MIN_VERSION, FEED_OPENCODE_FEATURE, FEED_QWEN_FEATURE, GROK_CHAT_FEATURE, GROK_SHARED_TERMINAL_FEATURE, KIMI_SHARED_TERMINAL_FEATURE, OPENCODE_FEED_MIN_VERSION, QWEN_FEED_MIN_VERSION, isCustomProviderId, refKey, type SessionRef } from '@parley/protocol';
import type { TabSpec, TerminalView } from '../../shared/layout-types.js';
import { useActivityStore, type ActivityEntry } from '../store/activity.js';
import { useHostStore } from '../store/host.js';
import { useProvidersStore } from '../store/providers.js';
import { hostFeatures, hostMethods, semver } from './capabilities.js';

export interface FeedAvailabilityInput {
  hostMethods: ReadonlySet<string>;
  /** Признаки хоста (`hello.features`); нет — хост до ленты Codex. */
  features?: ReadonlySet<string>;
  /** `WorkSession.provider`: встроенный или свой провайдер. */
  provider: string;
  /** Семейство текущей записи; нет поля у старого хоста — Claude только по id. */
  family?: 'claude' | 'codex' | 'qwen' | 'opencode' | 'grok' | null | undefined;
  /** Версия CLI провайдера из `providers.list`; `null` — неизвестна. */
  version: string | null;
}

/** Версия не ниже порога; не `x.y.z` — нет (хост такой версии хуков ленты тоже не пишет). */
function atLeast(version: string, min: string): boolean {
  const have = semver(version);
  const need = semver(min);
  if (have === null || need === null) return false;
  const at = have.findIndex((part, index) => part !== need[index]);
  return at === -1 || have[at]! > need[at]!;
}

export type FeedUnavailableReason = 'host-unsupported' | 'provider-unsupported' | 'unknown-version' | 'old-version';

export function feedUnavailableReason({ hostMethods: methods, features, provider, family, version }: FeedAvailabilityInput): FeedUnavailableReason | null {
  if (!methods.has('feed.snapshot')) return 'host-unsupported';
  // Grok: the journal of the shared terminal, or the ACP runtime of an older host.
  if (provider === 'grok') return features?.has(GROK_SHARED_TERMINAL_FEATURE) || features?.has(GROK_CHAT_FEATURE) ? null : 'host-unsupported';
  if (provider === 'kimi') return features?.has(KIMI_SHARED_TERMINAL_FEATURE) || methods.has('kimi.getState') ? null : 'host-unsupported';
  if (provider === 'codex') {
    if (!features?.has(FEED_CODEX_FEATURE)) return 'host-unsupported';
  } else if (family === 'qwen') {
    // Qwen Code: the feed is built from its transcript; a host without the feature has no qwen branch.
    if (!features?.has(FEED_QWEN_FEATURE)) return 'host-unsupported';
  } else if (family === 'opencode') {
    // OpenCode: the feed is built from the messages API of the session's server; a host without the feature has no opencode branch.
    if (!features?.has(FEED_OPENCODE_FEATURE)) return 'host-unsupported';
  } else if (family !== 'claude' && !(family === undefined && provider === 'claude')) return 'provider-unsupported';
  if (version === null || semver(version) === null) return 'unknown-version';
  const min = provider === 'codex' ? CODEX_FEED_MIN_VERSION : family === 'qwen' ? QWEN_FEED_MIN_VERSION : family === 'opencode' ? OPENCODE_FEED_MIN_VERSION : FEED_MIN_VERSION;
  return atLeast(version, min) ? null : 'old-version';
}

export function feedAvailable(input: FeedAvailabilityInput): boolean {
  return feedUnavailableReason(input) === null;
}

export function useFeedUnavailableReason(provider: string): FeedUnavailableReason | null {
  const info = useProvidersStore(state => state.providers.find(entry => entry.id === provider));
  const status = useHostStore(state => state.status);
  return feedUnavailableReason({ hostMethods: hostMethods(status), features: hostFeatures(status), provider, family: info?.family, version: info?.version ?? null });
}

/**
 * Доступность с третьим состоянием: Claude/GLM/Codex и свои провайдеры ждут первый снимок провайдеров.
 * Старый хост без family разрешает Chat только id claude. Хост без ленты не ждёт.
 */
export function feedAvailability(
  input: FeedAvailabilityInput & { loaded: boolean },
): boolean | null {
  if (!input.hostMethods.has('feed.snapshot')) return false;
  if (input.provider === 'kimi' || input.provider === 'grok') return feedAvailable(input);
  if (
    !input.loaded &&
    (input.provider === 'claude' ||
      input.provider === 'glm' ||
      input.provider === 'codex' ||
      input.provider === 'qwen' ||
      isCustomProviderId(input.provider) ||
      input.family === 'claude' ||
      input.family === 'qwen' ||
      input.family === 'opencode')
  )
    return null;
  if (!input.loaded) return false;
  return feedAvailable(input);
}

/**
 * Вид, который вкладка показывает сейчас; `null` — доступность ещё неизвестна, вид не выбран.
 * Без явного `view` вкладка показывает терминал, пока сессия не стартовала (`started`: у активности
 * есть `lastEventAt` — первое событие журнала и есть SessionStart; кусок 4a, решение М), — диалог
 * доверия папке и вход в аккаунт идут до хуков, и чат был бы пуст. Явный выбор человека побеждает
 * всегда: вид под руками не переключается. `started` — `null`, пока снимок активности не пришёл:
 * без явного `view` вид тогда не выбран (иначе вкладка возобновлённой сессии мигнула бы терминалом
 * и сделала лишний `pty.attach`).
 */
export function effectiveView(
  tab: { view?: TerminalView },
  available: boolean | null,
  started: boolean | null,
): TerminalView | null {
  if (available === null) return null;
  if (!available) return 'terminal';
  if (tab.view !== undefined) return tab.view;
  if (started === null) return null;
  return started ? 'chat' : 'terminal';
}

/**
 * Гостевые сессии структурированных провайдеров (G25: Kimi, Qwen, Grok, OpenCode, свои endpoints)
 * живут без PTY. Гостевой Claude и GLM на Claude Code — с прежним интерактивным PTY; гостевой Codex
 * с G34 тоже получает настоящий PTY хоста. Семейство записи провайдера; пока сведения не загружены
 * (`null`), прочий не-Claude провайдер считается структурированным — пустой xterm хуже журнала без
 * терминала. Доверенный гость — обычная сессия: PTY у всех вендоров.
 */
export function guestProviderWithoutPty(provider: string, family: string | null | undefined, trusted = false): boolean {
  return !trusted && provider !== 'claude' && provider !== 'glm' && provider !== 'codex' && family !== 'claude' && family !== 'codex';
}

/**
 * Гостевая сессия без PTY: вид по умолчанию — чат (G32), а позиция «Terminal» — журнал и активность
 * владельца вместо пустого xterm; явный выбор человека (`tab.view`) сохраняется в обеих позициях.
 */
export function guestOwnerView(tab: { view?: TerminalView }): TerminalView {
  return tab.view ?? 'chat';
}

/** `guestProviderWithoutPty` по сессии карты работы — с семейством её записи из снимка провайдеров. */
export function useGuestWithoutPty(session: WorkSession): boolean {
  const family = useProvidersStore((state) => state.providers.find((entry) => entry.id === session.provider)?.family ?? null);
  return session.guest !== undefined && guestProviderWithoutPty(session.provider, family, session.guestLaunch?.trusted === true);
}

/** Сессия стартовала: по её активности пришло хотя бы одно событие журнала. */
export function sessionStarted(entry: ActivityEntry | null | undefined): boolean {
  return (entry?.activity.lastEventAt ?? null) !== null;
}

/** `sessionStarted` с третьим состоянием: `null`, пока снимок активности не пришёл. */
export function sessionStartedOrUnknown(
  loaded: boolean,
  entry: ActivityEntry | null | undefined,
): boolean | null {
  return loaded ? sessionStarted(entry) : null;
}

/** `sessionStartedOrUnknown` по `refKey` сессии — подписка на один признак, не на каждое `activity.changed`. */
export function useSessionStarted(ref: SessionRef): boolean | null {
  const key = refKey(ref);
  return useActivityStore((state) => sessionStartedOrUnknown(state.loaded, state.byRef[key]));
}

/**
 * Признак «стартовала» по `refKey` — для слоя, где вкладок много; `null` — снимок активности ещё не
 * пришёл. Селектор возвращает отсортированный массив с поверхностным сравнением: перерисовка только
 * когда сессия стартовала, не на метрики.
 */
export function useStartedKeys(): (key: string) => boolean | null {
  const loaded = useActivityStore((state) => state.loaded);
  const keys = useActivityStore(
    useShallow((state) =>
      Object.keys(state.byRef)
        .filter((key) => sessionStarted(state.byRef[key]))
        .sort(),
    ),
  );
  return useMemo(() => {
    const set = new Set(keys);
    return (key) => (loaded ? set.has(key) : null);
  }, [loaded, keys]);
}

/** Хост знает ленту — сегмент «Chat | Terminal» есть (выключенный, если вид сессии недоступен). */
export function useHostHasFeed(): boolean {
  return useHostStore((state) => hostMethods(state.status).has('feed.snapshot'));
}

/**
 * Доступность вида «Chat» по провайдеру сессии — функция для слоя, где вкладок много; `null` —
 * неизвестно (`feedAvailability`). Для каждой сессии выбирается family и версия
 * именно её записи, в том числе у GLM.
 */
export function useFeedAvailability(): (provider: string) => boolean | null {
  const providers = useProvidersStore((state) => state.providers);
  const loaded = useProvidersStore((state) => state.loaded);
  const status = useHostStore((state) => state.status);
  const features = useMemo(() => hostFeatures(status), [status]);
  const methods = useMemo(() => hostMethods(status), [status]);
  return (provider) => {
    const info = providers.find((entry) => entry.id === provider);
    return feedAvailability({
      hostMethods: methods,
      features,
      provider,
      family: info?.family,
      version: info?.version ?? null,
      loaded,
    });
  };
}

/** Та же проверка вне React — для действия палитры `chat.toggleView`. */
export function feedAvailableNow(provider: string): boolean {
  const info = useProvidersStore.getState().providers.find((entry) => entry.id === provider);
  return feedAvailable({
    hostMethods: hostMethods(useHostStore.getState().status),
    features: hostFeatures(useHostStore.getState().status),
    provider,
    family: info?.family,
    version: info?.version ?? null,
  });
}

export type TerminalTab = Extract<TabSpec, { kind: 'terminal' }>;
