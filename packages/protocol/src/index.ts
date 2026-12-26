export { PROTOCOL_VERSION } from './version.js';
export { WorksMailStateAssembler, worksMailStateRequest } from './works-mail-state.js';
export type { WorksMailState, WorksMailStateApplied, WorksMailStateIdentity, WorksMailStateField, WorksMailStateRecord, WorksMailStatePage, WorksMailStateResult, WorksMailStateFailureReason } from './works-mail-state.js';
export { HOST_ERROR_REASONS, PROVIDER_CHECK_REASONS, refKey } from './types.js';
export type {
  EffortOption,
  ErrorCode,
  FeedCardState,
  FeedDecision,
  FeedItem,
  HealthSample,
  HostDiagnostics,
  HostDiagnosticsSession,
  HostErrorReason,
  HostNotice,
  CompactionPhase,
  LimitWindow,
  LiveMetrics,
  UsageSegment,
  LiveTask,
  MailWait,
  ModelOption,
  Capabilities,
  CapabilityAgent,
  CapabilityCommand,
  CapabilitySkill,
  CapabilitySource,
  CapacitySnapshot,
  CliStatus,
  CliUpdate,
  CompactResult,
  NoticeKind,
  PendingLetter,
  ProfileStatus,
  ProtocolError,
  ProviderCheck,
  ProviderCheckReason,
  ProviderLimits,
  RoomsMailEvent,
  RoomsMailRoom,
  SendReason,
  SendResult,
  SessionRef,
  WorksSnapshot,
} from './types.js';
export { EFFORT_TOKEN_RE, METHODS, NOTIFICATIONS, permissionModeChoice, sessionRef } from './methods.js';
export {
  CODEX_FEED_MIN_VERSION,
  FEED_AGENT_CHILDREN,
  FEED_AGENT_TEXT_LIMIT,
  FEED_DECISION_ANSWERS,
  FEED_DECISION_ANSWER_LIMIT,
  FEED_DECISION_MESSAGE_LIMIT,
  FEED_CODEX_FEATURE,
  FEED_QWEN_FEATURE,
  QWEN_FEED_MIN_VERSION,
  FEED_OPENCODE_FEATURE,
  OPENCODE_FEED_MIN_VERSION,
  FEED_RESYNC_FEATURE,
  FEED_MAIL_FEATURE,
  FEED_MAIL_TEXT_LIMIT,
  FEED_IMAGE_MIME_LIMIT,
  FEED_IMAGE_PATH_LIMIT,
  FEED_IMAGES_PER_CALL,
  FEED_INPUT_LIMIT,
  FEED_MIN_VERSION,
  FEED_PATCH_LINES,
  FEED_RESULT_LIMIT,
  FEED_SCHEMA_VERSION,
  FEED_TEXT_LIMIT,
  feedCardState,
  feedDecision,
  feedDecisions,
  feedItem,
} from './feed.js';
export type { FeedConversation, FeedDecisions, FeedHistorySegment } from './feed.js';
export { FEED_PROGRESS_ID_LIMIT, FEED_PROGRESS_RECENT_LIMIT, FEED_PROGRESS_MAX_BYTES, FEED_PROGRESS_RETRY_AFTER_MAX_MS, progressLine, progressResult } from './feed-progress.js';
export type { ProgressLine, ProgressResult, ProgressRateLimitData } from './feed-progress.js';
export type {
  MethodName,
  NotificationName,
  Params,
  PermissionModeChoice,
  Result,
  Results,
} from './methods.js';
export type { SessionProcess, SessionProcessesSnapshot } from './processes.js';
export type { EventData, EventName, Events, TerminalStatus } from './events.js';
export {
  BadFrameError,
  LineDecoder,
  LineTooLongError,
  MAX_LINE_BYTES,
  encodeLine,
  parseIncoming,
} from './framing.js';
export type {
  EventMessage,
  Incoming,
  NotificationMessage,
  RequestMessage,
  ResponseMessage,
} from './framing.js';

export { capabilityProvider, capabilityScope, capabilityDiagnostic, capabilityPresence, capabilityRow, capabilityColumn, capabilitySnapshot } from './capability-snapshot.js';
export type { CapabilityProvider, CapabilityScope, CapabilityDiagnostic, CapabilityPresence, CapabilityRow, CapabilityColumn, CapabilitySnapshot } from './capability-snapshot.js';

export type { RoleList, RoleSummary, SessionRole } from '@parley/core';

export { capabilityMcpInput, capabilityMcpWriteScope, capabilityMcpAdd, capabilityMcpTarget, capabilityActionResult } from './capability-actions.js';
export type { CapabilityMcpInput, CapabilityMcpAdd, CapabilityMcpTarget, CapabilityActionResult } from './capability-actions.js';

// Сводка поиска MCP-серверов у провайдеров (план 2026-12-04, задача T3.7).
export { mcpDiscoverRequest } from './mcp-discover.js';
export type { McpDiscoverParams, McpDiscoverResult, McpDiscoveryDiagnostic, McpDiscoveryRow } from './mcp-discover.js';

// Проверка подключения, копирование, перенос и возврат записи (план 2026-12-04, T4.1–T4.2).
export { mcpImportRequest, mcpMoveRequest, mcpOriginSchema, mcpProbeRequest, mcpRecordDraftSchema, mcpReturnRequest, mcpTransportSchema, mcpRecordIdRequest, mcpSaveRequest, mcpSetEnabledRequest, mcpSignInRequest } from './mcp-probe.js';
export type { McpCheck, McpRegistryEntry, McpImportParams, McpImportResult, McpMoveParams, McpMoveResult, McpOriginParams, McpProbeParams, McpProbeResult, McpRecordDraft, McpReturnParams, McpReturnResult } from './mcp-probe.js';
export { capabilityActionReason, capabilityActionAvailability, capabilityMcpActions, capabilityMcpAddAvailability } from './capability-snapshot.js';
export type { CapabilityActionReason, CapabilityActionAvailability, CapabilityMcpActions, CapabilityMcpAddAvailability } from './capability-snapshot.js';

export { COMPACT_MAX_INSTRUCTIONS, COMPACT_WORKS_FEATURE, LEGACY_SNAPSHOT_MAX_BYTES, ROOMS_MAIL_FEATURE, WORKTREE_HOLDS_FEATURE, contextPageMethodSchemas } from './context-pages.js';
export type { ContextPageMethodName, ContextPageMethodParams, ContextPageMethodResults } from './context-pages.js';

export {
  WORKS_SYNC_FEATURE,
  WORKS_SYNC_PAGE_BYTES,
  WORKS_SYNC_PAGE_BYTES_FALLBACK,
  WORKS_SYNC_INFLIGHT,
  WORKS_SYNC_SLICE_MS,
  WORKS_SYNC_PIN_IDLE_MS,
  WORKS_SYNC_STALE_MS,
  WORKS_SYNC_ENCODED_CACHE_BYTES,
  WORKS_SYNC_JOURNAL_COMMITS,
  WORKS_SYNC_JOURNAL_BYTES,
  WorksSyncReducer,
  worksSyncRequest,
  worksSyncNamedRows,
} from './works-sync.js';
export type {
  WorksSyncApplyOutcome,
  WorksSyncCommitInfo,
  WorksSyncInvalidated,
  WorksSyncPage,
  WorksSyncRecord,
  WorksSyncRejectReason,
  WorksSyncResetReason,
  WorksSyncResetRequired,
  WorksSyncResult,
  WorksSyncRootsChange,
  WorksSyncSurfaceBatch,
  WorksSyncSurfaceStatus,
  WorksSyncTransaction,
  WorksSyncView,
  WorksSyncWorkKey,
} from './works-sync.js';

export { BACKLOG_SNAPSHOT_MAX_BYTES, backlogAuthor, backlogChanged, backlogDiagnostic, backlogErrorCode, backlogFileChoice, backlogItem, backlogMethodSchemas, backlogPrepareTakeResult, backlogInboxResult, backlogRule, backlogSnapshot, backlogState, backlogSuggestion, backlogTransferResult } from './backlog.js';
export { BOARD_DISPATCH_FEATURE, boardDispatchMethodSchemas, dispatchReason, dispatchState, dispatchTarget, dispatchTrigger, dispatchView } from './board-dispatch.js';
export type { BoardDispatchEvents, BoardDispatchMethodName, BoardDispatchMethodParams, BoardDispatchMethodResults, DispatchView } from './board-dispatch.js';
export { FLOW_TASKS_FEATURE, taskAttachment, taskBulkResult, taskCard, taskCloseKind, taskCycle, taskCycleFinishResult, taskCyclePreviewResult, taskCycleReportResult, taskCycleResult, taskErrorCode, taskEvent, taskEventKind, taskFileErrorCode, taskGetResult, taskGoalsResult, taskAttentionItem, taskAttentionKind, taskNeedsResult, taskUpdatesResult, goalAssessment, taskGoal, taskCyclesResult, taskHistoryResult, taskListResult, taskMethodSchemas, taskOrderVersions, taskPriority, taskRemoveResult, taskView, taskViewSettings, taskViewsResult, tasksChanged } from './tasks.js';
export { taskFlowMethodSchemas } from './task-flow.js';
export type { TaskFlowAgentView, TaskFlowAttemptView, TaskFlowDiscussion, TaskFlowCheck, TaskFlowCopyRemoval, TaskFlowErrorCode, TaskFlowMethodName, TaskFlowMethodParams, TaskFlowMethodResults, TaskFlowView } from './task-flow.js';
export { taskExternalChange, taskStoreMode, taskTransitionBlockerCode, taskTransitionCheck, taskTransitionMethodSchemas, taskTransitionNoticeCode, taskTransitionProblemCode, taskTransitionReceipt, taskTransitionRunResult, taskTransitionState } from './task-transition.js';
export type { TaskExternalChange, TaskTransitionCheck, TaskTransitionMethodName, TaskTransitionMethodParams, TaskTransitionMethodResults, TaskTransitionState } from './task-transition.js';
export type { TaskAttachment, TaskErrorCode, TaskEvents, TaskEventView, TaskFileErrorCode, TaskMethodName, TaskMethodParams, TaskMethodResults } from './tasks.js';
export type { BacklogAuthor, BacklogChanged, BacklogDiagnostic, BacklogErrorCode, BacklogFileChoice, BacklogMethodName, BacklogMethodParams, BacklogMethodResults, BacklogRule, BacklogSnapshot, BacklogState } from './backlog.js';

export { capabilityPluginActions } from './capability-snapshot.js';
export type { CapabilityPluginActions } from './capability-snapshot.js';
export { CAPABILITY_PLUGIN_RESPONSE_BYTES, capabilityPluginCatalogRequest, capabilityPluginDetailsRequest, capabilityPluginInstallRequest, capabilityPluginTargetRequest,
  capabilityPluginUninstallRequest, capabilityPluginMarketplaceRequest, capabilityPluginComposition, capabilityPluginSummary,
  capabilityPluginCatalogResponse, capabilityPluginDetailsResponse, capabilityPluginResult, capabilityPluginMethodSchemas } from './capability-plugin-actions.js';
export type { CapabilityPluginCatalogRequest, CapabilityPluginDetailsRequest, CapabilityPluginInstallRequest, CapabilityPluginTargetRequest,
  CapabilityPluginUninstallRequest, CapabilityPluginMarketplaceRequest, CapabilityPluginSummary, CapabilityPluginResult,
  CapabilityPluginCatalogResponse, CapabilityPluginDetailsResponse, CapabilityPluginMethodResults } from './capability-plugin-actions.js';

export { planMethodSchemas, planDraft, planEvidence, planActionResult, planEffectsSummary, roomMode } from './plan-actions.js';
export type { PlanMethodName, PlanMethodParams, PlanMethodResults, PlanActionResult } from './plan-actions.js';

export { capabilitySkillActions } from './capability-snapshot.js';
export { capabilitySkillTarget, capabilitySkillResult, capabilitySkillMethodSchemas } from './capability-skill-actions.js';
export type { CapabilitySkillTarget, CapabilitySkillResult, CapabilitySkillMethodResults } from './capability-skill-actions.js';

export { DECISIONS_LIST_MAX_LIMIT, DECISIONS_LIST_DEFAULT_LIMIT, DECISION_FILE_NAME, decisionState, decisionRef, decisionListErrorCode,
  decisionsListResult, historyState, historyDiagnostic, roomHistoryStatus, historyErrorCode, journalMethodSchemas } from './journal.js';
export type { DecisionRef, DecisionsListResult, RoomHistoryStatusView, JournalMethodName, JournalMethodParams, JournalMethodResults } from './journal.js';

export { MEMORY_SNAPSHOT_MAX_BYTES, memoryKind, memoryDiagnostic, memoryItemView, memorySuggestionView, memoryUndoView, memorySnapshot, memoryMethodSchemas } from './memory.js';
export type { MemoryItemView, MemorySuggestionView, MemoryUndoView, MemorySnapshot, MemoryMethodName, MemoryMethodParams, MemoryMethodResults } from './memory.js';

export { SHARED_FILE_PATH, HISTORY_SEARCH_MAX_LIMIT, HISTORY_SEARCH_DEFAULT_LIMIT, historySource, historyScope, historyHit, historySearchResult, historyMethodSchemas } from './history.js';
export type { HistoryHitView, HistorySearchView, HistoryMethodName, HistoryMethodParams, HistoryMethodResults } from './history.js';

export {
  AGENT_ACTIONS,
  AGENT_COOKIE_ACTIONS,
  AGENT_INPUT,
  AGENT_LIMITS,
  AGENT_MODIFIERS,
  AGENT_STORAGE_ACTIONS,
  AGENT_VIEWPORT,
  AGENT_VIEWPORT_PRESETS,
  AGENT_DEFAULTS,
  BROWSER_AGENT_CANCEL_FEATURE,
  BROWSER_AGENT_ERROR_CODES,
  BROWSER_AGENT_FEATURE,
  BROWSER_AGENT_OP_FEATURE,
  BROWSER_AGENT_OPS,
  browserAgentArgs,
  browserAgentRequest,
  browserAgentResultParams,
} from './browser-agent.js';
export type {
  BrowserAgentAction,
  BrowserAgentActionResult,
  BrowserAgentArgs,
  BrowserAgentAuthResult,
  BrowserAgentConsoleEntry,
  BrowserAgentConsoleResult,
  BrowserAgentCookie,
  BrowserAgentCookiesResult,
  BrowserAgentDownload,
  BrowserAgentDownloadsResult,
  BrowserAgentErrorCode,
  BrowserAgentEvaluateResult,
  BrowserAgentModifier,
  BrowserAgentNavigateResult,
  BrowserAgentNetworkResult,
  BrowserAgentOp,
  BrowserAgentOpCancel,
  BrowserAgentOpEvent,
  BrowserAgentOpenResult,
  BrowserAgentOwner,
  BrowserAgentRequestDetail,
  BrowserAgentRequestSummary,
  BrowserAgentCloseResult,
  BrowserAgentResizeResult,
  BrowserAgentResult,
  BrowserAgentScreenshotResult,
  BrowserAgentSnapshotResult,
  BrowserAgentStorageResult,
  BrowserAgentTabInfo,
  BrowserAgentTabsResult,
  BrowserAgentWaitResult,
} from './browser-agent.js';
export { ASSISTANT_ACTIONS_FEATURE, assistantDecidedViaSchema, assistantJobCorrelationSchema, assistantJobOriginSchema, assistantMethodSchemas, reportLine } from './assistant.js';
export type {
  ActionStepView,
  ActionVerb,
  ActionsReport,
  AssistantCardChanged,
  AssistantDecidedVia,
  AssistantDetail,
  AssistantJobChanged,
  AssistantJobCorrelation,
  AssistantJobOrigin,
  AssistantJournalItem,
  AssistantMethodResults,
  AssistantOrigin,
  AssistantPhase,
  AssistantProposal,
  AssistantRequestAck,
  AssistantRequestJob,
  AssistantRequestView,
  AssistantSettings,
  AssistantState,
  CardDecideResult,
  ProposalCardView,
  RoomProposalView,
  VoiceTelemetryRow,
} from './assistant.js';
export { parleyAgentsMethodSchemas, scheduleWhenSchema } from './parley-agents.js';
export type { AgentActivityItem, AgentActivityState, AgentColor, AgentDetail, AgentMode, AgentChangeView, AgentProposalView, AgentRole, AgentRunDetail, AgentRunState, AgentRunView, AgentSummary, ParleyAgentsEvents, ParleyAgentsMethodResults, ScheduleExpiryDays, ScheduleKind, SchedulePauseReason, ScheduleView, ScheduleWhen } from './parley-agents.js';
export { telegramMethodSchemas } from './telegram.js';
export type { TelegramMethodResults, TelegramPolling, TelegramStatus } from './telegram.js';
export { voiceProviderMethodSchemas } from './voice-provider.js';
export type { VoiceProviderCheck, VoiceProviderCheckCode, VoiceProviderMethodResults, VoiceProviderState } from './voice-provider.js';
export { consentMethodSchemas } from './consents.js';
export { MCP_ELICITATION_CONSENT_PREFIX, MCP_ELICITATION_MAX_FIELDS, MCP_ELICITATION_MAX_TEXT, isMcpElicitationFieldName, matchesMcpElicitationFields, mcpElicitationDefaults, mcpElicitationFormValues } from './remote/mcp-elicitation.js';
export type { McpElicitationField, McpElicitationValues } from './remote/mcp-elicitation.js';
export type { AgentSwitchCard, ConsentCard, ConsentDecision, ConsentMethodResults, FolderTrustCard, McpCallCard, McpElicitationCard, ProjectMcpCard, ProjectMcpServer, RoleChange, RoleChangeAck, TrustRecord } from './consents.js';
export { CODEX_ACCOUNT_PREFIX, CUSTOM_PROVIDER_PREFIX, customProviderMethodSchemas, isCodexAccountId, isCustomProviderId, isManagedProviderId } from './custom-providers.js';
export type { QwenAuthHints } from './qwen-auth.js';
export type { CustomAccountInfo, CustomEndpointInfo, CustomProviderAuth, CustomProviderInfo, CustomProviderKind, CustomProviderMethodResults, CustomProviderSaveParams, CustomProviderModels, KimiLoginRegion } from './custom-providers.js';
export type * from './human-overview.js';

export { KIMI_NATIVE_TERMINAL_FEATURE, KIMI_SHARED_TERMINAL_FEATURE, KIMI_PTY_GENERATION_FEATURE, KIMI_LAUNCH_MODES_FEATURE, kimiConfigOption, kimiElicitationSchema, kimiPermissionOption, kimiResponse } from './kimi.js';
export type { KimiControl, KimiConfigOption, KimiMethodResults, KimiPermissionContent, KimiRequest, KimiResponse, KimiState } from './kimi.js';

export { GROK_CHAT_FEATURE, GROK_SHARED_TERMINAL_FEATURE, grokConfigOption, grokModeId } from './grok.js';
export type { GrokConfigOption, GrokModeId, GrokOwner, GrokRoomAction, GrokSessionState, GrokStateChanged } from './grok.js';

export * from './guest.js';
export * from './link.js';
export * from './guest-browser-local.js';
