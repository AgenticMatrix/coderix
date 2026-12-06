/**
 * @coderix/core — Public API
 *
 * Framework-agnostic engine for AI coding assistants.
 * Consumers: @coderix/cli, @coderix/desktop.
 */

// ── Engine ─────────────────────────────────────────────────────────
export { QueryEngine } from './core/query-engine.js';
export type { QueryEngineConfig, QueryEngineEvent, TaskLifecycleEvent } from './core/query-engine.js';
export { query } from './core/query.js';
export type { QueryConfig, CallModelParams } from './core/query.js';
export { ToolRegistry } from './core/tool-registry.js';
export { PermissionEngine, extractRuleContent } from './core/permission.js';
export type { PermissionRule, PermissionRuleSource, PermissionBehavior } from './core/permission-rules.js';
export { SystemPromptAssembler } from './core/system-prompt.js';
export type { SystemPrompt } from './core/system-prompt.js';
export { SessionManager } from './core/session.js';
export {
  sessionDir,
  SESSIONS_DIR,
  sessionJsonlPath,
  sessionSystemPromptPath,
  sessionMetaPath,
  subAgentJsonlPath,
  appendEntry,
  appendEntrySync,
  readEntries,
  readEntriesSync,
  rewriteEntries,
  entriesToMessages,
  readTailMetadata,
  readSessionMeta,
  writeSessionMeta,
  generateSessionTitle,
  isAutoTitle,
  refineSessionTitle,
  createEntryBatcher,
  migrateLegacySession,
  needsMigration,
} from './core/session-store.js';
export type { EntryBatcher } from './core/session-store.js';
export type { SessionMeta } from './core/session-store.js';
export {
  TITLE_FALLBACK_MAX_WORDS,
  TITLE_FALLBACK_MAX_BYTES,
  TITLE_MAX_BYTES,
  TITLE_MAX_INPUT_BYTES,
  TITLE_MAX_OUTPUT_TOKENS,
  TITLE_TIMEOUT_MS,
  TITLE_TARGET_WORDS,
  TITLE_TARGET_CJK_CHARACTERS,
  cleanTitleText,
  truncateTitleUtf8,
  normalizeSessionTitle,
  fallbackSessionTitle,
  isPlaceholderTitle,
  titleSystemPrompt,
  frameTitleInput,
  summarizeSessionTitle,
} from './core/session-title.js';
export type {
  SessionTitleSource,
  SessionTitleUpdate,
  TitleCallModel,
  SummarizeSessionTitleOptions,
} from './core/session-title.js';
export {
  acquireLeaseSync,
  inspectLease,
  processStartTime,
  readLease,
  releaseAllProcessLeases,
  releaseLeaseSync,
  renewLeaseSync,
  SessionBusyError,
  startLeaseHeartbeat,
} from './core/session-lease.js';
export type { SessionClient, SessionLease, LeaseInspection } from './core/session-lease.js';
export { CheckpointManager } from './core/checkpoint.js';
export { SubAgentRegistry } from './core/subagent-registry.js';
export type { SubAgentRecord } from './core/subagent-registry.js';
export { AgentRegistry } from './core/agent-registry.js';
export { createCallModelFromClient, createCallModel, createCallModelFromOpenAI } from './core/provider-adapter.js';
export type { CallModelConfig } from './core/provider-adapter.js';
export { withStreamRetry, resolveRetryConfig, computeRetryDelay } from './core/retry-stream.js';
export type { RetryStreamOptions, ResolvedRetryConfig } from './core/retry-stream.js';
export { classifyError, computeBackoff } from './core/error-recovery.js';
export type { ClassifiedError, ErrorCategory } from './core/error-recovery.js';
export { Compactor, requestManualCompact } from './core/compactor.js';
export { snipCompact, createSnipMarker, SNIP_MARKER, requestSnip, consumeSnipRequest } from './core/snip-compact.js';
export type { TokenBudget } from './core/token-budget.js';
export { createTokenBudget, createTokenBudgetFromCount, isBudgetExceeded, needsCompaction } from './core/token-budget.js';
export { ToolExecutionQueue } from './core/tool-queue.js';
export { MessageQueue } from './core/message-queue.js';
export type { QueuedMessage } from './core/message-queue.js';

// ── Core types ─────────────────────────────────────────────────────
export type {
  ContentBlock, Message, TextBlock, ToolUseBlock, ToolResultBlock,
  AssistantMessage, UserMessage, StreamEvent,
  ContentBlockStartEvent, ContentBlockDeltaEvent, ContentBlockStopEvent,
  MessageStartEvent, MessageDeltaEvent, MessageStopEvent,
  StopReason, CompletionUsage, QueryMessage,
  DeferredPermission, DeferredQuestion, AgentError,
  AgentDefinition, BaseAgentDefinition, BuiltInAgentDefinition,
  CustomAgentDefinition, PluginAgentDefinition, AgentDefinitionsResult,
  AgentSpawnContext, ToolContext, ToolDefinition, ToolExecutionResult,
  Session, SessionSummary, SessionFilter, SessionStatus, SessionMetadata,
  TokenUsageSummary, SettingSource, AgentToolFilter,
  SessionEntry, TranscriptEntry, JsonlEntryBase, JsonlEntryType,
  UserEntry, AssistantEntry, SystemEntry,
  TitleEntry, AgentMetadataEntry, SummaryEntry,
  isTranscriptEntry,
} from './core/types.js';
export { PermissionMode, RiskLevel, SETTING_SOURCE_PRIORITY } from './core/types.js';

// ── Agents ─────────────────────────────────────────────────────────
export { buildAgentRegistry } from './agents/registry.js';
export { loadPluginManifests } from './agents/plugin-manifest.js';
export type {
  PluginManifest, PluginManifestRecord, PluginMcpServerDecl, PluginRuntimeDecl, PluginSource,
} from './agents/plugin-manifest.js';
export { readPluginRegistry, PLUGIN_REGISTRY_PATH } from './plugins/registry.js';
export type { RegisteredPlugin } from './plugins/registry.js';
export { createAgentRuntime } from './agents/runtime.js';
export type { AgentRuntime } from './agents/runtime.js';
export { getSubAgentRegistry, setSubAgentRegistry } from './agents/agent-spawn/registry-ref.js';
export {
  readAgentMetadata,
  getAgentTranscript,
  getAgentTranscriptSync,
  saveAgentTranscript,
  writeAgentMetadata,
  writeAgentSystemPrompt,
  readTeamAgentMetadata,
  getTeamAgentTranscript,
  saveTeamAgentTranscript,
  writeTeamAgentMetadata,
  writeTeamAgentSystemPrompt,
  agentDir,
  agentTranscriptPath,
  agentMetaPath,
  agentSystemPromptPath,
  teamAgentDir,
  teamAgentTranscriptPath,
  teamAgentMetaPath,
  teamAgentSystemPromptPath,
  findAgentOnDisk,
} from './agents/agent-persistence.js';
export type { AgentMetadata, TeamAgentMetadata, DiskAgentInfo } from './agents/agent-persistence.js';

// ── Skills ─────────────────────────────────────────────────────────
export { getSkillRegistry, setSkillRegistry, resetSkillRegistry, SkillRegistry } from './skills/index.js';

// ── Provider ───────────────────────────────────────────────────────
export { ProviderRouter } from './provider/router.js';
export type { SearchResult } from './tools/web-search/search-service.js';

// ── Tools ──────────────────────────────────────────────────────────
export {
  getAnthropicTools, getToolMeta, getToolRiskLevel,
  executeTool, hasExecutor, plugins, createToolRegistry,
} from './tools/registry.js';
export type { CreateToolRegistryOptions } from './tools/registry.js';
export type {
  ToolPlugin, ToolMeta, ToolSchema, ToolExecutor,
  ToolResult, ExecutorOptions,
} from './tools/types.js';

// ── Teams ──────────────────────────────────────────────────────────
export { getTeamLeaderStaticDeclaration, getTeamStatusBlock } from './teams/team-prompt.js';
export { drainUnreadMessages } from './teams/team-mailbox.js';
export { loadTeamConfig, listTeams } from './teams/team-store.js';
export { execute as executeSendMessage } from './teams/tools/team-message/executor.js';
export type { TeamConfig, TeamMember } from './teams/types.js';

// ── Swarm / Team worker infrastructure ─────────────────────────────
export {
  writeToMailbox,
  readUnreadMessages,
  markMessagesAsRead,
  clearMailbox,
  deleteTeamMailboxes,
  createIdleNotification,
  isIdleNotification,
  isPermissionRequest,
  isPermissionResponse,
  isShutdownRequest,
  isShutdownApproved,
  isShutdownRejected,
  isStructuredProtocolMessage,
  getLastPeerDmSummary,
  waitForPermissionResponse,
} from './utils/swarm/teammateMailbox.js';
export type { TeammateMessage, IdleNotificationMessage } from './utils/swarm/teammateMailbox.js';
export { computeInitialTeamContext, initializeTeammateContextFromSession } from './utils/swarm/reconnection.js';
export type { TeamContextState } from './utils/swarm/reconnection.js';
export { getTeammateStatuses } from './utils/swarm/teamDiscovery.js';
export type { TeammateStatus, TeamSummary } from './utils/swarm/teamDiscovery.js';
export { isAgentSwarmsEnabled } from './utils/swarm/agentSwarmsEnabled.js';
export {
  sendPermissionResponseViaMailbox,
  sendPermissionRequestViaMailbox,
} from './utils/swarm/permissionSync.js';

// ── Tasks ──────────────────────────────────────────────────────────
export type { TrackedTask } from './tasks/task-tracker.js';
export { installProcessCleanup } from './tools/bash/process-registry.js';
export { getTask } from './tasks/store.js';
export { getTaskListId, setTaskListId, listTasks, getAgentStatuses } from './tasks/store.js';
export type { Task } from './tasks/schema.js';

// ── Memory ─────────────────────────────────────────────────────────
export { loadMemoryConfig } from './memory/config.js';
export type { MemoryConfig, MemorySettings } from './memory/types.js';
export { findRelevantMemories, formatRecalledMemories } from './memory/recall.js';
export { executeExtractMemories, initExtractMemories, drainPendingExtraction } from './memory/extract-memories.js';
export { scanMemoryFiles, parseMemoryFile } from './memory/frontmatter.js';
export { loadIndex, cleanStaleEntries } from './memory/memory-index.js';
export { getMemoryDir } from './memory/memory-directory.js';

// ── Hooks ──────────────────────────────────────────────────────────
export type { HookManager } from './hooks/index.js';

// ── MCP ────────────────────────────────────────────────────────────
export { McpManager, discoverTools } from './mcp/index.js';
export type { McpServerStatus } from './mcp/index.js';
export {
  loadMcpConfigs, loadEnabledMcpConfigs, projectConfigPath, userConfigPath,
  addMcpConfig, removeMcpConfig, getMcpConfig,
  disableServer, enableServer, isServerDisabled,
  isServerRemoved, removeServerPermanently, restoreServer, listRemovedServerNames,
} from './mcp/config-loader.js';
export { getCatalogMeta, MCP_CATALOG_META } from './mcp/catalog.js';
export type { McpCatalogMeta, McpCatalogField } from './mcp/catalog.js';
export { testMcpServer } from './mcp/test.js';
export type { McpTestResult, McpTestTool } from './mcp/test.js';
export { startMcpServer } from './mcp/mcp-server.js';
export type {
  ServerConfig, ScopedServerConfig, McpOAuthConfig,
  McpPrompt, McpPromptArgument, NeedsAuthServer,
} from './mcp/types.js';
export { StdioServerConfigSchema, HttpServerConfigSchema } from './mcp/types.js';
export {
  connectToServer, completeOAuthAuthorization, resolveServerEnv,
  discoverPrompts, getPrompt,
  buildMcpPromptName, parseMcpPromptName, renderMcpPromptMessages,
  parsePromptArgs, describeMcpPrompt,
  createOAuthProvider, clearOAuthCredentials, mcpAuthStorePath,
  installedMcpDir, installedConfigPath, mcpSecretsPath,
  getServerSecrets, getSecret, setSecret, clearServerSecrets, listServersWithSecrets,
} from './mcp/index.js';
export { runChromeMcpServer } from './mcp/builtin/chrome-mcp/index.js';
export { runComputerUseMcpServer } from './mcp/builtin/computer-use-mcp/index.js';
export { runDemoMcpServer, createDemoMcpServer, DEMO_TOOLS } from './mcp/builtin/demo-mcp/index.js';

// ── Config ─────────────────────────────────────────────────────────
export { loadSettings, saveSettings, loadConfig, loadDesktopConfig, inferProvider, getMaxToolConcurrency, getMaxImagesPerRequest, detectProtocol, resolvePermissionMode, resolveModelByName, platformDefaultWorkspaceDir, resolveDefaultWorkspaceDir, DEFAULT_MODEL_MAX_CONTEXT, normalizeMaxContext } from './config.js';
export type {
  CoderSettings, AppConfig, ModelItem, ModelEntry, ModelPrice,
  WebSearchConfig, WebBridgeConfig, PermissionRuleEntry, AgentEngine, ResolvedModel,
} from './config.js';

// ── Provider connection test ───────────────────────────────────────
export { testModelConnection } from './core/model-connection-test.js';
export type { ConnectionTestInput, ConnectionTestResult } from './core/model-connection-test.js';

// ── Platform utilities ─────────────────────────────────────────────
export { IS_WINDOWS, IS_MACOS, onShutdownSignal } from './utils/platform.js';
export { detectShell } from './utils/shell-detect.js';
export type { ShellInfo, ShellType } from './utils/shell-detect.js';
export { toPosixPath, toWindowsPath } from './utils/windows-paths.js';
export {
  toWellFormed,
  truncateSafely,
  truncateMiddle,
  normaliseSurrogates,
  stringifyForWire,
  LONE_SURROGATE_ESCAPE,
} from './utils/text-truncation.js';
export {
  imageMediaTypeForPath,
  isSupportedImageMediaType,
  isValidImageBuffer,
  isValidBase64Image,
} from './utils/image-validation.js';
export type { SupportedImageMediaType } from './utils/image-validation.js';
export {
  DEFAULT_MAX_IMAGES_PER_REQUEST,
  DEFAULT_MAX_IMAGE_BASE64_BYTES_PER_REQUEST,
  OMITTED_IMAGE_TEXT,
  resolveMaxImagesPerRequest,
  countRequestImages,
  requestImageBase64Bytes,
  limitRequestImages,
} from './core/image-limiter.js';

// ── SDK (shared message schema for @coderix/sdk & CLI --sdk) ────────
export {
  mapEngineEventToSdkMessage,
  buildInitMessage,
  buildResultMessage,
  toCorePermissionMode,
  fromCorePermissionMode,
} from './sdk/index.js';
export type {
  PermissionMode as SdkPermissionMode,
  SystemPromptConfig,
  McpServerConfig,
  PermissionRule as SdkPermissionRule,
  PermissionUpdate,
  PermissionResult,
  CanUseTool,
  HookEvent as SdkHookEvent,
  HookCallback as SdkHookCallback,
  SDKSystemMessage,
  SDKAssistantMessage,
  SDKUserMessage,
  SDKResultMessage,
  SDKResultUsage,
  SDKPartialAssistantMessage,
  SDKMessage,
  SDKInputMessage,
  Options as SdkOptions,
  QueryArguments,
  Query,
} from './sdk/index.js';

// ── State primitives ───────────────────────────────────────────────
export { createStore } from './state/store.js';
export type { Store } from './state/store.js';
export type { CoreState, CoreConfig } from './state/core-state.js';
export { createSubject, createEventBus } from './state/observable.js';
export type { Observer, Observable, Subject, EngineEvent, ToolRequestEvent, EventBus } from './state/observable.js';
