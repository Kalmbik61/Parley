/**
 * The card of a dialog of a native Grok TUI (plan 2026-12-05, T4): what it asks comes from the journal, which key
 * answers it — from the menu on screen. A card without a recognized menu is answered in Terminal.
 */

import { FEED_INPUT_LIMIT, newTool, type FeedCard, type FeedDecision, type FeedPermissionOption,
  type FeedPermissionPreview, type FeedQuestion } from '@parley/core';
import { FEED_DECISION_ANSWERS } from '@parley/protocol';
import type { GrokCall, GrokDialog } from './journal-state.js';
import type { GrokPlanFile } from './journal.js';
import { grokMenu } from './native-screen.js';

/** The ids of the cards of a journal start so (`grokCardId` of the journal run). */
export const GROK_JOURNAL_CARD = 'grok:journal:card:';

export interface GrokInteraction {
  /** `toolUseId` is the id of the call as the journal writes it. */
  card: FeedCard;
  /** The recognized menu: the key that says a decision, or nothing when no single key says it. */
  menu?: { fingerprint: string; key(decision: FeedDecision): string | undefined };
}

const string = (value: unknown) => typeof value === 'string' ? value : undefined;
const record = (value: unknown): Record<string, unknown> =>
  value !== null && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {};
const limit = (value: string) => value.slice(0, FEED_INPUT_LIMIT);
/** The screen wraps and pads: texts are compared without their spaces. */
const compact = (value: string) => value.replace(/\s+/g, '');
/** `(Parley) Get Map` and `parley__get_map` name one tool: compared by letters and digits alone. */
const letters = (value: string) => value.toLowerCase().replace(/[^\p{L}\p{N}]/gu, '');

/** An MCP tool is called through `use_tool`: the journal names it in the input, or in the title of a later update. */
function mcpToolName(call: GrokCall | undefined): string | undefined {
  if (call?.name !== 'use_tool') return;
  return string(call.input?.tool_name) ?? (call.title !== undefined && call.title !== call.name ? call.title : undefined);
}

export const grokRequestId = (dialog: GrokDialog) => dialog.kind === 'permission'
  ? `permission:${dialog.toolCallId ?? `${dialog.since}:${dialog.toolName}`}`
  : dialog.toolCallId ?? `${dialog.since}:${dialog.toolName}`;

export function grokQuestions(value: unknown): FeedQuestion[] | undefined {
  if (!Array.isArray(value) || value.length === 0 || value.length > FEED_DECISION_ANSWERS) return;
  const questions: FeedQuestion[] = [];
  for (const item of value) {
    const entry = record(item);
    const question = string(entry.question);
    if (question === undefined || !Array.isArray(entry.options)) return;
    const options = entry.options.map(record);
    if (options.some(option => typeof option.label !== 'string')) return;
    questions.push({ question: limit(question), header: null, multiSelect: entry.multiSelect === true,
      options: options.map(option => ({ label: limit(option.label as string),
        description: typeof option.description === 'string' ? limit(option.description) : null })) });
  }
  return questions;
}

function permissionPreview(content: readonly unknown[] | undefined): FeedPermissionPreview[] {
  return (content ?? []).flatMap((value) => {
    const block = record(value);
    return block.type === 'diff' && typeof block.path === 'string' && typeof block.newText === 'string'
      ? [{ type: 'diff' as const, path: limit(block.path), newText: limit(block.newText),
        oldText: typeof block.oldText === 'string' ? limit(block.oldText) : null }]
      : [];
  });
}

const permissionKind = (name: string): FeedPermissionOption['kind'] =>
  name === 'Yes, proceed' || name === 'Yes' ? 'allow_once' : name === 'No, reject' ? 'reject_once' : 'allow_always';

export function grokInteraction(dialog: GrokDialog, call: GrokCall | undefined, plan: GrokPlanFile | undefined,
  view: readonly string[]): GrokInteraction {
  const id = GROK_JOURNAL_CARD + grokRequestId(dialog);
  const base = { at: dialog.since, id, cardId: id, state: 'pending' as const, toolUseId: dialog.toolCallId ?? null, toolInput: {} };
  const seen = grokMenu(view);

  if (dialog.kind === 'question') {
    const questions = grokQuestions(call?.input?.questions);
    const card: FeedCard = { ...base, kind: 'question', toolName: 'AskUserQuestion',
      questions: questions ?? [{ question: limit(call?.title ?? dialog.toolName), header: null, options: [], multiSelect: false }] };
    const only = questions?.length === 1 && !questions[0]!.multiSelect ? questions[0] : undefined;
    const labels = only?.options.map(option => option.label) ?? [];
    // The same question with the same labels in the same order: a digit then means the option of the journal.
    if (seen?.kind !== 'question' || only === undefined || compact(seen.question) !== compact(only.question)
      || new Set(labels).size !== labels.length || seen.options.length !== labels.length
      || !seen.options.every((option, index) => option.name === labels[index] || option.name.startsWith(`${labels[index]}  `))) {
      return { card };
    }
    return { card, menu: { fingerprint: seen.fingerprint, key(decision) {
      if (decision.kind !== 'question' || decision.values !== undefined || Object.keys(decision.answers).length !== 1) return;
      return seen.options[labels.indexOf(decision.answers[only.question]!)]?.key;
    } } };
  }

  if (dialog.kind === 'plan') {
    const card: FeedCard = { ...base, kind: 'plan', toolName: 'ExitPlanMode', plan: plan?.text ?? '', planFilePath: null,
      review: { revision: 1 }, ...(plan?.truncated ? { truncated: true } : {}) };
    // A plan that Chat cannot show whole is approved where it can be read.
    if (seen?.kind !== 'plan' || plan === undefined || plan.truncated || plan.text.trim() === '') return { card };
    return { card, menu: { fingerprint: seen.fingerprint, key: decision =>
      decision.kind === 'plan-review' && decision.action === 'approve' ? seen.options[0]!.key : undefined } };
  }

  const mcp = mcpToolName(call);
  const tool = newTool(id, limit(mcp ?? call?.title ?? dialog.toolName), mcp === undefined ? call?.input ?? {} : record(call?.input?.tool_input),
    dialog.since, null);
  const command = string(call?.input?.command);
  // Only a menu that shows the command, or the MCP tool, of this call is answered: another prompt may be the one on screen.
  const menu = seen?.kind === 'permission' && (command !== undefined ? compact(seen.body) === compact(command)
    : mcp !== undefined && seen.mcp !== undefined && letters(seen.mcp) === letters(mcp)) ? seen : undefined;
  const options: FeedPermissionOption[] = menu?.options.map(option => {
    const kind = permissionKind(option.name);
    return { optionId: limit(`${kind}:${option.name}`), name: limit(option.name), kind };
  }) ?? [];
  const preview = permissionPreview(call?.content);
  const card: FeedCard = { ...base, kind: 'permission', toolName: tool.name, toolInput: tool.input, suggestions: [],
    notified: false, ...(tool.truncated === true ? { truncated: true } : {}),
    ...(menu === undefined ? {} : { permissionOptions: options }),
    ...(preview.length === 0 ? {} : { permissionPreview: preview }) };
  if (menu === undefined) return { card };
  return { card, menu: { fingerprint: menu.fingerprint, key(decision) {
    if (decision.kind !== 'permission' || decision.message !== undefined) return;
    const allow = decision.behavior === 'allow';
    const kind = !allow ? 'reject_once' : decision.always === true ? 'allow_always' : 'allow_once';
    const at = options.findIndex(option => decision.optionId === undefined ? option.kind === kind
      : option.optionId === decision.optionId && option.kind.startsWith(allow ? 'allow_' : 'reject_')
        && (decision.always !== true || option.kind === 'allow_always'));
    return menu.options[at]?.key;
  } } };
}
