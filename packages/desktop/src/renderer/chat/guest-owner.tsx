/**
 * Общее для обоих видов гостевой сессии у владельца (с терминалом — обычный чат, без терминала —
 * `GuestOwnerConversation`): статус приглашения, шапка с `GuestAccessBar` и состоянием агента, подписи авторов и
 * черновики вложений из файлов-контекстов браузера.
 */

import { useCallback, useEffect, useMemo, useState } from 'react';
import { refKey, type SessionRef } from '@parley/protocol';
import type { GuestChatMessage } from '@parley/protocol/remote';
import type { ParleyBridge } from '../../shared/bridge.js';
import { appI18n } from '../../shared/app-locale.js';
import { SCREENSHOT_SLOT } from '../../shared/context-markdown.js';
import { S } from '../../shared/strings.js';
import { GuestAccessBar } from '../components/dialogs/GuestAccess.js';
import type { GuestDraftAttachment } from './GuestConversation.js';

export type GuestStatus = Awaited<ReturnType<ParleyBridge['guest']['status']>>;
export type GuestPhase = 'preparation' | 'shared' | 'continuation';
export const phaseOf = (status: GuestStatus | null): GuestPhase => status?.state === 'revoked' || status?.state === 'closed' ? 'continuation'
  : status?.sharedSeq == null ? 'preparation' : 'shared';
const bounded = (status: GuestStatus): boolean => status.sharedSeq !== undefined && status.closedSeq !== undefined;

/** Можно ли сейчас отправить в гостевой журнал. */
export const guestWritable = (status: GuestStatus | null, failed: boolean, live: boolean): boolean => live && !failed
  && status?.state !== 'closed' && status?.state !== 'revoked' && status?.result.state === 'none' && status.continuation.available;

export function useGuestStatus(bridge: ParleyBridge, sessionRef: SessionRef, visible: boolean, live: boolean) {
  const key = refKey(sessionRef);
  const scope = useMemo(() => ({ ref: sessionRef, status: null as GuestStatus | null, ready: false, live, generation: 0, statusEpoch: 0 }), [bridge, key]);
  scope.live = live;
  const [snapshot, setSnapshot] = useState<{ scope: typeof scope; status: GuestStatus | null; error: boolean }>();
  const status = snapshot?.scope === scope ? snapshot.status : null;
  const failed = snapshot?.scope === scope && snapshot.error;
  const publish = useCallback((next: GuestStatus | null, error: boolean): void => setSnapshot({ scope, status: next, error }), [scope]);
  const acceptStatus = useCallback((next: GuestStatus): void => {
    ++scope.statusEpoch;
    scope.status = next;
    scope.ready = bounded(next);
    publish(next, !scope.ready);
  }, [scope, publish]);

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
        scope.ready = bounded(next);
        publish(next, !scope.ready);
      } catch {
        if (!cancelled && current === scope.statusEpoch) {
          scope.ready = false;
          publish(scope.status, true);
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
  }, [bridge, scope, visible, publish]);

  return { scope, status, failed, publish, acceptStatus };
}

/** Доступ гостя и состояние агента над перепиской. `structured` — сессия без PTY (G32). */
export function GuestHeader({ sessionRef, status, failed, writable, structured, onStatusChange }: {
  sessionRef: SessionRef; status: GuestStatus | null; failed: boolean; writable: boolean; structured: boolean;
  onStatusChange(next: GuestStatus): void;
}): JSX.Element {
  const ru = appI18n.locale === 'ru';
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
    <>
      <GuestAccessBar sessionRef={sessionRef} ownerStatus={failed ? null : status} onStatusChange={onStatusChange} />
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
    </>
  );
}

/** Подпись автора сообщения гостевого журнала: роль и имя, если оно не повторяет роль. */
export function guestAuthorLabel({ kind, name }: GuestChatMessage['author']): string {
  const trimmed = name.trim();
  const role = S.chat.guestJournal.author[kind];
  return trimmed === '' || [kind, role.toLocaleLowerCase()].includes(trimmed.toLocaleLowerCase()) ? role : `${role} · ${trimmed}`;
}

const fileName = (filePath: string): string => filePath.slice(filePath.search(/[^\\/]*$/));

/**
 * Файл-контекст браузера → вложения общего чата. Локального пути снимка в тексте от main уже нет: на его месте слот,
 * и по нему прикладывается соседний `.png`.
 */
export async function contextDrafts(bridge: ParleyBridge, mdPath: string): Promise<GuestDraftAttachment[]> {
  const md = await bridge.browser.readContext(mdPath);
  const pngPath = new TextDecoder().decode(md.data).includes(SCREENSHOT_SLOT) ? mdPath.replace(/\.md$/, '.png') : null;
  const png = pngPath === null ? null : await bridge.browser.readContext(pngPath);
  const screenshotId = png === null ? undefined : crypto.randomUUID();
  const note: GuestDraftAttachment = { name: fileName(mdPath), mime: md.mime, attachmentId: crypto.randomUUID(), data: md.data,
    ...(screenshotId === undefined ? {} : { screenshotId }) };
  return png === null || pngPath === null ? [note] : [note, { name: fileName(pngPath), mime: png.mime, data: png.data, attachmentId: screenshotId! }];
}
