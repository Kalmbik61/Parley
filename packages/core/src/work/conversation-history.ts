import { createHash } from 'node:crypto';
import type { PreviousConversationBinding, StoredPreviousConversation, WorkSession } from './types.js';

/** A native conversation ID stays stable during provisional /new and when reopening the map. */
export function previousConversationId(provider: string, providerSessionId: string | null, endedAt: string): string {
  return createHash('sha256').update(JSON.stringify([provider, providerSessionId, providerSessionId === null ? endedAt : null])).digest('hex');
}

function ownedHistory(session: WorkSession): StoredPreviousConversation[] {
  if (session.previousConversations !== undefined) return session.previousConversations;
  return (session.previousAgents ?? []).map(({ provider, model, providerSessionId, endedAt }, index, agents) => {
    const previous = agents[index - 1];
    return {
      provider, model, providerSessionId, endedAt, boundary: 'switch',
      ...(previous?.carried === 'transcript' && previous.providerSessionId !== null
        ? { carriedFrom: { provider: previous.provider, providerSessionId: previous.providerSessionId } } : {}),
    };
  });
}

/** Разговоры сессии от первого к нынешнему: чей лог и с какого по какой момент. */
export function sessionConversations(session: WorkSession): { log: WorkSession; from: string | null; to: string | null }[] {
  const history = ownedHistory(session);
  return [
    ...history.map((entry, index) => ({ log: { ...session, ...entry } as WorkSession, from: history[index - 1]?.endedAt ?? null, to: entry.endedAt })),
    { log: session, from: history.at(-1)?.endedAt ?? null, to: null },
  ];
}

function describe(entry: StoredPreviousConversation): PreviousConversationBinding {
  const binding: PreviousConversationBinding & { boundary?: StoredPreviousConversation['boundary'] } = {
    ...entry,
    id: previousConversationId(entry.provider, entry.providerSessionId, entry.endedAt),
  };
  delete binding.boundary;
  return binding;
}

/** Timeline order comes from the session's transitions, not from provider log dates. */
export function listPreviousConversations(session: WorkSession): PreviousConversationBinding[] {
  const seen = new Set<string>();
  return ownedHistory(session).flatMap((entry) => {
    if (entry.providerSessionId !== null && entry.provider === session.provider && entry.providerSessionId === session.providerSessionId) return [];
    const binding = describe(entry);
    if (seen.has(binding.id)) return [];
    seen.add(binding.id);
    return [binding];
  });
}

/** The active destination may be a fork only until its first native rotation. */
export function previousConversationCarry(session: WorkSession): PreviousConversationBinding | null {
  const lastAgent = session.previousAgents?.at(-1);
  if (lastAgent?.carried !== 'transcript' || lastAgent.providerSessionId === null || session.providerSessionId === null) return null;
  const last = ownedHistory(session).at(-1);
  return last?.boundary === 'switch' && last.provider === lastAgent.provider && last.providerSessionId === lastAgent.providerSessionId
    ? describe(last) : null;
}

/** Never upgrades a cwd/time guess to historical authority. */
export function confirmedCodexConversationId(session: WorkSession): string | null {
  const id = session.providerSessionId;
  return session.provider === 'codex' && (session.codexThreadBinding?.threadId === id || session.codexHistoryThreadId === id) ? id : null;
}

/** Save the old root before either verified binding writer replaces the active ID. */
export function rememberConfirmedCodexConversation(session: WorkSession, threadId: string): void {
  const outgoing = confirmedCodexConversationId(session);
  if (outgoing !== null && outgoing !== threadId) {
    session.previousConversations = closeConversation(session, new Date().toISOString(), 'rotation');
  }
  session.codexHistoryThreadId = threadId;
}

/** Called with the active source intact, under the same map write as its replacement. */
export function closeConversation(
  session: WorkSession,
  endedAt: string,
  boundary: StoredPreviousConversation['boundary'],
): StoredPreviousConversation[] {
  const { provider, providerSessionId, agentRevision } = session;
  const carry = previousConversationCarry(session);
  const entry: StoredPreviousConversation = { provider, providerSessionId, model: session.model ?? null, endedAt, boundary };
  if (agentRevision !== undefined) entry.agentRevision = agentRevision;
  if (carry !== null && carry.providerSessionId !== null) entry.carriedFrom = { provider: carry.provider, providerSessionId: carry.providerSessionId };
  if (provider === 'codex' && providerSessionId !== null && session.codexThreadBinding?.threadId === providerSessionId) {
    entry.codexThreadBinding = { ...session.codexThreadBinding };
  }
  if (provider === 'qwen' && session.qwenTranscript !== undefined) entry.qwenTranscript = { ...session.qwenTranscript };
  if (provider === 'kimi') {
    if (session.kimiNativeBinding !== undefined) entry.kimiNativeBinding = { ...session.kimiNativeBinding };
    if (session.kimiTerminal !== undefined) entry.kimiTerminal = { ...session.kimiTerminal };
    if (session.kimiChatCheckpoint !== undefined) entry.kimiChatCheckpoint = { ...session.kimiChatCheckpoint };
  }
  if (provider === 'grok' && session.grokBinding !== undefined) entry.grokBinding = { ...session.grokBinding };
  return [...ownedHistory(session), entry];
}
