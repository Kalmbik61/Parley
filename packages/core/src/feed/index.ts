/** Лента вида «Chat» (план 2026-10-01, Task 1): модель, редьюсер событий хуков, разбор журнала. */

export {
  FEED_AGENT_CHILDREN,
  FEED_AGENT_TEXT_LIMIT,
  FEED_CHILD_INPUT_LIMIT,
  FEED_CHILD_RESULT_LIMIT,
  FEED_IMAGE_MAX_BYTES,
  FEED_IMAGE_MAX_TOTAL_BYTES,
  FEED_IMAGE_MIME_LIMIT,
  FEED_IMAGE_PATH_LIMIT,
  FEED_IMAGE_SWEEP_MS,
  FEED_IMAGE_TTL_MS,
  FEED_IMAGES_PER_CALL,
  FEED_INPUT_LIMIT,
  FEED_MAIL_TEXT_LIMIT,
  FEED_PATCH_LINES,
  FEED_RESULT_LIMIT,
  FEED_TEXT_LIMIT,
} from './types.js';
export type {
  FeedAgent,
  FeedAgentStatus,
  FeedCard,
  FeedCardState,
  FeedDecision,
  FeedError,
  FeedImageRef,
  FeedItem,
  FeedMail,
  FeedMailLetter,
  FeedNotice,
  FeedNoticeData,
  FeedPatchHunk,
  FeedPermissionCard,
  FeedPermissionOption,
  FeedPermissionPreview,
  FeedPlanCard,
  FeedPrompt,
  FeedQuestion,
  FeedQuestionCard,
  FeedQuestionField,
  FeedQuestionOption,
  FeedQuestionValue,
  FeedState,
  FeedStream,
  FeedText,
  FeedMcpOutcome,
  FeedTool,
  FeedToolResponse,
  FeedToolStatus,
  FeedTurn,
  FeedUpdate,
} from './types.js';
export {
  applyDecision,
  applyHookEvent,
  closeFeedTurn,
  failDeadAgents,
  emptyFeedState,
  finishTool,
  newText,
  newTool,
  parseTaskNotification,
  settleCards,
} from './reduce.js';
export { textPairToHunks } from './patch.js';
export { mailFromInline, mailFromTool } from './mail.js';
export type { MailJournalEntry } from './mail-seed.js';
export { stashFeedImages } from './images.js';
export { feedFromTranscript, interruptedAt, retryFromTranscript } from './from-transcript.js';
export type { FeedFromTranscriptOptions } from './from-transcript.js';
export { isHookNoise } from './noise.js';
export { turnActive } from './turn.js';
export { applyCodexRecords, CODEX_HISTORY_IN_TERMINAL, CODEX_HISTORY_MESSAGE, commandText, emptyCodexCursor, feedFromCodexRollout } from './codex/apply-codex.js';
export type { CodexCursor } from './codex/apply-codex.js';
export { parseRolloutLine, rolloutRecordOf } from './codex/rollout-record.js';
export type { RolloutRecord } from './codex/rollout-record.js';
export { codexAgentMeta, emptyCodexAgentMeta, withCodexAgentMeta } from './codex/codex-agents.js';
export type { CodexAgentMeta } from './codex/codex-agents.js';
export { applyCodexHookEvent, CODEX_EARLY_TOOLS, CODEX_HOOK_EVENTS } from './codex/apply-codex-hook.js';
export type { CodexHookEvent } from './codex/apply-codex-hook.js';
export { applyCodexTerminalPrompt } from './codex/apply-terminal-prompt.js';
export { codexPromptKey, recogniseCodexPrompt, recogniseCodexStartupPrompt } from './codex/terminal-prompt.js';
export type { CodexPrompt, CodexPromptOption } from './codex/terminal-prompt.js';
export { applyQwenRecords, emptyQwenCursor, feedFromQwenTranscript } from './qwen/apply-qwen.js';
export type { QwenCursor, QwenUsage } from './qwen/apply-qwen.js';
export { parseQwenLine, qwenRecordOf, splitQwenChunk } from './qwen/transcript-record.js';
export type { QwenRecord } from './qwen/transcript-record.js';
