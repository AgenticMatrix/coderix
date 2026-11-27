/**
 * QueryEngine — Session lifecycle manager
 *
 * Consumes the query() AsyncGenerator, manages session state,
 * and provides the main entry point for user interaction.
 *
 * Adapted from Coderix for ink-chat-tui.
 */

import type {
  Session,
  AssistantMessage,
  Message,
  UserMessage,
  QueryMessage,
  StreamEvent,
  DeferredPermission,
  ContentBlock,
} from './types.js';
import type { DeferredQuestion } from './types.js';
import { PermissionMode, AgentError } from './types.js';
import { query, runCompaction, type QueryConfig, type CallModelParams } from './query.js';
import { ToolRegistry } from './tool-registry.js';
import { PermissionEngine, extractRuleContent } from './permission.js';
import type { PermissionRule, PermissionRuleSource } from './permission-rules.js';
import { SystemPromptAssembler, type SystemPrompt } from './system-prompt.js';
import { SessionManager } from './session.js';
import { CheckpointManager } from './checkpoint.js';
import type { HookManager } from '../hooks/index.js';
import type { SubAgentRegistry } from './subagent-registry.js';
import type { AgentRegistry } from './agent-registry.js';
import { getTeamLeaderStaticDeclaration, getTeamStatusBlock } from '../teams/team-prompt.js';
import { drainUnreadMessages } from '../teams/team-mailbox.js';
import { execute as executeSendMessage } from '../teams/tools/team-message/executor.js';
import { filterToolsForResumedAgent, GLOBAL_DISALLOWED_FOR_SUBAGENTS } from '../agents/tool-filtering.js';
import {
  findAgentOnDisk,
  saveAgentTranscript,
  writeAgentMetadata,
} from '../agents/agent-persistence.js';
import { sessionDir as getSessionDir, sessionJsonlPath, isCompactSummaryText } from './session-store.js';
import {
  summarizeSessionTitle,
  type SessionTitleUpdate,
} from './session-title.js';
import type { CoderSettings, ModelItem, ModelEntry } from '../config.js';
import { loadSettings, saveSettings, resolveModelByName } from '../config.js';
import type { ToolResult } from '../tools/types.js';
import type { EventBus } from '../state/observable.js';
import type { CoreState } from '../state/core-state.js';
import {
  loadMemoryConfig,
} from '../memory/config.js';
import { truncateToTokenLimit, countTokens } from './token-counter.js';
import { tokenCountWithEstimation } from './token-budget.js';
import type { MemoryConfig } from '../memory/types.js';
import {
  executeExtractMemories,
  initExtractMemories as initMemoryExtraction,
  drainPendingExtraction as drainMemoryExtraction,
} from '../memory/extract-memories.js';
import {
  findRelevantMemories,
  formatRecalledMemories,
  RelevanceCache,
} from '../memory/recall.js';
import { ReadFileTracker } from './read-file-tracker.js';
import { MessageQueue } from './message-queue.js';
import { stopTasksSince } from '../tasks/task-tracker.js';

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

export interface QueryEngineConfig {
  cwd: string;
  toolRegistry: ToolRegistry;
  sessionManager: SessionManager;
  maxTurns?: number;
  maxBudgetUsd?: number;
  contextBudget?: number;
  /** User-configured max context window (effective budget). Takes priority over model-derived budget. */
  maxContext?: number;
  compactThreshold?: number;
  customSystemPrompt?: string;
  appendSystemPrompt?: string;
  model?: string;
  /** Per-1M-token prices used to cost each turn. Explicit values win; when a
   *  value is omitted it is read from the model's entry in settings.json. */
  inputPrice?: number;
  outputPrice?: number;
  cacheReadPrice?: number;
  /** Currency code recorded with the cost (e.g. "USD", "CNY"). */
  currency?: string;
  /** Max concurrent tool executions (default: 32). */
  maxToolConcurrency?: number;
  callModel: (params: CallModelParams) => AsyncGenerator<StreamEvent | AssistantMessage>;
  /** Optional HookManager for lifecycle hook execution */
  hookManager?: HookManager;
  /** SubAgentRegistry for tracking spawned sub-agents */
  subAgentRegistry?: SubAgentRegistry;
  /** SystemPromptAssembler for assembling worker prompts */
  systemPromptAssembler?: SystemPromptAssembler;
  /** AgentRegistry for agent type definitions */
  agentRegistry?: AgentRegistry;
  /** CoderSettings for engine configuration */
  settings?: CoderSettings;
  /** Active team name (when running in a team) */
  teamName?: string;
  /** EventBus for decoupled frontend communication.
   *  Engine events are emitted to both AsyncGenerator AND
   *  eventBus.engineEvents Observable. */
  eventBus?: EventBus;
  /** Enable brief/concise mode to reduce response verbosity. */
  briefMode?: boolean;
  /** Enable automatic context compaction. When false, only manual /compact works. */
  autoCompactEnabled?: boolean;
  /** Selected skill names for the current session (empty = no skills enabled). */
  skills?: string[];
  /**
   * Skills the bound agent definition declares (a plugin manifest's `skills`).
   * Always enabled alongside the session's own selection — `setSkills()` only
   * replaces the session part, so a per-turn skill sync cannot drop them.
   */
  agentSkills?: string[];
}

export interface QueryEngineEvent {
  type: 'message' | 'error' | 'cost' | 'compact' | 'compact_boundary' | 'compact_summary' | 'compact_progress' | 'done' | 'permission_required' | 'question_required' | 'queued' | 'usage' | 'title' | 'task'
    /** A model call failed and is being retried; the turn is still running. */
    | 'retry';
  data?: unknown;
  deferred?: DeferredPermission | DeferredQuestion;
}

/** A background task lifecycle change reported by an engine. */
export interface TaskLifecycleEvent {
  action: 'start' | 'end';
  id: string;
  type?: string;
  description?: string;
  /** Terminal status for `action: 'end'`. */
  status?: string;
}

// ---------------------------------------------------------------------------
// QueryEngine
// ---------------------------------------------------------------------------

// Default context window (tokens) used when a model carries no explicit
// max_context and no budget is otherwise derived from model_list.
const DEFAULT_CONTEXT_BUDGET = 512 * 1024;

/**
 * How long a new turn waits for an interrupted one to unwind before taking the
 * engine over. Long enough for an in-flight tool to honour its abort, short
 * enough that the user never stares at a dead input.
 */
const ABORT_UNWIND_GRACE_MS = 3000;

export class QueryEngine {
  private config: QueryEngineConfig;
  private permissionEngine: PermissionEngine;
  private abortController: AbortController | null = null;
  private checkpointManager: CheckpointManager;
  private systemPrompt: SystemPrompt | null = null;
  private memoryConfig: MemoryConfig;
  private relevanceCache = new RelevanceCache();
  private readFileTracker = new ReadFileTracker();
  private isActive = false;
  private messageQueue = new MessageQueue();
  private runningToolCount = 0;
  /** When the in-flight turn began. Background work older than this predates
   *  the current turn and must survive a stop. */
  private turnStartedAt = 0;
  /** Identifies the turn that currently owns the engine. Bumped on every turn so
   *  a superseded turn's callbacks cannot write into the live turn's state. */
  private turnEpoch = 0;
  /** True while `compact()` owns the engine. */
  private compacting = false;
  /** Resolved when the in-flight turn has fully unwound (`finally` reached). */
  private turnSettled: Promise<void> = Promise.resolve();
  private resolveTurnSettled: (() => void) | null = null;

  constructor(config: QueryEngineConfig) {
    this.config = {
      maxTurns: 2000,
      contextBudget: DEFAULT_CONTEXT_BUDGET,
      compactThreshold: 0.85,
      model: 'deepseek-v4-pro',
      ...config,
    };

    // Route sub-agent lifecycle events (agent_register / agent_update /
    // agent_remove) into the EventBus so frontends can render sub-agent status
    // in real time. `setEmitter` is a no-op unless an EventBus was provided.
    if (this.config.subAgentRegistry && this.config.eventBus) {
      this.config.subAgentRegistry.setEmitter(
        (req) => this.config.eventBus!.toolRequests.next(req),
      );
    }

    // Derive contextBudget from the model's actual context window
    // when no explicit budget was set.  Falls back to the hardcoded
    // DEFAULT_CONTEXT_BUDGET when model_list has no max_context info.
    if (
      config.contextBudget === undefined &&
      config.settings?.model_list &&
      config.model
    ) {
      const budget = resolveModelMaxContext(
        config.model,
        config.settings.model_list,
      );
      if (budget) {
        this.config.contextBudget = budget;
      }
    }

    // If a user-configured maxContext is set, use it as the context budget
    // (it represents the effective context window the model actually uses).
    if (config.maxContext && config.maxContext > 0) {
      this.config.contextBudget = config.maxContext;
    }

    // Resolve per-token pricing once so every turn is costed the same way the
    // client displays it. Callers that already know the model's price pass it
    // explicitly; otherwise read it from the model's settings entry.
    if (
      this.config.inputPrice === undefined ||
      this.config.outputPrice === undefined ||
      this.config.cacheReadPrice === undefined
    ) {
      const resolvedPricing = this.config.model
        ? resolveModelByName(this.config.model)
        : undefined;
      this.config.inputPrice = this.config.inputPrice ?? resolvedPricing?.inputPrice ?? 0;
      this.config.outputPrice = this.config.outputPrice ?? resolvedPricing?.outputPrice ?? 0;
      this.config.cacheReadPrice =
        this.config.cacheReadPrice ?? resolvedPricing?.cacheReadPrice ?? 0;
      this.config.currency = this.config.currency ?? resolvedPricing?.currency;
    }

    // Load permission rules from settings
    const permissionRules: PermissionRule[] = (config.settings?.permissions?.allow ?? [])
      .map((entry) => ({
        toolName: entry.toolName,
        ruleContent: entry.ruleContent,
        behavior: entry.behavior,
        source: 'userSettings' as PermissionRuleSource,
        description: entry.description,
      }));

    this.permissionEngine = new PermissionEngine(config.cwd, permissionRules);
    this.checkpointManager = new CheckpointManager();
    this.memoryConfig = loadMemoryConfig(config.settings?.memory);
    initMemoryExtraction();
  }

  async init(): Promise<void> {
    const assembler = this.config.systemPromptAssembler ?? new SystemPromptAssembler();

    // If teams exist on disk, inject static team declarations into system prompt.
    // Dynamic worker list is injected per-turn in submitMessage() to stay cache-friendly.
    let appendPrompt = this.config.appendSystemPrompt;
    const activeSessionId = this.config.sessionManager.tryGetActive()?.id;
    if (activeSessionId) {
      const sd = getSessionDir(activeSessionId);
      const { listTeams, loadTeamConfig } = await import('../teams/team-store.js');
      const activeTeams = this.config.teamName
        ? [this.config.teamName]
        : await listTeams(sd).catch(() => []);
      for (const teamName of activeTeams) {
        const teamConfig = await loadTeamConfig(sd, teamName);
        if (teamConfig) {
          const staticDecl = getTeamLeaderStaticDeclaration(teamName, teamConfig.description);
          appendPrompt = appendPrompt ? `${appendPrompt}\n\n${staticDecl}` : staticDecl;
        }
      }
    }

    this.systemPrompt = await assembler.assemble({
      cwd: this.config.cwd,
      permissionMode: this.permissionEngine.getMode(),
      customPrompt: this.config.customSystemPrompt,
      appendPrompt,
      model: this.config.model,
      memorySettings: this.config.settings?.memory,
      briefMode: this.config.briefMode ?? false,
      agentRegistry: this.config.agentRegistry,
      skillFilter: this.enabledSkills(),
    });

    // Persist system prompt to session directory for debugging / auditing
    this.config.sessionManager.writeSystemPrompt(this.systemPrompt.prompt);

    // Setup hook (non-blockable, fires on first init)
    if (this.config.hookManager) {
      const session = this.config.sessionManager.tryGetActive();
      if (session && session.messages.length === 0) {
        this.config.hookManager.onSetup(
          session.id,
          this.config.cwd,
          true,
          this.config.model,
          undefined,
        ).catch(() => {});
      }
    }
  }

  /**
   * Toggle brief mode on/off at runtime. Forces system prompt rebuild
   * so the directive is injected (or removed) on the next turn.
   */
  setBriefMode(enabled: boolean): void {
    if (this.config.briefMode === enabled) return;
    this.config.briefMode = enabled;
    this.systemPrompt = null; // force reassembly on next submitMessage
  }

  /**
   * Set the selected skills for the current session. Forces system prompt
   * rebuild only when the selection actually changes, so the "Available Skills"
   * section reflects the per-session selection on the next turn.
   *
   * Only the session's own selection is replaced — the bound agent's declared
   * skills (`agentSkills`) stay enabled, since they are part of the agent's
   * identity rather than a per-session choice.
   */
  setSkills(skills: string[] | undefined): void {
    const next = Array.isArray(skills) ? [...skills] : [];
    const prev = this.config.skills;
    const same =
      Array.isArray(prev) &&
      prev.length === next.length &&
      prev.every((s, i) => s === next[i]);
    if (same) return;
    this.config.skills = next;
    this.systemPrompt = null; // force reassembly on next submitMessage
  }

  /**
   * The skill set the prompt is built from: the session's selection unioned with
   * the bound agent's declared skills. Deduplicated, session order first.
   *
   * Returns undefined when the caller never narrowed the selection, so the
   * assembler keeps injecting every discoverable skill (CLI/ACP behaviour).
   */
  private enabledSkills(): string[] | undefined {
    const session = this.config.skills;
    const agent = this.config.agentSkills;
    if (session === undefined && agent === undefined) return undefined;
    return Array.from(new Set([...(session ?? []), ...(agent ?? [])]));
  }

  /**
   * Drop the cached system prompt so the next turn re-assembles it (e.g. after
   * the skill registry's roots changed under us).
   */
  invalidateSystemPrompt(): void {
    this.systemPrompt = null;
  }

  /**
   * Replace the tool registry (e.g. after per-session MCP servers change, the
   * caller rebuilds a registry with the session's filtered MCP tools). The next
   * turn picks it up via `this.config.toolRegistry`.
   */
  updateToolRegistry(registry: ToolRegistry): void {
    this.config.toolRegistry = registry;
  }

  /**
   * Clear transient caches after compaction. Prevents stale state
   * from polluting new conversation turns.
   */
  clearCaches(): void {
    this.relevanceCache.clear();
    this.readFileTracker.clear();
  }

  /**
   * Run one user turn.
   *
   * `images` are inline (raw base64) attachments for this turn only; they are
   * not part of the system prompt or history. They are prepended to the user
   * message ahead of the text, which is the order vision models are trained on.
   */
  async *submitMessage(
    userInput: string,
    images?: Array<{ mediaType: string; data: string }>,
  ): AsyncGenerator<QueryEngineEvent> {
    const eventBus = this.config.eventBus;

    const emitEarly = (event: QueryEngineEvent): void => {
      if (eventBus) {
        try { eventBus.engineEvents.next(event); } catch { /* best-effort */ }
      }
    };

    // Decision tree: if already active, enqueue or abort based on running tools
    if (this.isActive) {
      // Compaction has a live consumer and drains the queue when it finishes, so
      // a message sent meanwhile is parked (immediately) rather than waiting out
      // the abort grace below — the last turn's controller is still the aborted
      // one, which would otherwise send this message down the 3s wait.
      if (!this.compacting && this.abortController?.signal.aborted) {
        // An interrupted turn no longer has a consumer, so queueing would strand
        // this message forever: the renderer has moved on, nothing drains the
        // queue, and the user just sees "no end signal" on every following send.
        // Wait for that turn to unwind instead, and reclaim the engine outright
        // if it does not (a tool can still ignore its abort signal).
        await Promise.race([
          this.turnSettled,
          new Promise((resolve) => setTimeout(resolve, ABORT_UNWIND_GRACE_MS)),
        ]);
        if (this.isActive) {
          this.isActive = false;
          this.runningToolCount = 0;
        }
      } else if (this.hasBlockingToolsRunning()) {
        // The queue carries the images too: a turn deferred behind a blocking
        // tool must still arrive with its attachments, not just its text.
        this.messageQueue.enqueue(userInput, images);
        const event: QueryEngineEvent = {
          type: 'queued',
          data: { position: this.messageQueue.length },
        };
        emitEarly(event);
        yield event;
        return;
      } else if (this.abortController) {
        // All running tools are cancel-safe — abort and proceed
        this.abortController.abort();
        await new Promise(resolve => setTimeout(resolve, 0));
      }
    }

    this.isActive = true;
    this.turnStartedAt = Date.now();
    // Bumped for every turn. A turn that lost the engine (aborted and reclaimed,
    // or superseded) must not write its state into the new turn's bookkeeping.
    const epoch = ++this.turnEpoch;
    this.turnSettled = new Promise<void>((resolve) => {
      this.resolveTurnSettled = () => {
        if (this.turnEpoch === epoch) resolve();
      };
    });

    const session = this.config.sessionManager.getActive();
    // Capture this before any synthetic user messages (tool-result repair, team
    // notifications, memory recall) are injected — only the real first prompt
    // may derive a title.
    const isFirstUserTurn = !session.messages.some((m) => m.role === 'user');
    this.abortController = new AbortController();

    // Handle orphaned tool_use blocks from prior interrupted turn
    const lastMsg = session.messages.length > 0
      ? session.messages[session.messages.length - 1]
      : null;
    const MISSING_RESULT_PROMPT =
      'A new user message arrived while tools were executing. ' +
      'The pending tool use results are unavailable.';

    if (lastMsg && lastMsg.role === 'assistant' && Array.isArray(lastMsg.content)) {
      const toolUseBlocks = lastMsg.content.filter((b) => b.type === 'tool_use');
      if (toolUseBlocks.length > 0) {
        const errorResults: ContentBlock[] = toolUseBlocks.map((b) => ({
          type: 'tool_result' as const,
          tool_use_id: b.id!,
          content: MISSING_RESULT_PROMPT,
          is_error: true,
        }));
        this.config.sessionManager.addMessage({
          role: 'user',
          content: errorResults,
        });
      }
    }

    // === UserPromptSubmit hook (blockable) ===
    let effectiveInput = userInput;
    if (this.config.hookManager) {
      const result = await this.config.hookManager.onUserPromptSubmit(
        session.id,
        this.config.cwd,
        userInput,
        { model: this.config.model, provider: undefined },
      );
      if (result.blocked) {
        const event: QueryEngineEvent = {
          type: 'error',
          data: new AgentError(
            result.blockReason ?? 'Prompt blocked by UserPromptSubmit hook',
            'HOOK_BLOCKED',
          ),
        };
        emitEarly(event);
        yield event;
        return;
      }
      if (result.augmentedPrompt) {
        effectiveInput = result.augmentedPrompt;
      }

      // UserPromptExpansion hook (blockable)
      const expansionResult = await this.config.hookManager.onUserPromptExpansion(
        session.id,
        this.config.cwd,
        userInput,
        effectiveInput,
      );
      if (expansionResult.blocked) {
        const event: QueryEngineEvent = {
          type: 'error',
          data: new AgentError(
            expansionResult.blockReason ?? 'Prompt blocked by UserPromptExpansion hook',
            'HOOK_BLOCKED',
          ),
        };
        emitEarly(event);
        yield event;
        return;
      }
      if (expansionResult.expandedPromptOverride) {
        effectiveInput = expansionResult.expandedPromptOverride;
      }
    }

    // Images lead the message; the text (when present) trails them. A turn with
    // only images is valid — the model answers about the pictures alone.
    const hasText = effectiveInput.trim().length > 0;
    const userMessage: UserMessage = images && images.length > 0
      ? {
          role: 'user',
          content: [
            ...images.map((image): ContentBlock => ({
              type: 'image',
              source: {
                type: 'base64',
                media_type: image.mediaType,
                data: image.data,
              },
            })),
            ...(hasText ? [{ type: 'text' as const, text: effectiveInput }] : []),
          ],
        }
      : { role: 'user', content: effectiveInput };

    // Inject completed background agent results as system context
    if (this.config.subAgentRegistry) {
      const notifications = this.config.subAgentRegistry.drainNotifications();
      if (notifications.length > 0) {
        const contextBlock: ContentBlock = {
          type: 'text',
          text: '<background-agent-notifications>\n' + notifications.join('\n\n') + '\n</background-agent-notifications>',
        };
        this.config.sessionManager.addMessage({
          role: 'user',
          content: [contextBlock],
        });
      }
    }

    // Drain team messages (inject unread messages as context).
    // Always attempt — listTeams is a cheap readdir when no teams exist.
    if (this.config.settings) {
      const activeSessionId = this.config.sessionManager.getActive()?.id;
      if (activeSessionId) {
        const sd = getSessionDir(activeSessionId);
        const { listTeams } = await import('../teams/team-store.js');
        const activeTeams = this.config.teamName
          ? [this.config.teamName]
          : await listTeams(sd).catch(() => []);
        const leaderName = 'leader';

        for (const teamName of activeTeams) {
          const teamMsgs = await drainUnreadMessages(sd, teamName, leaderName);
          if (teamMsgs.length > 0) {
            const msgsText = teamMsgs.map(m =>
              `[${m.from} → ${m.to}]: ${m.text}`
            ).join('\n');
            const contextBlock: ContentBlock = {
              type: 'text',
              text: '[Team messages]\n' + msgsText,
            };
            this.config.sessionManager.addMessage({
              role: 'user',
              content: [contextBlock],
            });
          }

          // Inject dynamic team status (worker list with statuses) at conversation tail.
          // This stays cache-friendly because it's always the newest user message.
          const statusBlock = await getTeamStatusBlock(sd, teamName);
          if (statusBlock) {
            this.config.sessionManager.addMessage({
              role: 'user',
              content: [{ type: 'text', text: '[Team status]\n' + statusBlock }],
            });
          }
        }
      }
    }

    this.config.sessionManager.addMessage(userMessage);

    if (isFirstUserTurn && !session.parentSessionId) {
      // An image-only turn has no text to name the conversation after.
      const titleSeed = userInput.trim() || (images && images.length > 0 ? '[图片]' : '');
      const fallbackTitle = titleSeed ? this.startSessionTitle(session, titleSeed) : null;
      if (fallbackTitle) {
        yield { type: 'title', data: fallbackTitle };
      }
    }

    // Memory recall: search for relevant memories and inject as system context
    // An image-only turn has no query text to search memory with.
    if (this.memoryConfig.enabled && this.memoryConfig.recallEnabled && effectiveInput.trim()) {
      const ac = new AbortController();
      try {
        const recalled = await findRelevantMemories(
          effectiveInput,
          this.config.cwd,
          this.memoryConfig,
          this.relevanceCache.getSurfaced(),
          ac.signal,
        );
        if (recalled.length > 0) {
          const contextText = formatRecalledMemories(recalled);
          const contextBlock: ContentBlock = {
            type: 'text',
            text: contextText,
          };
          this.config.sessionManager.addMessage({
            role: 'user',
            content: [contextBlock],
          });
          this.relevanceCache.markSurfaced(recalled.map(r => r.path));
        }
      } catch {
        // Recall is best-effort — don't break the query on errors
      }
    }

    if (!this.systemPrompt) {
      await this.init();
    }

    const getCoreState = (): CoreState => ({
      sessionId: session.id,
      permissionMode: this.permissionEngine.getMode() as 'plan' | 'ask' | 'auto',
      model: this.config.model ?? 'unknown',
      config: {
        cwd: this.config.cwd,
        model: this.config.model ?? 'unknown',
        baseUrl: '',
        apiKey: '',
        inputPrice: 0,
        outputPrice: 0,
        cacheReadPrice: 0,
        maxContext: this.config.contextBudget ?? DEFAULT_CONTEXT_BUDGET,
        briefMode: this.config.briefMode ?? false,
        autoCompactEnabled: this.config.autoCompactEnabled ?? true,
        compactThreshold: this.config.compactThreshold ?? 0.85,
      },
    });

    // Trim session.messages to prevent unbounded growth.
    // The query loop compacts its local copy independently, so the session
    // only needs to retain enough messages to reconstruct context on resume.
    const trimBudget = Math.floor((this.config.contextBudget ?? DEFAULT_CONTEXT_BUDGET) / 2);
    this.config.sessionManager.trimMessages(trimBudget);
    // Resolve autoCompactEnabled: config key + env var override
    const autoCompactEnabled = (() => {
      if (process.env.DISABLE_COMPACT || process.env.DISABLE_AUTO_COMPACT) {
        return false;
      }
      return this.config.autoCompactEnabled ?? true;
    })();

    // Resolve compactThreshold: env var > settings > default (0.85)
    const resolvedCompactThreshold = (() => {
      const envOverride = process.env.CODERRX_AUTOCOMPACT_PCT_OVERRIDE;
      if (envOverride) {
        const pct = parseFloat(envOverride);
        if (!isNaN(pct) && pct > 0 && pct <= 100) {
          return pct / 100;
        }
      }
      return this.config.compactThreshold!;
    })();

    const queryConfig: QueryConfig = {
      sessionId: session.id,
      cwd: this.config.cwd,
      messages: session.messages,
      systemPrompt: this.systemPrompt!,
      toolRegistry: this.config.toolRegistry,
      permissionEngine: this.permissionEngine,
      sessionManager: this.config.sessionManager,
      checkpointManager: this.checkpointManager,
      abortController: this.abortController,
      maxTurns: this.config.maxTurns!,
      maxBudgetUsd: this.config.maxBudgetUsd,
      contextBudget: this.config.contextBudget!,
      compactThreshold: resolvedCompactThreshold,
      autoCompactEnabled,
      maxToolConcurrency: this.config.maxToolConcurrency,
      callModel: this.config.callModel,
      inputPrice: this.config.inputPrice ?? 0,
      outputPrice: this.config.outputPrice ?? 0,
      cacheReadPrice: this.config.cacheReadPrice ?? 0,
      currency: this.config.currency,
      hookManager: this.config.hookManager,
      subAgentRegistry: this.config.subAgentRegistry,
      systemPromptAssembler: this.config.systemPromptAssembler,
      agentRegistry: this.config.agentRegistry,
      getCoreState,
      emitToolRequest: eventBus
        ? (req) => eventBus.toolRequests.next(req)
        : undefined,
      onToolQueueChange: (count) => {
        // Each turn's query() owns its own tool queue, but the count it reports
        // lands on this shared engine. A reclaimed turn's queue can still settle
        // later and report 0 — which would erase the *live* turn's count and
        // make its blocking tool look idle (the next send would then abort it).
        // Ignore any write that does not come from the turn holding the engine.
        if (this.turnEpoch !== epoch) return;
        this.runningToolCount = count;
      },
    };

    // Dual-write helper: yields the event AND emits to EventBus (if configured)
    const emit = (event: QueryEngineEvent): void => {
      if (eventBus) {
        try { eventBus.engineEvents.next(event); } catch { /* best-effort */ }
      }
    };

    // A terminal `system:error` is followed by a plain `return` inside query(),
    // so the generator still completes normally. Emitting the turn's closing
    // `done` at that point would tell every consumer the turn finished cleanly —
    // on the desktop it wipes the error banner that was just shown and relabels
    // a timeout as "completed". Track whether the last thing the turn produced
    // was an error, and only then withhold `done`.
    let endedOnError = false;

    try {
      for await (const msg of query(queryConfig)) {
        // A reclaimed turn keeps producing events until its stuck tool finally
        // settles. Persisting those now would interleave two turns' messages in
        // one session — the new turn already owns the transcript.
        if (this.turnEpoch !== epoch) break;

        // Compaction failures are reported as errors too, but they are
        // recoverable: the turn keeps going and produces further messages, which
        // clears this flag. Only an error that is the *last* message means the
        // turn itself ended in failure.
        endedOnError = msg.type === 'system' && msg.subtype === 'error';

        switch (msg.type) {
          case 'stream_event': {
            const event = { type: 'message' as const, data: msg };
            emit(event);
            yield event;
            break;
          }
          case 'assistant': {
            this.config.sessionManager.addMessage(msg.message);
            const event = { type: 'message' as const, data: msg };
            emit(event);
            yield event;
            break;
          }
          case 'user': {
            this.config.sessionManager.addMessage(msg.message);
            const event = { type: 'message' as const, data: msg };
            emit(event);
            yield event;
            break;
          }
          case 'system':
            if (msg.subtype === 'compact_boundary') {
              const event = { type: 'compact' as const, data: msg.compactMetadata };
              emit(event);
              yield event;
            } else if (msg.subtype === 'compact_progress') {
              const event = { type: 'compact_progress' as const, data: msg.data };
              emit(event);
              yield event;
            } else if (msg.subtype === 'error') {
              const event = { type: 'error' as const, data: msg.error };
              emit(event);
              yield event;
            } else if (msg.subtype === 'progress' || msg.subtype === 'tool_completed') {
              const event = { type: 'message' as const, data: msg };
              emit(event);
              yield event;
            } else if (msg.subtype === 'retry') {
              // Advisory only — the turn is still running.
              const event = { type: 'retry' as const, data: msg.data };
              emit(event);
              yield event;
            } else if (msg.subtype === 'permission_required') {
              const event = { type: 'permission_required' as const, data: msg.deferred, deferred: msg.deferred };
              emit(event);
              yield event;
            } else if (msg.subtype === 'question_required') {
              const event = { type: 'question_required' as const, data: msg.deferred, deferred: msg.deferred };
              emit(event);
              yield event;
            }
            break;
          case 'usage': {
            const event = { type: 'usage' as const, data: msg };
            emit(event);
            yield event;
            break;
          }
        }
      }
      // The turn failed: the error above already told every consumer how it
      // ended, and a `done` here would overwrite that with a clean finish.
      if (endedOnError) return;

      const doneEvent: QueryEngineEvent = { type: 'done', data: { sessionId: session.id } };
      emit(doneEvent);
      yield doneEvent;

      // Memory extraction: fire-and-forget background extraction
      if (this.memoryConfig.enabled && this.memoryConfig.autoExtract) {
        executeExtractMemories(
          session.messages,
          this.config.cwd,
          this.memoryConfig,
          null, // callModel — wired in Phase 5 (integration)
        );
      }
    } catch (error: unknown) {
      const errMsg = error instanceof Error ? error.message : String(error);
      const errorEvent: QueryEngineEvent = { type: 'error', data: { message: errMsg } };
      emit(errorEvent);
      yield errorEvent;
      throw error;
    } finally {
      // A turn that was force-reclaimed (its tools ignored the abort, a new turn
      // took the engine) unwinds here *after* the replacement started. Clearing
      // the shared flags then would wipe the live turn's state — its blocking
      // tool would look idle and the next message would abort it. Only the
      // turn that still owns the engine may reset it.
      const ownsEngine = this.turnEpoch === epoch;
      if (ownsEngine) {
        this.isActive = false;
        // A tool that was still running when the turn unwound must not keep the
        // engine looking busy — the next turn's blocking-tool check reads this.
        this.runningToolCount = 0;
      }
      this.config.sessionManager.saveSession(session);
      if (ownsEngine) {
        this.resolveTurnSettled?.();
        // Release the next sender *after* the run flag is cleared, so a message
        // queued while busy is not enqueued again by the submit guard.
        this.messageQueue.drainNext();
      }
    }
  }

  /**
   * Publish the deterministic fallback immediately, then refine it with the
   * session's own model in the background. Never blocks the agent turn.
   *
   * The fallback is returned so the caller can also yield it through the
   * AsyncGenerator; the provider result reaches clients via the event bus
   * (and is persisted in meta.json for the next session-list load).
   */
  private startSessionTitle(session: Session, text: string): SessionTitleUpdate | null {
    const trimmed = text.trim();
    if (!trimmed) return null;
    if (isCompactSummaryText(trimmed)) return null;
    // An explicit user title or a fork label is pinned; automatic derivation
    // must not replace it.
    if (session.titleSource === 'user' || session.titleSource === 'fork') return null;

    const fallback = this.config.sessionManager.applyFallbackTitle(session.id, trimmed);
    if (!fallback) return null;
    const fallbackUpdate: SessionTitleUpdate = {
      sessionId: session.id,
      title: fallback,
      source: 'fallback',
    };
    this.publishTitleUpdate(fallbackUpdate);

    void (async () => {
      try {
        const title = await summarizeSessionTitle(this.config.callModel, trimmed);
        if (!title) return;
        const live = this.config.sessionManager.get(session.id);
        // A user rename while the summary was in flight pins the title.
        if (!live || live.titleSource === 'user') return;
        const applied = this.config.sessionManager.setSessionTitle(
          session.id,
          title,
          'provider',
          live.model ?? this.config.model,
        );
        if (applied) {
          this.publishTitleUpdate({ sessionId: session.id, title: applied, source: 'provider' });
        }
      } catch {
        // Best-effort: keep the fallback title.
      }
    })();

    return fallbackUpdate;
  }

  private publishTitleUpdate(update: SessionTitleUpdate): void {
    try {
      this.config.eventBus?.engineEvents.next({ type: 'title', data: update });
    } catch {
      // Best-effort notification; the title is already persisted.
    }
  }

  /**
   * Stop the current turn — the model call, its sub-agents, and the background
   * work this turn started.
   *
   * Aborting the top-level controller only reaches code that listens to it. A
   * sub-agent owns its own controller and a backgrounded command deliberately
   * detaches from the turn's signal, so both have to be stopped explicitly.
   * Tasks created before this turn started are left alone: they belong to an
   * earlier turn (a dev server the user still wants).
   */
  interrupt(): void {
    this.abortController?.abort();

    const sessionId = this.config.sessionManager.getActive()?.id;
    if (sessionId) {
      this.config.subAgentRegistry?.abortAllInSession(sessionId);
    }
    if (this.turnStartedAt > 0) {
      stopTasksSince(this.turnStartedAt, sessionId);
    }
  }

  /**
   * Run context compaction immediately without adding a user message.
   * Yields compact-boundary events through the AsyncGenerator for
   * direct consumption by the TUI bridge.
   *
   * Sets runningToolCount=1 to block concurrent submitMessage calls
   * while compaction is in progress (they will be enqueued).
   *
   * Used by the /compact slash command for on-demand compaction.
   */
  async *compact(): AsyncGenerator<QueryEngineEvent> {
    const session = this.config.sessionManager.getActive();
    if (!session || session.messages.length === 0) {
      yield { type: 'error', data: { message: 'No active session or session has no messages to compact.' } };
      return;
    }

    if (!this.systemPrompt) {
      await this.init();
    }

    if (this.isActive) {
      // Interrupt any active turn so we can compact cleanly
      this.interrupt();
      await new Promise(resolve => setTimeout(resolve, 50));
    }

    // Block new submissions while compaction runs
    this.isActive = true;
    this.runningToolCount = 1;
    // Compaction takes the engine over, so it must own it: without bumping the
    // epoch, a still-unwinding turn's `finally` would look like the owner and
    // clear these flags mid-compaction (and drain the queue too early).
    const epoch = ++this.turnEpoch;
    // Set here, not before the try, so the `finally` below is guaranteed to
    // clear it on every exit path — a stuck `compacting` would make every later
    // submit skip the abort-grace guard.
    this.compacting = true;

    // Trim session messages before compacting (same as submitMessage)
    const trimBudget = this.config.contextBudget ?? DEFAULT_CONTEXT_BUDGET;
    this.config.sessionManager.trimMessages(trimBudget);

    const messages = [...session.messages];
    const currentTokens = tokenCountWithEstimation(messages);

    // Pre-compute the transcript archive path for the compact summary
    const sessionDir = getSessionDir(session.id);
    const transcriptPath = `${sessionDir}/history_transcript/transcript-${new Date().toISOString().replace(/[:.]/g, '-')}.jsonl`;

    const abortController = new AbortController();

    try {
      const gen = runCompaction(
        messages,
        currentTokens,
        this.config.contextBudget!,
        {
          sessionId: session.id,
          cwd: this.config.cwd,
          hookManager: this.config.hookManager,
          callModel: this.config.callModel,
          systemPrompt: this.systemPrompt!,
          permissionMode: this.permissionEngine.getMode(),
          planModeState: null,
          readFileTracker: this.readFileTracker,
          clearCaches: () => this.clearCaches(),
          transcriptPath,
        },
        abortController.signal,
        { count: 0 },
        'manual',
      );

      let compactMeta: { beforeTokens: number; afterTokens: number; strategy: string; summaryText?: string } | null = null;

      let result = await gen.next();
      while (!result.done) {
        const msg = result.value;
        if (msg.type === 'system' && msg.subtype === 'compact_boundary') {
          compactMeta = msg.compactMetadata as { beforeTokens: number; afterTokens: number; strategy: string; summaryText?: string };
          yield { type: 'compact_boundary', data: compactMeta };
        } else if (msg.type === 'system' && msg.subtype === 'compact_progress') {
          yield { type: 'compact_progress', data: msg.data };
        } else if (msg.type === 'system' && msg.subtype === 'error') {
          yield { type: 'error', data: { message: msg.error.message } };
        } else if (msg.type === 'user') {
          this.config.sessionManager.addMessage(msg.message);
        } else if (msg.type === 'assistant') {
          this.config.sessionManager.addMessage(msg.message);
        }
        result = await gen.next();
      }

      // The return value is the compacted messages array
      const compactedMessages: Message[] = result.value;
      // Replace session messages with compacted result
      this.config.sessionManager.replaceMessages(compactedMessages);

      if (compactMeta?.summaryText) {
        yield { type: 'compact_summary', data: { content: compactMeta.summaryText } };
      }

      this.clearCaches();
    } catch (error: unknown) {
      const errMsg = error instanceof Error ? error.message : String(error);
      yield { type: 'error', data: { message: `Compaction failed: ${errMsg}` } };
    } finally {
      this.compacting = false;
      this.config.sessionManager.saveSession(session);
      // Only release the engine if compaction still owns it — a submit that
      // reclaimed it must not have its flags cleared from under it.
      if (this.turnEpoch === epoch) {
        // `compact()` begins by interrupting the previous turn, which leaves its
        // controller aborted. Without a fresh one, the next submit would take the
        // "previous turn was aborted" branch and wait out the grace window even
        // though nothing is running any more.
        this.abortController = new AbortController();
        this.runningToolCount = 0;
        this.isActive = false;
        // Drain any messages queued during compaction
        this.messageQueue.drainNext();
      }
    }
  }

  /** Subscribe to queue drain events. Returns unsubscribe function.
   *  When a queued message is ready to process (current turn completed),
   *  the callback is invoked with the message text and its attached images. */
  onQueueDrain(
    callback: (message: string, images?: Array<{ mediaType: string; data: string }>) => void,
  ): () => void {
    return this.messageQueue.onDrain(callback);
  }

  /** Check whether any running tool has interruptBehavior: 'block'.
   *  If tools are running but we don't know which, be conservative and block. */
  private hasBlockingToolsRunning(): boolean {
    return this.runningToolCount > 0;
  }

  /** Send a follow-up message to a completed/stopped sub-agent, resuming its execution. */
  async sendSubAgentMessage(agentId: string, message: string): Promise<ToolResult> {
    const { subAgentRegistry, toolRegistry, sessionManager, callModel, hookManager, systemPromptAssembler, agentRegistry } = this.config;
    if (!subAgentRegistry || !systemPromptAssembler || !agentRegistry) {
      return { content: 'Sub-agent infrastructure not available.', isError: true };
    }

    return executeSendMessage(
      { agent_id: agentId, message },
      {
        sessionId: sessionManager.getActive().id,
        cwd: this.config.cwd,
        allowMutation: true,
        maxOutput: 200_000,
        bashTimeout: 120_000,
        agentSpawn: {
          callModel,
          toolRegistry,
          sessionManager,
          subAgentRegistry,
          hookManager,
          systemPromptAssembler,
          agentRegistry,
        },
      },
    );
  }

  /**
   * Streaming version of sendSubAgentMessage.
   * Yields QueryEngineEvents as the sub-agent runs, so the TUI can render
   * messages in real-time. Updates the registry transcript on completion.
   */
  async *sendSubAgentMessageStreaming(
    agentId: string,
    message: string,
  ): AsyncGenerator<QueryEngineEvent> {
    const { subAgentRegistry, toolRegistry, callModel, hookManager, systemPromptAssembler, agentRegistry } = this.config;
    const parentSessionId = this.config.sessionManager.getActive()?.id;
    const parentSessionDir = parentSessionId ? getSessionDir(parentSessionId) : undefined;
    if (!subAgentRegistry || !systemPromptAssembler || !agentRegistry) {
      yield { type: 'error', data: { message: 'Sub-agent infrastructure not available.' } };
      return;
    }

    // ── Resolve agent (with disk fallback) ──────────────────────────
    let agent = subAgentRegistry.get(agentId);
    let diskInfo: Awaited<ReturnType<typeof findAgentOnDisk>> = null;

    if (!agent) {
      if (!parentSessionDir) {
        yield {
          type: 'error',
          data: { message: `Agent '${agentId}' not found in registry and no session directory available for disk fallback.` },
        };
        return;
      }
      diskInfo = await findAgentOnDisk(agentId, parentSessionDir);

      if (!diskInfo) {
        yield {
          type: 'error',
          data: { message: `Agent '${agentId}' not found in registry or on disk.` },
        };
        return;
      }

      const diskAbortController = new AbortController();
      subAgentRegistry.register({
        id: agentId,
        name: diskInfo.teamName
          ? `${diskInfo.meta.agentType}-${agentId}`
          : `${diskInfo.meta.agentType}-${agentId}`,
        agentType: (diskInfo.meta.agentType as any) || 'general-purpose',
        status: 'stopped',
        prompt: diskInfo.meta.description ?? '',
        sessionId: parentSessionId,
        createdAt: diskInfo.meta.createdAt,
        turnCount: diskInfo.transcript.filter((m: any) => m.role === 'assistant').length,
        messageCount: diskInfo.transcript.length,
        toolCount: 0,
        abortController: diskAbortController,
        notified: true,
        transcript: diskInfo.transcript,
      });

      agent = subAgentRegistry.get(agentId);
      if (!agent) {
        yield { type: 'error', data: { message: `Failed to re-register agent '${agentId}' from disk.` } };
        return;
      }
    }

    if (agent.status === 'running') {
      yield {
        type: 'error',
        data: { message: `Cannot message running agent '${agentId}'. Wait for it to complete.` },
      };
      return;
    }

    const transcript = agent.transcript ?? [];
    const agentType = agent.agentType;
    const agentDef = agentRegistry.get(agentType);

    // ── Build resumed messages ──────────────────────────────────────
    const resumedMessages: any[] = [
      ...trimTranscriptForResume(transcript),
      { role: 'user', content: message },
    ];

    // ── Build sub-agent tooling ─────────────────────────────────────
    const parentDefs = toolRegistry.getDefinitions();
    const filteredDefs = agentDef
      ? filterToolsForResumedAgent(parentDefs, agentDef)
      : parentDefs.filter(t => !GLOBAL_DISALLOWED_FOR_SUBAGENTS.has(t.name));
    const subToolRegistry = new ToolRegistry();
    for (const def of filteredDefs) {
      const registration = toolRegistry.get(def.name);
      if (registration) {
        subToolRegistry.register(def, registration.execute);
      }
    }

    const subPermissionEngine = new PermissionEngine(process.cwd());
    subPermissionEngine.setMode(PermissionMode.AUTO);

    const subSessionManager = new SessionManager(true);
    subSessionManager.create({
      title: `Sub-agent: ${agentType} (resumed)`,
      cwd: process.cwd(),
      parentSessionId: this.config.sessionManager.getActive()?.id,
    });

    const subCheckpointManager = new CheckpointManager();

    // ── Build system prompt ─────────────────────────────────────────
    let systemPromptText: string;
    if (diskInfo?.systemPrompt) {
      systemPromptText = diskInfo.systemPrompt;
    } else if (agentDef) {
      try {
        const workerPrompt = await systemPromptAssembler.assemble({
          cwd: process.cwd(),
          permissionMode: 'auto',
          agentRole: 'worker',
        });
        const envPart = workerPrompt.parts.find(p => p.name === 'env_info');
        const permPart = workerPrompt.parts.find(p => p.name === 'permission_mode');
        const extra = [envPart?.content, permPart?.content].filter(Boolean).join('\n\n');
        systemPromptText = extra
          ? agentDef.getSystemPrompt() + '\n\n' + extra
          : agentDef.getSystemPrompt();
      } catch {
        systemPromptText = agentDef.getSystemPrompt();
      }
    } else {
      systemPromptText = [
        'You are a sub-agent worker spawned by Coderix to complete a specific task.',
        'Complete the task efficiently using the tools available to you.',
        'You CANNOT spawn additional sub-agents.',
        'Do not ask the user questions — you operate autonomously.',
      ].join('\n');
    }

    const workerPrompt: SystemPrompt = {
      prompt: systemPromptText,
      parts: [{ name: `agent-${agentType}`, content: systemPromptText, priority: 0 }],
    };

    const subAbortController = new AbortController();
    subAgentRegistry.update(agentId, {
      status: 'running',
      abortController: subAbortController,
    });

    // Update team config status so TeamPanel shows the resumed agent
    if (diskInfo?.teamName && parentSessionDir) {
      const { updateMemberInTeam } = await import('../utils/swarm/teamHelpers.js');
      updateMemberInTeam(parentSessionDir, diskInfo.teamName, agentId, { status: 'running' }).catch(() => {});
    }

    // ── Run the query loop ──────────────────────────────────────────
    let assistantTurnCount = 0;
    let toolCount = 0;
    const newTranscript: any[] = [];

    try {
      const generator = query({
        sessionId: subSessionManager.getActive().id,
        cwd: process.cwd(),
        messages: resumedMessages,
        systemPrompt: workerPrompt,
        toolRegistry: subToolRegistry,
        permissionEngine: subPermissionEngine,
        sessionManager: subSessionManager,
        checkpointManager: subCheckpointManager,
        abortController: subAbortController,
        maxTurns: agentDef?.maxTurns ?? 200,
        contextBudget: agentDef?.contextBudget ?? 120_000,
        compactThreshold: 0.85,
        autoCompactEnabled: this.config.autoCompactEnabled ?? true,
        callModel: this.config.callModel,
        hookManager,
      });

      for await (const msg of generator) {
        if (subAbortController.signal.aborted) break;

        switch (msg.type) {
          case 'stream_event': {
            yield { type: 'message', data: msg };
            break;
          }
          case 'assistant': {
            assistantTurnCount++;
            newTranscript.push(msg.message);
            const blocks = Array.isArray(msg.message.content) ? msg.message.content : [];
            toolCount += blocks.filter((b: any) => b.type === 'tool_use').length;
            yield { type: 'message', data: msg };
            break;
          }
          case 'user': {
            newTranscript.push(msg.message);
            yield { type: 'message', data: msg };
            break;
          }
          case 'system': {
            if (msg.subtype === 'permission_required') {
              yield { type: 'permission_required', deferred: msg.deferred };
            } else if (msg.subtype === 'question_required') {
              yield { type: 'question_required', deferred: msg.deferred };
            } else if (msg.subtype === 'error') {
              yield { type: 'error', data: { message: msg.error.message } };
            } else {
              yield { type: 'message', data: msg };
            }
            break;
          }
          case 'usage': {
            // Update the sub-agent's rolling token usage from the engine's
            // authoritative snapshot (read straight from its session manager).
            const usage = subSessionManager.getActive().tokenUsage;
            subAgentRegistry.update(agentId, {
              turnCount: agent.turnCount + assistantTurnCount,
              messageCount: transcript.length + newTranscript.length,
              toolCount: agent.toolCount + toolCount,
              tokenUsage: {
                inputTokens: usage.inputTokens,
                outputTokens: usage.outputTokens,
                cacheCreationInputTokens: usage.cacheCreationInputTokens,
                cacheReadInputTokens: usage.cacheReadInputTokens,
                totalTokens: usage.totalTokens,
              },
            });
            break;
          }
        }
      }

      // ── Finalize ──────────────────────────────────────────────────
      const finalStatus = subAbortController.signal.aborted ? 'stopped' : 'done';
      const cumulativeTranscript = [...transcript, ...newTranscript];
      const finalUsage = subSessionManager.getActive().tokenUsage;
      subAgentRegistry.update(agentId, {
        status: finalStatus,
        finishedAt: Date.now(),
        turnCount: agent.turnCount + assistantTurnCount,
        messageCount: cumulativeTranscript.length,
        toolCount: agent.toolCount + toolCount,
        transcript: cumulativeTranscript,
        tokenUsage: {
          inputTokens: finalUsage.inputTokens,
          outputTokens: finalUsage.outputTokens,
          cacheCreationInputTokens: finalUsage.cacheCreationInputTokens,
          cacheReadInputTokens: finalUsage.cacheReadInputTokens,
          totalTokens: finalUsage.totalTokens,
        },
      });

      if (parentSessionDir) {
        saveAgentTranscript(agentId, cumulativeTranscript, parentSessionDir).catch(() => {});
        writeAgentMetadata(agentId, {
          agentType,
          worktreePath: undefined,
          description: agent.prompt,
          createdAt: agent.createdAt,
          finishedAt: Date.now(),
        }, parentSessionDir).catch(() => {});
        if (diskInfo?.teamName) {
          const { updateMemberInTeam } = await import('../utils/swarm/teamHelpers.js');
          updateMemberInTeam(parentSessionDir, diskInfo.teamName, agentId, {
            status: finalStatus,
            finishedAt: Date.now(),
          }).catch(() => {});
        }
      }

      yield {
        type: 'done',
        data: { sessionId: subSessionManager.getActive().id, agentId },
      };
    } catch (err) {
      const errorMsg = err instanceof Error ? err.message : String(err);
      const errorUsage = subSessionManager.getActive().tokenUsage;
      subAgentRegistry.update(agentId, {
        status: 'error',
        finishedAt: Date.now(),
        turnCount: agent.turnCount + assistantTurnCount,
        error: errorMsg,
        tokenUsage: {
          inputTokens: errorUsage.inputTokens,
          outputTokens: errorUsage.outputTokens,
          cacheCreationInputTokens: errorUsage.cacheCreationInputTokens,
          cacheReadInputTokens: errorUsage.cacheReadInputTokens,
          totalTokens: errorUsage.totalTokens,
        },
      });
      if (diskInfo?.teamName && parentSessionDir) {
        const { updateMemberInTeam } = await import('../utils/swarm/teamHelpers.js');
        updateMemberInTeam(parentSessionDir, diskInfo.teamName, agentId, {
          status: 'error',
          finishedAt: Date.now(),
        }).catch(() => {});
      }
      yield { type: 'error', data: { message: errorMsg } };
    }
  }

  async resume(sessionId: string): Promise<Session> {
    const session = this.config.sessionManager.resume(sessionId);
    this.permissionEngine.setCwd(session.cwd);
    this.checkpointManager.loadFromDisk(sessionId);
    return session;
  }

  fork(fromTurn?: number): Session {
    const session = this.config.sessionManager.getActive();
    return this.config.sessionManager.fork({ sessionId: session.id, fromTurn, cwd: this.config.cwd });
  }

  rewind(toTurn: number): Session {
    const session = this.config.sessionManager.getActive();
    return this.config.sessionManager.rewind(session.id, toTurn);
  }

  getPermissionEngine(): PermissionEngine {
    return this.permissionEngine;
  }

  getSessionManager(): SessionManager {
    return this.config.sessionManager;
  }

  setPermissionMode(mode: PermissionMode): void {
    this.permissionEngine.setMode(mode);

    // ConfigChange hook (non-blockable)
    if (this.config.hookManager) {
      try {
        const session = this.config.sessionManager.getActive();
        if (session) {
          this.config.hookManager.onConfigChange(
            session.id,
            this.config.cwd,
            ['permissionMode'],
            { permissionMode: mode },
            undefined,
          ).catch(() => {});
        }
      } catch {
        // Non-blockable: session may not be active yet
      }
    }
  }

  /**
   * Add a permission rule for the current session (in-memory, not persisted).
   * Rule content is extracted from the tool input for content-aware matching.
   */
  addPermissionRule(
    toolName: string,
    ruleContent: string | undefined,
    behavior: PermissionRule['behavior'],
  ): void {
    this.permissionEngine.addPermissionRule({
      toolName,
      ruleContent,
      behavior,
      source: 'session',
    });
  }

  /**
   * Persist a permission rule to ~/.coderix/settings.json so it survives
   * across sessions. Also adds it as a session rule for immediate effect.
   */
  persistPermissionRule(
    toolName: string,
    ruleContent: string | undefined,
    behavior: PermissionRule['behavior'],
  ): void {
    // Add session rule for immediate effect
    this.addPermissionRule(toolName, ruleContent, behavior);

    // Persist to settings.json
    const settings = loadSettings();
    const allow = settings.permissions?.allow ?? [];
    // Avoid duplicates
    const exists = allow.some(
      (r) => r.toolName === toolName && r.ruleContent === ruleContent,
    );
    if (!exists) {
      settings.permissions = {
        ...settings.permissions,
        allow: [
          ...allow,
          { toolName, ruleContent, behavior },
        ],
      };
      saveSettings(settings);
    }
  }

  async shutdown(): Promise<void> {
    this.interrupt();
    const session = this.config.sessionManager.getActive();
    this.config.sessionManager.saveSession(session);
    // Drain pending memory extraction before shutdown
    await drainMemoryExtraction(30_000);
  }

}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

const modelName = (m: string | ModelItem): string =>
  typeof m === 'string' ? m : m.name;

const modelMaxContext = (m: string | ModelItem): number | undefined =>
  typeof m === 'string' ? undefined : m.price?.max_context;

/**
 * Look up a model's max context window from settings.model_list.
 *
 * Resolution order matches Coderix's model resolution:
 *   1. Find the model by exact name in any entry's model list
 *   2. If not found, use the first model in the first entry
 *   3. If nothing works, return undefined
 */
/** Trim large tool outputs in historical messages to prevent context bloat
 *  across repeated sub-agent resumes. Caps tool_result content at a limit so
 *  the model still sees all the context without O(N) duplication of giant
 *  outputs from prior turns. */
function trimTranscriptForResume(messages: any[]): any[] {
  const MAX_TOOL_OUTPUT_TOKENS = 2000;
  return messages.map((msg) => {
    if (msg.role !== 'user') return msg;
    const content = Array.isArray(msg.content) ? msg.content : [];
    const hasLargeOutput = content.some(
      (b: any) => b.type === 'tool_result' && typeof b.content === 'string'
        && countTokens(b.content) > MAX_TOOL_OUTPUT_TOKENS,
    );
    if (!hasLargeOutput) return msg;
    return {
      ...msg,
      content: content.map((b: any) => {
        if (b.type !== 'tool_result' || typeof b.content !== 'string'
            || countTokens(b.content) <= MAX_TOOL_OUTPUT_TOKENS) return b;
        const trimmed = truncateToTokenLimit(b.content, MAX_TOOL_OUTPUT_TOKENS);
        const originalTokens = countTokens(b.content);
        return {
          ...b,
          content: trimmed
            + `\n... [trimmed ${originalTokens - countTokens(trimmed)} tokens]`,
        };
      }),
    };
  });
}

function resolveModelMaxContext(
  model: string,
  modelList: ModelEntry[],
): number | undefined {
  for (const entry of modelList) {
    const found = entry.model.find((m) => modelName(m) === model);
    if (found) {
      return modelMaxContext(found);
    }
  }
  // Fallback: first model of first entry
  if (modelList.length > 0) {
    const first = modelList[0]!.model[0];
    if (first) return modelMaxContext(first);
  }
  return undefined;
}
