import { z } from 'zod';
import type { DispatchReason, DispatchState, DispatchTarget, DispatchTrigger } from '@parley/core';
import { parleyAgentsMethodSchemas } from './parley-agents.js';

/** Local `hello` feature flag: the host exposes the board dispatcher. Never in the remote `hello`. */
export const BOARD_DISPATCH_FEATURE = 'board-dispatch';

const project = z.string().min(1).max(32768);
const cardId = z.string().regex(/^b-\d{3,}$/).max(512);
const workId = z.string().regex(/^w-\d+$/).max(128);
const rowId = z.string().regex(/^bd\d+$/).max(128);
const text = z.string().max(65536);
const iso = z.string().max(128);

export const dispatchState = z.enum([
  'waiting', 'starting', 'running', 'needs-you', 'returning', 'capturing', 'done', 'failed', 'cancelled', 'expired',
]);
export const dispatchReason = z.enum([
  'limit-hour', 'limit-alive', 'limit-work', 'spacing',
  'start-failed', 'provider-unavailable', 'role-missing', 'recipe-gone', 'taken-elsewhere', 'card-gone', 'work-unavailable',
  'session-closed', 'room-archived',
  'reported-failed', 'cannot-wake', 'silent', 'room-no-lead', 'plan-cancelled', 'vendor-error',
  'done-without-card', 'overdue', 'waited-too-long', 'attempts-used', 'retries-used', 'return-failed',
  'previous-run-open',
  'asked-approval', 'asked-question', 'sign-in', 'limit', 'time-limit', 'capture-failed', 'branch-exists', 'interrupted',
]);
export const dispatchTrigger = z.enum(['delegate', 'run', 'schedule', 'rule:in-progress', 'rule:review']);
export const dispatchTarget = z.union([
  z.strictObject({ kind: z.literal('role'), role: z.string().min(1).max(512) }),
  z.strictObject({ kind: z.literal('recipe'), recipeId: z.string().min(1).max(512) }),
]);

const agentFields = parleyAgentsMethodSchemas['agents.save'].shape;
const dispatchAgent = z.strictObject({
  stem: agentFields.stem,
  name: agentFields.name,
  color: agentFields.color.unwrap(),
  mode: agentFields.mode.unwrap(),
});

/**
 * A dispatcher record as the window sees it: no internal counters (`retries`, `ackAt`, `returnTo`, `returnTries`, `seenResult`,
 * `seenSummaryHash`) and no copy internals (`copyPath`, `copyBase`, `captureAt`). `branch` and `filesChanged` are the result of an
 * `own` agent: the branch in the project (or the `refs/parley/…` ref when the branch already existed) and the changed file count.
 */
export const dispatchView = z.strictObject({
  id: rowId, cardProjectPath: project, workProjectPath: project, cardId, workId,
  trigger: dispatchTrigger, target: dispatchTarget, provider: z.string().max(128), model: z.string().max(512).nullable(),
  worktree: z.boolean(), prompt: text, state: dispatchState, reason: dispatchReason.nullable(), detail: text,
  startAt: iso, attempts: z.number().int().min(0), label: z.string().max(4096).nullable(), runRef: z.string().max(512).nullable(),
  lastSeenAt: iso.nullable(), doneAt: iso.nullable(), createdAt: iso, updatedAt: iso,
  agent: dispatchAgent.nullable().optional(),
  /** Only while `returning`: why the card is still held, once the run has failed to stop for a minute. */
  held: text.optional(),
  branch: z.string().max(4096).nullable().optional(), filesChanged: z.number().int().min(0).nullable().optional(),
});
export type DispatchView = z.infer<typeof dispatchView>;

type Equal<A, B> = (<T>() => T extends A ? 1 : 2) extends (<T>() => T extends B ? 1 : 2) ? true : false;
/** Compile-time pins: the wire enums stay equal to the core types. */
export const dispatchTypesMatchCore: [
  Equal<z.infer<typeof dispatchState>, DispatchState>,
  Equal<z.infer<typeof dispatchReason>, DispatchReason>,
  Equal<z.infer<typeof dispatchTrigger>, DispatchTrigger>,
  Equal<z.infer<typeof dispatchTarget>, DispatchTarget>,
] = [true, true, true, true];

const target = z.union([
  z.strictObject({ kind: z.literal('role'), role: z.string().min(1).max(512) }),
  z.strictObject({ kind: z.literal('recipe'), recipeId: z.string().min(1).max(512) }),
]);

export const boardDispatchMethodSchemas = {
  'board.dispatch.list': z.strictObject({ projectPath: project }),
  'board.dispatch.delegate': z.strictObject({
    projectPath: project, workProjectPath: project, cardId, workId, target,
    provider: z.string().min(1).max(128), model: z.string().max(512).nullable(), worktree: z.boolean(),
  }),
  'board.dispatch.cancel': z.strictObject({ rowId }),
  'board.dispatch.startRule': z.strictObject({ cardId, projectPath: project.optional() }),
  'board.dispatch.startNow': z.strictObject({ rowId }),
  'board.dispatch.retry': z.strictObject({ rowId }),
  'board.dispatch.keepWaiting': z.strictObject({ rowId }),
  'board.dispatch.clear': z.strictObject({ rowId }),
  'board.dispatch.resultDiff': z.strictObject({ rowId }),
};
export type BoardDispatchMethodName = keyof typeof boardDispatchMethodSchemas;
export type BoardDispatchMethodParams<M extends BoardDispatchMethodName> = z.infer<(typeof boardDispatchMethodSchemas)[M]>;
export type BoardDispatchMethodResults = {
  'board.dispatch.list': DispatchView[];
  'board.dispatch.delegate': DispatchView;
  'board.dispatch.cancel': DispatchView;
  'board.dispatch.startRule': DispatchView;
  'board.dispatch.startNow': DispatchView;
  'board.dispatch.retry': DispatchView;
  'board.dispatch.keepWaiting': DispatchView;
  'board.dispatch.clear': DispatchView;
  'board.dispatch.resultDiff': { files: string[]; patch: string; truncated: boolean };
};
export interface BoardDispatchEvents { 'board.dispatch.changed': { projectPath: string } }
