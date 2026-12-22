import { createHash, randomUUID } from 'node:crypto';
import { constants } from 'node:fs';
import { mkdir, open, rename, rm } from 'node:fs/promises';
import path from 'node:path';
import {
  closeFeedTurn, FEED_INPUT_LIMIT, FEED_PATCH_LINES, FEED_TEXT_LIMIT, finishTool, newText, newTool, settleCards,
  textPairToHunks, workPaths,
  type FeedCard, type FeedDecision, type FeedItem, type FeedPatchHunk, type FeedState, type FeedTool, type FeedUpdate,
} from '@parley/core';
import {
  feedItem, FEED_DECISION_ANSWERS, FEED_DECISION_ANSWER_LIMIT, FEED_DECISION_MESSAGE_LIMIT, type SessionRef,
} from '@parley/protocol';
import { HostError } from '../errors.js';
import { grokQuestions } from '../grok/cards.js';
import type { GrokJournalBatch } from '../grok/journal.js';
import type { GrokRequest, GrokSessionUpdate } from '../grok/transport.js';

export interface GrokFeedRun {
  readonly id: string;
  /** Bind the first valid wire session for a new run; a restore already knows its ID. */
  sessionId: string | null;
  seen: Set<string>;
  /** The source hands out every frame once, in conversation order: none is dropped as a repeat. */
  ordered?: true;
  pending: Map<string, GrokRequest>;
  textId: string | undefined;
  replay?: GrokReplay;
  promptActive: boolean;
  turnSeq: number;
}

const string = (value: unknown) => typeof value === 'string' ? value : undefined;
const record = (value: unknown): Record<string, unknown> =>
  value !== null && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {};
const limit = (value: string) => value.slice(0, FEED_INPUT_LIMIT);

export const grokCardId = (run: GrokFeedRun, requestId: string) => `grok:${run.id}:card:${requestId}`;
const toolId = (run: GrokFeedRun, wireId: string) => `grok:${run.id}:turn:${run.turnSeq}:call:${wireId}`;
export { toolId as grokToolId };

interface GrokDiff {
  path: string;
  oldText: string;
  newText: string;
}

/** A diff sits on the block or on `block.content`. Text still comes only from nested content. */
function diffFields(value: Record<string, unknown>): GrokDiff | undefined {
  if (value.type !== 'diff' || typeof value.path !== 'string' || typeof value.newText !== 'string') return undefined;
  return { path: value.path, oldText: typeof value.oldText === 'string' ? value.oldText : '', newText: value.newText };
}

function toolBlocks(content: unknown): { texts: string[]; diffs: GrokDiff[] } | undefined {
  if (!Array.isArray(content)) return undefined;
  const texts: string[] = [];
  const diffs: GrokDiff[] = [];
  for (const item of content) {
    const block = record(item);
    const nested = record(block.content);
    if (nested.type === 'text' && typeof nested.text === 'string') texts.push(nested.text);
    const diff = block.type === 'diff' ? diffFields(block) : diffFields(nested);
    if (diff !== undefined) diffs.push(diff);
  }
  return { texts, diffs };
}

/** Hunks from every block, capped together at `FEED_PATCH_LINES`. Bodies are not sliced before the diff. */
function combineDiffs(diffs: readonly GrokDiff[]): { hunks: FeedPatchHunk[]; truncated: boolean } {
  const hunks: FeedPatchHunk[] = [];
  let room = FEED_PATCH_LINES;
  let truncated = false;
  for (const diff of diffs) {
    const pair = textPairToHunks(diff.oldText, diff.newText);
    if (pair.truncated) truncated = true;
    for (const hunk of pair.hunks) {
      if (hunk.lines.length === 0) continue;
      if (room === 0) return { hunks, truncated: true };
      if (hunk.lines.length <= room) {
        hunks.push(hunk);
        room -= hunk.lines.length;
      } else {
        hunks.push({ ...hunk, lines: hunk.lines.slice(0, room) });
        return { hunks, truncated: true };
      }
    }
  }
  return { hunks, truncated };
}

function withWirePatch(row: FeedTool, diffs: readonly GrokDiff[]): FeedTool {
  const combined = combineDiffs(diffs);
  const next: FeedTool = { ...row };
  if (combined.hunks.length > 0) next.patch = combined.hunks;
  else delete next.patch;
  if (combined.truncated) next.patchTruncated = true;
  else delete next.patchTruncated;
  return next;
}

/** A frame without a diff keeps the previous hunks. `finishTool` may also set a patch from `structuredPatch`. */
function keepPatch(row: FeedTool, previous: FeedTool | undefined): FeedTool {
  if (previous?.patch === undefined && previous?.patchTruncated !== true) return row;
  const next: FeedTool = { ...row };
  if (previous.patch !== undefined) next.patch = previous.patch;
  else delete next.patch;
  if (previous.patchTruncated === true) next.patchTruncated = true;
  else delete next.patchTruncated;
  return next;
}

export function putGrokItems(state: FeedState, ...changes: FeedItem[]): FeedUpdate {
  const items = [...state.items];
  for (const item of changes) {
    const at = items.findIndex(previous => previous.id === item.id);
    if (at < 0) items.push(item);
    else items[at] = item;
  }
  return { state: { ...state, items }, changes };
}

export function grokPrompt(state: FeedState, run: GrokFeedRun, text: string, at: string): FeedUpdate {
  const seq = run.turnSeq = state.seq + 1;
  run.textId = undefined;
  return putGrokItems({ ...state, seq, turnStartedAt: at },
    { kind: 'prompt', id: `grok:prompt:${seq}`, at, text: text.slice(0, FEED_TEXT_LIMIT), images: 0 });
}

export function grokUpdate(state: FeedState, run: GrokFeedRun, frame: GrokSessionUpdate, at: string): FeedUpdate | undefined {
  const { update, phase, meta } = frame;
  const eventId = run.ordered ? undefined : string(meta?.eventId)
    ?? (typeof meta?.chunkId === 'number' && typeof meta.promptId === 'string' ? `${meta.promptId}:chunk:${meta.chunkId}` : undefined);
  if (eventId !== undefined) {
    if (run.seen.has(eventId)) return;
    if (run.seen.size >= 8_192) run.seen.delete(run.seen.values().next().value!);
    run.seen.add(eventId);
  }
  if (update.sessionUpdate === 'agent_message_chunk') {
    const content = record(update.content);
    if (content.type !== 'text' || typeof content.text !== 'string') return;
      const previous = state.items.find(item => item.id === run.textId);
    if (previous?.kind === 'text') {
      if (previous.truncated) return;
      return putGrokItems(state, newText(previous.id, previous.at, previous.messageId,
        previous.text + content.text, phase === 'live'));
    }
    const seq = state.seq + 1;
    const id = run.textId = `grok:text:${seq}`;
    return putGrokItems({ ...state, seq }, newText(id, at, string(meta?.promptId) ?? null, content.text, phase === 'live'));
  }
  if (update.sessionUpdate !== 'tool_call' && update.sessionUpdate !== 'tool_call_update') return;
  const wireId = string(update.toolCallId);
  if (wireId === undefined) return;
  const id = toolId(run, wireId);
  const previous = state.items.find(item => item.kind === 'tool' && item.toolUseId === id);
  const old = previous?.kind === 'tool' ? previous : undefined;
  const name = limit(string(update.title) ?? old?.name ?? 'Tool');
  const input = update.rawInput != null ? record(update.rawInput) : old?.input ?? {};
  const tool = newTool(id, name, input, old?.at ?? at, null);
  const status = update.status;
  const blocks = toolBlocks(update.content);
  const output = blocks === undefined ? undefined : blocks.texts.join('\n');
  const diffs = blocks?.diffs ?? [];
  // A diff frame summarizes text blocks and paths, one path per line, and does not pass bodies or rawOutput.
  const summary = diffs.length > 0
    ? [...(blocks?.texts ?? []), ...diffs.map((diff) => diff.path)].join('\n')
    : output || update.rawOutput;
  let row = status === 'completed' || status === 'failed'
    ? finishTool(tool, status === 'completed' ? 'done' : old?.status === 'rejected' ? 'rejected' : 'failed', summary, at)
    : old !== undefined && old.status !== 'running' ? { ...old, name } : tool;
  // After finishTool, so a structuredPatch on the response cannot replace wire `type: 'diff'` hunks.
  row = diffs.length > 0 ? withWirePatch(row, diffs) : keepPatch(row, old);
  if (update.sessionUpdate === 'tool_call') {
    const text = state.items.find(item => item.id === run.textId);
    run.textId = undefined;
    if (text?.kind === 'text' && text.streaming) return putGrokItems(state, { ...text, streaming: false }, row);
  }
  return putGrokItems(state, row);
}

/**
 * The fold of one reading of a native Grok journal into the feed. A journal is read by offset, and its `eventId` starts
 * again after a process restart (facts 18, 21): the order of lines is the order of the conversation.
 */
export interface GrokJournalFold {
  /** The run id is fixed, so every reading of a journal gives the same item ids. */
  run: GrokFeedRun;
  /** `promptIndex` of the open turn; `events.jsonl` calls it `turn_number`. */
  turn: number | undefined;
  /** The time of the first block of the open turn's prompt. */
  promptAt: number | undefined;
  /** `turn_number` of the last `turn_started`: `turn_ended` does not name its turn. */
  started: number | undefined;
  /** Turns that `events.jsonl` ended and the updates have not closed yet. `seen` is the host time of the report. */
  ended: Map<number, { at?: string; interrupted: boolean; seen: number }>;
}

/** Blocks of one prompt are written within this time; a later `user_message_chunk` is another prompt. */
const GROK_PROMPT_BLOCKS_MS = 1000;

export function newGrokJournalFold(sessionId: string): GrokJournalFold {
  return {
    run: { id: 'journal', sessionId, seen: new Set(), ordered: true, pending: new Map(), textId: undefined, promptActive: false,
      turnSeq: 0 },
    turn: undefined, promptAt: undefined, started: undefined, ended: new Map(),
  };
}

/**
 * Closes the open turn of a journal, with the outcome of `events.jsonl` when it has one; otherwise as interrupted.
 * `abandoned`: the turn is over without an end and its number is the next turn's: the outcome of that number is not its own.
 */
export function closeGrokJournalTurn(state: FeedState, fold: GrokJournalFold, at: string, abandoned = false): FeedUpdate {
  if (!fold.run.promptActive) return { state, changes: [] };
  const end = fold.turn === undefined || abandoned ? undefined : fold.ended.get(fold.turn);
  if (fold.turn !== undefined && !abandoned) fold.ended.delete(fold.turn);
  fold.run.promptActive = false;
  fold.run.textId = undefined;
  return closeFeedTurn(state, end?.at ?? at, { interrupted: end?.interrupted ?? true });
}

/** The number of the next plan card under review. */
export const grokPlanRevision = (state: FeedState) => state.items.reduce((max, item) =>
  item.kind === 'plan' && item.review !== undefined ? Math.max(max, item.review.revision) : max, 0) + 1;

/**
 * The receipt of a question or a plan review in the journal: the card of the call closes with what was chosen. It is
 * made here for a history that never showed it waiting.
 */
function grokJournalReceipt(state: FeedState, run: GrokFeedRun, update: GrokSessionUpdate['update'], at: string):
  FeedUpdate | undefined {
  if (update.sessionUpdate !== 'tool_call_update' || (update.status !== 'completed' && update.status !== 'failed')) return;
  const wireId = string(update.toolCallId);
  if (wireId === undefined) return;
  const cardId = grokCardId(run, wireId);
  const previous = state.items.find(item => item.id === cardId);
  if (previous !== undefined && !(previous.kind === 'question' || previous.kind === 'plan')) return;
  // `events.jsonl` can end the turn before the receipt is read: the journal's answer then replaces "answered elsewhere".
  if (previous !== undefined && previous.state !== 'pending' && previous.state !== 'elsewhere') return;
  const raw = record(update.rawOutput);
  const base = { at: previous?.at ?? at, id: cardId, cardId, toolUseId: previous?.toolUseId ?? toolId(run, wireId),
    toolInput: {}, settledAt: at };
  if (raw.type === 'AskUserQuestion') {
    const answered = record(raw.UserAnswered).answers;
    const list = Array.isArray(answered) ? answered.map(record) : [];
    const questions = previous?.kind === 'question' ? previous.questions : grokQuestions(list.map(answer => ({
      question: answer.question,
      multiSelect: Array.isArray(answer.picked) && answer.picked.length > 1,
      options: Array.isArray(answer.options) ? answer.options.map((label, index) => ({ label,
        description: Array.isArray(answer.descriptions) ? answer.descriptions[index] : undefined })) : [],
    })));
    if (questions !== undefined && list.length > 0) {
      const answers = Object.fromEntries(list.map(answer => [limit(string(answer.question) ?? ''),
        limit(Array.isArray(answer.picked) ? answer.picked.filter(value => typeof value === 'string').join(', ') : '')]));
      return putGrokItems(state, { ...base, kind: 'question', toolName: 'AskUserQuestion', state: 'answered', questions, answers });
    }
  }
  const approved = raw.type === 'ExitPlanMode' ? string(record(raw.PlanReady).plan_content) : undefined;
  if (approved !== undefined) {
    return putGrokItems(state, { ...base, kind: 'plan', toolName: 'ExitPlanMode', state: 'allowed', plan: limit(approved),
      planFilePath: null, review: { revision: (previous?.kind === 'plan' ? previous.review?.revision : undefined)
        ?? grokPlanRevision(state) }, ...(approved.length > FEED_INPUT_LIMIT ? { truncated: true } : {}) });
  }
  // Dismissed, or a form of the receipt that is not known.
  return previous?.state === 'pending' ? settleCards(state, 'elsewhere', at, [cardId]) : undefined;
}

/**
 * New journal records into the feed. `turn_completed` closes a turn; a turn that only `events.jsonl` ended is closed
 * `graceMs` after that report, since `turn_completed` and the last blocks land a moment later.
 */
export function foldGrokJournal(state: FeedState, fold: GrokJournalFold, batch: GrokJournalBatch, now: number,
  graceMs: number): FeedUpdate {
  const changes: FeedItem[] = [];
  const take = (update: FeedUpdate | undefined): void => {
    if (update === undefined) return;
    state = update.state;
    changes.push(...update.changes);
  };
  for (const event of batch.events) {
    if (event.type === 'turn_started') {
      fold.started = typeof event.turn_number === 'number' ? event.turn_number : undefined;
      if (fold.started !== undefined) fold.ended.delete(fold.started);
    } else if (event.type === 'turn_ended' && fold.started !== undefined) {
      const time = Date.parse(string(event.ts) ?? '');
      fold.ended.set(fold.started, { ...(Number.isNaN(time) ? {} : { at: new Date(time).toISOString() }),
        interrupted: event.outcome !== 'completed', seen: now });
    }
  }
  for (const { frame, at } of batch.updates) {
    if (frame.meta?.isReplay === true) continue;
    const kind = frame.update.sessionUpdate;
    if (kind === 'user_message_chunk') {
      const content = record(frame.update.content);
      if (content.type !== 'text' || typeof content.text !== 'string') continue;
      const index = record(frame.update._meta).promptIndex;
      const turn = typeof index === 'number' ? index : undefined;
      const written = Date.parse(at);
      // Further blocks of the prompt that opened the turn: the same index, written together. A prompt that repeats the
      // index later is a new one over a turn the TUI abandoned (live re-check, D3).
      if (fold.run.promptActive && (turn === undefined || turn === fold.turn)
        && !(written - (fold.promptAt ?? written) >= GROK_PROMPT_BLOCKS_MS)) continue;
      // A new prompt over an open turn: its `turn_completed` never reached the journal.
      // Grok does not count a prompt abandoned before its first token: the new prompt then has the same number (E2).
      take(closeGrokJournalTurn(state, fold, at, turn !== undefined && turn === fold.turn));
      fold.turn = turn;
      fold.promptAt = written;
      fold.run.promptActive = true;
      take(grokPrompt(state, fold.run, content.text, at));
    } else if (!fold.run.promptActive) {
      continue;
    } else if (kind === 'turn_completed') {
      if (fold.turn !== undefined) fold.ended.delete(fold.turn);
      fold.run.promptActive = false;
      fold.run.textId = undefined;
      take(closeFeedTurn(state, at, { interrupted: frame.update.stop_reason !== 'end_turn' }));
    } else {
      take(grokUpdate(state, fold.run, frame, at));
      take(grokJournalReceipt(state, fold.run, frame.update, at));
      // The journal writes a whole block per record: the next one is a separate message.
      if (kind === 'agent_message_chunk') fold.run.textId = undefined;
    }
  }
  const end = fold.turn === undefined ? undefined : fold.ended.get(fold.turn);
  // A report without `ts` ends the turn at the time of its last item; an open turn has one.
  if (end !== undefined && now - end.seen >= graceMs) {
    take(closeGrokJournalTurn(state, fold, state.items.at(-1)?.at ?? new Date(now).toISOString()));
  }
  return { state, changes };
}

export function grokCard(state: FeedState, run: GrokFeedRun, request: GrokRequest, at: string): FeedCard | undefined {
  const cardId = grokCardId(run, request.requestId);
  const base = { at, id: cardId, cardId, state: 'pending' as const, toolInput: {} };
  if (request.method === 'session/request_permission') {
    const { toolCall, options } = request.permission;
    const meta = record(record(toolCall._meta)['x.ai/tool']);
    const call = newTool(toolId(run, toolCall.toolCallId), limit(string(meta.label) ?? string(toolCall.title) ?? 'Tool'),
      record(toolCall.rawInput), at, null);
    const permitted = options.filter(option => option.optionId.length <= FEED_INPUT_LIMIT);
    if (permitted.length === 0) return;
    const preview = (Array.isArray(toolCall.content) ? toolCall.content : []).flatMap((value) => {
      const block = record(value);
      if (block.type === 'diff' && typeof block.path === 'string' && typeof block.newText === 'string') {
        return [{ type: 'diff' as const, path: limit(block.path), newText: limit(block.newText),
          oldText: typeof block.oldText === 'string' ? limit(block.oldText) : null }];
      }
      return [];
    });
    return {
      ...base, toolUseId: call.toolUseId, toolName: call.name, toolInput: call.input,
      kind: 'permission', suggestions: [], notified: false,
      ...(call.truncated === true ? { truncated: true } : {}),
      permissionOptions: permitted.map(option => ({ ...option, name: limit(option.name) })),
      ...(preview.length === 0 ? {} : { permissionPreview: preview }),
    };
  }
  const toolUseId = toolId(run, request.toolCallId);
  if (request.method === '_x.ai/ask_user_question') {
    if (request.questions.length > FEED_DECISION_ANSWERS) return;
    const questions = request.questions.map(q => ({
      question: limit(q.question), header: null,
      multiSelect: q.multiSelect === true,
      options: (q.options ?? []).map(option => ({ label: limit(option.label),
        description: option.description === undefined ? null : limit(option.description) })),
    }));
    if (new Set(questions.map(q => q.question)).size !== questions.length) return;
    return { ...base, kind: 'question', toolUseId, toolName: 'AskUserQuestion', questions };
  }
  const revision = grokPlanRevision(state);
  const plan = request.planContent ?? '';
  return {
    ...base, kind: 'plan', toolUseId, toolName: 'ExitPlanMode', plan: limit(plan),
    planFilePath: null, review: { revision },
    ...(plan.length > FEED_INPUT_LIMIT ? { truncated: true } : {}),
  };
}

export function grokAnswer(card: FeedCard, request: GrokRequest, decision: FeedDecision, at: string):
  { answer: () => boolean; next: FeedCard; decision?: FeedDecision } | undefined {
  if (card.kind === 'permission' && request.method === 'session/request_permission' && decision.kind === 'permission') {
    const option = card.permissionOptions?.find(choice => choice.optionId === decision.optionId);
    if (option === undefined || !option.kind.startsWith(decision.behavior === 'allow' ? 'allow_' : 'reject_')) return;
    const allow = decision.behavior === 'allow';
    const normalized = { kind: 'permission' as const, behavior: decision.behavior,
      ...(option.kind === 'allow_always' ? { always: true as const } : {}) };
    return {
      answer: () => request.respond(option.optionId),
      next: { ...card, state: allow ? 'allowed' : 'denied', settledAt: at },
      decision: normalized,
    };
  }
  if (card.kind === 'question' && request.method === '_x.ai/ask_user_question' && decision.kind === 'question') {
    if (Object.keys(decision.answers).length !== request.questions.length) return;
    const entries: Array<[string, string]> = [];
    for (const [index, question] of request.questions.entries()) {
      const value = decision.answers[card.questions[index]!.question];
      if (typeof value !== 'string' || !value.trim() || value.length > FEED_DECISION_ANSWER_LIMIT) return;
      entries.push([question.question, value]);
    }
    return {
      answer: () => request.respond(Object.fromEntries(entries)),
      next: { ...card, state: 'answered', answers: decision.answers, settledAt: at },
      decision,
    };
  }
  if (card.kind === 'plan' && card.review !== undefined && request.method === '_x.ai/exit_plan_mode'
      && decision.kind === 'plan-review') {
    if (decision.action === 'approve') return {
      answer: () => request.respond({ outcome: 'approved' }),
      next: { ...card, state: 'allowed', settledAt: at },
    };
    const feedback = decision.feedback.trim();
    if (!feedback || feedback.length > FEED_DECISION_MESSAGE_LIMIT) return;
    return {
      answer: () => request.respond({ outcome: 'cancelled', feedback }),
      next: { ...card, review: { ...card.review, feedback }, state: 'denied', settledAt: at },
    };
  }
}

/** Only a digest of Parley's injected context is durable, not the context itself. */
export interface GrokContextStamp { length: number; sha256: string }

export function grokContextStamp(context: string): GrokContextStamp {
  const prefix = context + '\n\n';
  return { length: prefix.length, sha256: createHash('sha256').update(prefix).digest('hex') };
}

interface GrokReplay {
  frames: GrokSessionUpdate[];
  bytes: number;
  overflow: boolean;
}

const REPLAY_LIMIT = 16 * 1024 * 1024;
const replayKinds = new Set(['user_message_chunk', 'agent_message_chunk', 'tool_call', 'tool_call_update', 'turn_completed']);
const legacyContextStart = 'You are inside Parley; coordinate through the tools of the parley MCP server.';

export function newGrokReplay(): GrokReplay {
  return { frames: [], bytes: 0, overflow: false };
}

export function stageGrokReplay(replay: GrokReplay, event: GrokSessionUpdate): void {
  if (replay.overflow || !replayKinds.has(event.update.sessionUpdate)) return;
  replay.bytes += Buffer.byteLength(JSON.stringify(event));
  if (replay.bytes > REPLAY_LIMIT || replay.frames.length >= 25_000) {
    replay.overflow = true;
    replay.frames.length = 0;
    return;
  }
  replay.frames.push(event);
}

interface ReplayTurn {
  prompt: string;
  text: string;
  frames: GrokSessionUpdate[];
  sourceId?: string;
  stopReason?: string;
  elapsedMs?: number;
  time?: string;
  /** True only for the first prompt before migration, when its prefix cannot be verified. */
  unknownContext: boolean;
}

function replayFailure(reason: 'oversized' | 'incomplete' | 'no-overlap' | 'ambiguous' | 'unverified-context'): never {
  throw new HostError('conflict', 'Grok history could not be reconciled safely. Prior Chat history is unchanged.', { reason });
}

function decodeGrokReplay(replay: GrokReplay, turnCount: number | undefined, context?: GrokContextStamp): ReplayTurn[] {
  if (replay.overflow) replayFailure('oversized');
  if (turnCount === undefined || !Number.isSafeInteger(turnCount) || turnCount < 0) replayFailure('incomplete');
  const turns: ReplayTurn[] = [];
  const seen = new Map<string, string>();
  const promptIds = new Set<string>();
  // Some Grok histories have no private completion rail (including native TUI histories).
  // Never use fallback to fill holes in a replay that advertised at least one completion.
  const explicitCompletions = replay.frames.some(frame => frame.update.sessionUpdate === 'turn_completed');
  let turn: ReplayTurn | undefined;
  const append = (completed: ReplayTurn): void => {
    if (completed.sourceId !== undefined) {
      if (promptIds.has(completed.sourceId)) replayFailure('incomplete');
      promptIds.add(completed.sourceId);
    }
    turns.push(completed);
    turn = undefined;
  };
  for (const frame of replay.frames) {
    const { update, meta } = frame;
    const id = string(meta?.eventId);
    if (id !== undefined) {
      const signature = JSON.stringify(update);
      if (seen.has(id)) {
        if (seen.get(id) !== signature) replayFailure('incomplete');
        continue;
      }
      seen.set(id, signature);
    }

    const kind = update.sessionUpdate;
    if (kind === 'user_message_chunk') {
      if (!explicitCompletions && turn !== undefined) append(turn);
      const content = record(update.content);
      const index = record(update._meta).promptIndex;
      if (turn !== undefined || ((!explicitCompletions || index !== undefined) && index !== turns.length) ||
          content.type !== 'text' || typeof content.text !== 'string') replayFailure('incomplete');
      let prompt = content.text;
      const first = turns.length === 0;
      if (first && context !== undefined && prompt.length >= context.length &&
          createHash('sha256').update(prompt.slice(0, context.length)).digest('hex') === context.sha256) {
        prompt = prompt.slice(context.length);
      }
      const rawTime = meta?.agentTimestampMs;
      const time = typeof rawTime === 'number' && rawTime > 0 && rawTime <= 8.64e15 ? new Date(rawTime).toISOString() : undefined;
      turn = { prompt, text: '', frames: [], unknownContext: first && prompt.startsWith(legacyContextStart),
        ...(time === undefined ? {} : { time }) };
      continue;
    }

    if (turn === undefined) replayFailure('incomplete');
    if (kind === 'turn_completed') {
      const promptId = string(update.prompt_id);
      const stopReason = string(update.stop_reason);
      if (!promptId || !stopReason || (turn.sourceId !== undefined && turn.sourceId !== promptId)) {
        replayFailure('incomplete');
      }
      turn.sourceId = promptId;
      turn.stopReason = stopReason;
      if (typeof update.elapsed_ms === 'number' && Number.isSafeInteger(update.elapsed_ms) && update.elapsed_ms >= 0) {
        turn.elapsedMs = update.elapsed_ms;
      }
      append(turn);
      continue;
    }

    const sourceId = string(meta?.promptId);
    if (sourceId !== undefined) {
      if (turn.sourceId !== undefined && turn.sourceId !== sourceId) replayFailure('incomplete');
      turn.sourceId = sourceId;
    }
    if (kind === 'agent_message_chunk') {
      const content = record(update.content);
      if (content.type !== 'text' || typeof content.text !== 'string') replayFailure('incomplete');
      turn.text += content.text;
    } else if (typeof update.toolCallId !== 'string') {
      replayFailure('incomplete');
    }
    turn.frames.push(frame);
  }
  if (!explicitCompletions && turn !== undefined) append(turn);
  if (turn !== undefined || turns.length !== turnCount) replayFailure('incomplete');
  return turns;
}

type ArchivedTurn = { prompt: string; text: string; sourceId?: string };

function archivedGrokTurns(items: readonly FeedItem[]): ArchivedTurn[] {
  const turns: ArchivedTurn[] = [];
  let turn: ArchivedTurn | undefined;
  for (const item of items) {
    if (item.kind === 'prompt') {
      if (turn !== undefined) replayFailure('no-overlap');
      turn = { prompt: item.text, text: '' };
    } else if (item.kind === 'text' && turn !== undefined) {
      turn.text += item.text;
      if (item.messageId !== null) {
        if (turn.sourceId !== undefined && turn.sourceId !== item.messageId) replayFailure('no-overlap');
        turn.sourceId = item.messageId;
      }
    } else if (item.kind === 'turn' && turn !== undefined) {
      turns.push(turn);
      turn = undefined;
    }
  }
  if (turn !== undefined) replayFailure('no-overlap');
  return turns;
}

function grokReplaySuffix(archived: readonly FeedItem[], turns: readonly ReplayTurn[]): readonly ReplayTurn[] {
  if (!archived.some(item => item.kind !== 'mail')) return turns;
  const baseline = archivedGrokTurns(archived);
  if (baseline.length === 0) replayFailure('no-overlap');
  let overlap = -1;
  for (let start = 0; start + baseline.length <= turns.length; start++) {
    const matches = baseline.every((old, offset) => {
      const next = turns[start + offset]!;
      const strongId = old.sourceId !== undefined && next.sourceId === old.sourceId;
      if (old.sourceId !== undefined && !strongId) return false;
      // A v1 archive can prove its first Chat turn via the stable prompt ID and exact
      // visible suffix. It is never safe to display the unrecognized historical prefix.
      const promptMatches = next.prompt === old.prompt || (start + offset === 0 && strongId &&
        next.unknownContext && next.prompt.endsWith('\n\n' + old.prompt));
      return promptMatches && next.text === old.text;
    });
    if (!matches) continue;
    if (overlap >= 0) replayFailure('ambiguous');
    overlap = start + baseline.length;
  }
  if (overlap < 0) replayFailure('no-overlap');
  return turns.slice(overlap);
}

export function finishGrokReplay(state: FeedState, run: GrokFeedRun, replay: GrokReplay, turnCount: number | undefined,
  createdAt: string, context?: GrokContextStamp): FeedUpdate {
  const turns = grokReplaySuffix(state.items, decodeGrokReplay(replay, turnCount, context));
  let projected = state;
  const local: GrokFeedRun = { id: run.id, sessionId: run.sessionId, turnSeq: 0,
    seen: new Set(), pending: new Map(), textId: undefined, promptActive: false };
  for (const turn of turns) {
    if (turn.unknownContext) replayFailure('unverified-context');
    const time = turn.time ?? projected.items.findLast(item => item.kind !== 'mail')?.at ?? createdAt;
    projected = grokPrompt(projected, local, turn.prompt, time).state;
    for (const frame of turn.frames) {
      const update = grokUpdate(projected, local, frame, time);
      if (update !== undefined) projected = update.state;
    }
    const end = Date.parse(time) + (turn.elapsedMs ?? 0);
    const finished = end <= 8.64e15 ? new Date(end).toISOString() : time;
    projected = closeFeedTurn(projected, finished, { interrupted: turn.stopReason !== undefined && turn.stopReason !== 'end_turn' }).state;
  }
  return { state: projected, changes: projected.items.slice(state.items.length) };
}

interface GrokFeedArchive { items: FeedItem[]; firstContext?: GrokContextStamp }

const CACHE_LIMIT = 5 * 1024 * 1024;
function fileOf(ref: SessionRef): string {
  const key = createHash('sha256').update(ref.sessionId).digest('hex');
  return path.join(workPaths(ref.projectPath, ref.workId).dir, 'grok-feed', key + '.json');
}

export async function readGrokFeed(ref: SessionRef, sessionId: string): Promise<GrokFeedArchive | null> {
  try {
    const file = await open(fileOf(ref), constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    try {
      const stat = await file.stat();
      if (!stat.isFile() || stat.size > CACHE_LIMIT) return null;
      const data = record(JSON.parse(await file.readFile('utf8')));
      if ((data.version !== 1 && data.version !== 2) || data.sessionId !== sessionId || !Array.isArray(data.items)) return null;
      const items = feedItem.array().safeParse(data.items);
      if (!items.success) return null;
      const { length, sha256 } = record(data.firstContext);
      return {
        items: items.data,
        ...(typeof length === 'number' && Number.isSafeInteger(length) && length > 0 &&
          typeof sha256 === 'string' && /^[a-f0-9]{64}$/.test(sha256) ? { firstContext: { length, sha256 } } : {}),
      };
    } finally {
      await file.close();
    }
  } catch {
    return null;
  }
}

export async function writeGrokFeed(ref: SessionRef, sessionId: string, items: readonly FeedItem[],
  firstContext?: GrokContextStamp): Promise<void> {
  const file = fileOf(ref);
  const data = JSON.stringify({ version: 2, sessionId, items, firstContext });
  if (Buffer.byteLength(data) > CACHE_LIMIT) return;
  await mkdir(path.dirname(file), { recursive: true });
  const temporary = `${file}.${randomUUID()}.tmp`;
  try {
    const handle = await open(temporary, 'wx', 0o600);
    try {
      await handle.writeFile(data);
    } finally {
      await handle.close();
    }
    await rename(temporary, file);
  } finally {
    await rm(temporary, { force: true });
  }
}
