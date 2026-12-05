import { z } from 'zod';
import type { FeedCard, FeedCardState } from '@parley/core';
import type { SessionRef } from './types.js';

export const GROK_CHAT_FEATURE = 'grok-chat';
/** Chat and Terminal of a Grok session share one native TUI: the Chat is read from its journal. Not on Windows. */
export const GROK_SHARED_TERMINAL_FEATURE = 'grok-shared-terminal';

export const grokGeneration = z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER);
export const grokChoiceId = z.string().min(1).max(1024);
export const grokModeId = z.enum(['default', 'plan']);
export type GrokModeId = z.infer<typeof grokModeId>;
export const grokOwner = z.enum(['chat', 'terminal']);
export type GrokOwner = z.infer<typeof grokOwner>;

const choice = z.object({ value: grokChoiceId, name: z.string(), description: z.string().nullish() });
const group = z.object({ group: grokChoiceId, name: z.string(), options: z.array(choice) });
export const grokConfigOption = z.object({
  id: grokChoiceId,
  name: z.string(),
  category: z.string().nullish(),
  type: z.literal('select'),
  currentValue: grokChoiceId,
  options: z.array(z.union([choice, group])),
});
export type GrokConfigOption = z.infer<typeof grokConfigOption>;

export interface GrokSessionState {
  generation: number;
  sessionId: string | null;
  owner: GrokOwner | 'switching';
  busy: boolean;
  currentModeId: string | null;
  modes: GrokModeId[];
  configOptions: GrokConfigOption[];
}

/** Desktop-only action from a live Grok member. This is not a room letter. */
export interface GrokRoomAction {
  sessionId: string;
  card: FeedCard;
}

export interface GrokMethodResults {
  'grok.getState': GrokSessionState | null;
  'grok.setMode': GrokSessionState;
  'grok.setConfigOption': GrokSessionState;
  'grok.setOwner': GrokSessionState;
  'grok.interrupt': { ok: true };
  'grok.roomActions': { actions: GrokRoomAction[] };
  'grok.decideRoomAction': { applied: boolean; state: FeedCardState };
}

export interface GrokStateChanged {
  ref: SessionRef;
  state: GrokSessionState | null;
}
