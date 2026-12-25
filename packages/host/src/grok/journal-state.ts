/**
 * The state of the conversation behind a native Grok journal, from the records of the current process: is a turn
 * running, which dialog of the TUI waits for the human, is the Parley MCP server connected (plan 2026-12-05, T2;
 * facts 8, 10–13, 17). Records stamped before the process started belong to an earlier one and say nothing now.
 */

import type { NativeFailure } from '../activity/activity-service.js';
import type { GrokJournalBatch } from './journal.js';

/** `permission_requested` that stays unresolved this long is a prompt on screen: auto-allowed ones close in 0–3 ms. */
export const GROK_PERMISSION_WAIT_MS = 250;

export interface GrokDialog {
  kind: 'permission' | 'question' | 'plan';
  toolName: string;
  toolCallId?: string;
  since: string;
}

/** A tool call that has not ended, with what its latest records say about it. */
export interface GrokCall {
  name: string;
  kind: string | undefined;
  at: number;
  title?: string;
  input?: Record<string, unknown>;
  content?: unknown[];
}

/** `permission_requested` without `permission_resolved`; `readAt` is the host clock when the record was read. */
export interface GrokPermission {
  toolName: string;
  since: string;
  readAt: number;
  /** Set on the record when `permission_resolved` takes it out of the conversation. */
  decision?: string;
}

export interface GrokConversation {
  readonly startedAt: number;
  turnOpen: boolean;
  /** The last `turn_started` or `turn_ended`: an older call cannot wait any more, however late it is read. */
  boundary: number;
  /** How many turns this reading has seen start. */
  turns: number;
  parley: boolean;
  /** Tool calls without a closing `tool_call_update`, in the order they appeared. */
  calls: Map<string, GrokCall>;
  closed: Set<string>;
  permissions: GrokPermission[];
  /** The provider error of the last turn (`turn_completed`, `stop_reason: error`), until it is reported or a turn starts. */
  failure?: NativeFailure;
}

const string = (value: unknown) => typeof value === 'string' ? value : undefined;
const record = (value: unknown): Record<string, unknown> =>
  value !== null && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {};

export function newGrokConversation(startedAt: number): GrokConversation {
  return { startedAt, turnOpen: false, boundary: 0, turns: 0, parley: false, calls: new Map(), closed: new Set(), permissions: [] };
}

function failureOf(update: Record<string, unknown>, at: string): NativeFailure {
  const error = record(update.error);
  const data = record(error.data);
  const code = data.http_status ?? error.code;
  const turnId = string(update.prompt_id);
  return { at, error: typeof code === 'number' ? String(code) : 'error', text: string(data.message) ?? string(error.message) ?? '',
    ...(turnId === undefined ? {} : { turnId }) };
}

/** Applies new records and returns the turn steps in the order of `events.jsonl`. */
export function applyGrokBatch(state: GrokConversation, batch: GrokJournalBatch, now: number): Array<'working' | 'ended'> {
  const steps: Array<'working' | 'ended'> = [];
  for (const event of batch.events) {
    const ts = string(event.ts) ?? '';
    const time = Date.parse(ts);
    if (!(time >= state.startedAt)) continue;
    if (event.type === 'turn_started' || event.type === 'turn_ended') {
      state.turnOpen = event.type === 'turn_started';
      if (state.turnOpen) {
        state.turns++;
        delete state.failure;
      }
      state.boundary = time;
      state.permissions = [];
      for (const [id, call] of state.calls) if (call.at <= time) state.calls.delete(id);
      steps.push(state.turnOpen ? 'working' : 'ended');
    } else if (event.type === 'permission_requested') {
      state.permissions.push({ toolName: string(event.tool_name) ?? 'Tool', since: ts, readAt: now });
    } else if (event.type === 'permission_resolved') {
      const at = state.permissions.findIndex(item => item.toolName === (string(event.tool_name) ?? 'Tool'));
      if (at >= 0) state.permissions.splice(at, 1)[0]!.decision = string(event.decision) ?? '';
    } else if (event.type === 'mcp_server_connected' && event.server_name === 'parley') {
      state.parley = true;
    }
  }
  for (const { frame, at } of batch.updates) {
    const { update } = frame;
    if (update.sessionUpdate === 'turn_completed' && update.stop_reason === 'error') {
      const time = Date.parse(at);
      // The two files are read apart: an error older than the turn that has started since is over.
      if (time >= state.startedAt && !(state.turnOpen && time < state.boundary)) state.failure = failureOf(update, at);
      continue;
    }
    if (update.sessionUpdate !== 'tool_call' && update.sessionUpdate !== 'tool_call_update') continue;
    const id = string(update.toolCallId);
    const time = Date.parse(at);
    if (id === undefined || !(time >= state.startedAt)) continue;
    if (update.status === 'completed' || update.status === 'failed') {
      state.calls.delete(id);
      state.closed.add(id);
      continue;
    }
    if (time <= state.boundary || state.closed.has(id)) continue;
    const tool = record(record(update._meta)['x.ai/tool']);
    const known = state.calls.get(id);
    const title = string(update.title) ?? known?.title;
    const input = update.rawInput == null ? known?.input : record(update.rawInput);
    const content = Array.isArray(update.content) ? update.content : known?.content;
    state.calls.set(id, {
      name: string(tool.name) ?? known?.name ?? 'Tool', kind: string(tool.kind) ?? known?.kind, at: known?.at ?? time,
      ...(title === undefined ? {} : { title }), ...(input === undefined ? {} : { input }),
      ...(content === undefined ? {} : { content }),
    });
  }
  return steps;
}

/** The TUI shows a free composer while the journal keeps the turn open: that turn was abandoned. */
export function abandonGrokTurn(state: GrokConversation): void {
  state.turnOpen = false;
  state.permissions = [];
}

/** The dialog of the TUI that waits for the human now. */
export function grokDialog(state: GrokConversation, now: number): GrokDialog | undefined {
  const permission = state.permissions.find(item => now - item.readAt >= GROK_PERMISSION_WAIT_MS);
  if (permission !== undefined) {
    const call = [...state.calls].reverse().find(([, item]) => item.name === permission.toolName);
    return { kind: 'permission', toolName: permission.toolName, since: permission.since,
      ...(call === undefined ? {} : { toolCallId: call[0] }) };
  }
  // These two log an auto-resolved permission and then wait in a dialog of their own (fact 13).
  for (const [id, call] of state.calls) {
    const kind = call.kind === 'ask_user' ? 'question' : call.kind === 'exit_plan' ? 'plan' : undefined;
    if (kind !== undefined) return { kind, toolName: call.name, toolCallId: id, since: new Date(call.at).toISOString() };
  }
  return;
}
