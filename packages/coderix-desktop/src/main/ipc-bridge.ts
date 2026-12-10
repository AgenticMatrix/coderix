/**
 * IPC Bridge — Main ↔ Renderer communication layer
 *
 * Implements all IPC channel handlers per ADR-001 §2.5.
 * Bridges the Coderix core engine (QueryEngine) with the Electron renderer.
 *
 * Architecture:
 *   Renderer (React)  ←→  Preload (contextBridge)  ←→  ipcMain (this file)  ←→  QueryEngine
 *                                ipcRenderer                        ipcMain.handle/on
 */

import { ipcMain, BrowserWindow, app, dialog, shell } from 'electron';
import { randomUUID } from 'node:crypto';
import { execSync, spawnSync } from 'node:child_process';
import { readFile, writeFile } from 'node:fs/promises';
import { readdir, stat } from 'node:fs/promises';
import { readFileSync, writeFileSync, existsSync, mkdirSync, statSync } from 'node:fs';
import { join, resolve, normalize, relative, isAbsolute, dirname } from 'node:path';
import { homedir } from 'node:os';
import { createReadStream } from 'node:fs';
import type { Stats } from 'node:fs';

import type {
  Session,
  SessionSummary,
  StreamEvent,
  DeferredPermission,
  DeferredQuestion,
  CompletionUsage,
  ContentBlock,
  Message,
} from '../../../../packages/coderix-core/src/index.js';
import type { CoderSettings, ModelItem } from '../../../../packages/coderix-core/src/index.js';
import { QueryEngine, SessionManager, PermissionMode, SkillRegistry, setSkillRegistry } from '../../../../packages/coderix-core/src/index.js';
import type { QueryEngineEvent, AgentEngine, EventBus, ToolRequestEvent, SubAgentRecord, TaskLifecycleEvent } from '../../../../packages/coderix-core/src/index.js';
import { loadSettings, saveSettings, loadDesktopConfig, writeSessionMeta, sessionDir, SESSIONS_DIR, releaseAllProcessLeases, testModelConnection, resolvePermissionMode, resolveModelByName, getAgentTranscript, saveAgentTranscript, loadPluginManifests, createCallModel, summarizeSessionTitle, platformDefaultWorkspaceDir, resolveDefaultWorkspaceDir, isValidBase64Image, isSupportedImageMediaType, normalizeMaxContext } from '../../../../packages/coderix-core/src/index.js';
import type { McpManager } from '../../../../packages/coderix-core/src/index.js';
import { testMcpServer, getMcpConfig, addMcpConfig, removeServerPermanently, restoreServer, setSecret, clearServerSecrets } from '../../../../packages/coderix-core/src/index.js';
import { runClaudeCodeQuery, getClaudeSessionId, getClaudeCumulativeUsage, loadClaudeSubagentTranscript } from './claude-code-engine.js';
import { normalizeSubAgentEvent } from './subagent-events.js';
import { claudeCodeRuntimeStatus, ensureClaudeCodeInstalled } from './claude-code-runtime.js';
import { listAvailableSkills, listCustomSkillDirs, addCustomSkillDir, removeCustomSkillDir, coderixSkillDirs, listCoderixSkills } from './skills.js';
import { scanSteps } from './cad-step-scanner.js';
import { safeSend } from './safe-send.js';

import type { WindowManager } from './window-manager.js';
import type { FileWatcherManager } from './file-watcher.js';
import type { TerminalManager } from './native-terminal.js';

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

export interface IpcBridgeConfig {
  windowManager: WindowManager;
  fileWatcher: FileWatcherManager;
  terminalManager: TerminalManager;
  sessionManager: SessionManager;
  workDir: string;
  model: string;
  reloadQueryEngine?: (workDir?: string, model?: string) => Promise<void>;
  /** Build a QueryEngine bound to one session (invoked lazily on first submit). */
  createEngineForSession?: (session: Session) => Promise<QueryEngine>;
  /** List configured MCP servers with live status (for the picker UI). */
  listMcpServers?: (cwd: string) => Promise<import('../../../../packages/coderix-core/src/mcp/manager.js').McpServerStatus[]>;
  /** The workspace's cached McpManager — used for test / enable / remove actions. */
  getMcpManager?: (cwd: string) => Promise<McpManager>;
  /** Reap a session's spawned bash processes (session delete). */
  killSessionProcesses?: (sessionId: string) => void;
  /** Shared EventBus the per-session engine emits sub-agent lifecycle events on. */
  eventBus?: EventBus;
}

/** Shared state a fresh engine bootstrap needs (no per-session callModel here). */
export interface EngineBootstrapConfig {
  /** Workspace to bind. Omit to keep the current workspace (model-only reload). */
  cwd?: string;
  model: string;
  sessionManager: SessionManager;
}

export interface IpcBridge {
  initEngine(config: EngineBootstrapConfig): Promise<void>;
  setEngine(engine: AgentEngine): void;
  readonly engine: AgentEngine;
  destroy(): void;
  /**
   * Graceful teardown: unwind every in-flight turn and drain pending transcript
   * writes. Unlike {@link destroy}, this is async and must be awaited before the
   * app exits. Leases are released in {@link destroy}, so they are freed even
   * when this times out.
   */
  shutdown(): Promise<void>;
}

// ---------------------------------------------------------------------------
// Channel name constants — keep in sync with preload/index.ts
// ---------------------------------------------------------------------------

export const IPC_CHANNELS = {
  // Request / Response
  QUERY_SUBMIT: 'query:submit',
  QUERY_INTERRUPT: 'query:interrupt',
  SESSION_LIST: 'session:list',
  SESSION_GET: 'session:get',
  SESSION_LOAD: 'session:load',
  SESSION_HISTORY: 'session:history',
  SESSION_CLAIM: 'session:claim',
  SESSION_FORK: 'session:fork',
  SESSION_DELETE: 'session:delete',
  SESSION_SET_MODEL: 'session:setModel',
  SESSION_SET_SKILLS: 'session:setSkills',
  SESSION_SET_MCP_SERVERS: 'session:setMcpServers',
  SESSION_SET_AGENT_TYPE: 'session:setAgentType',
  SESSION_SET_CWD: 'session:setCwd',
  SESSION_TITLE_UPDATED: 'session:titleUpdated',
  PLUGINS_LIST: 'plugins:list',
  MCP_LIST: 'mcp:list',
  MCP_CATALOG: 'mcp:catalog',
  MCP_TEST: 'mcp:test',
  MCP_SET_ENABLED: 'mcp:setEnabled',
  MCP_CONFIGURE: 'mcp:configure',
  MCP_REMOVE: 'mcp:remove',
  SKILLS_LIST: 'skills:list',
  SKILLS_LIST_DIRS: 'skills:listDirs',
  SKILLS_ADD_DIR: 'skills:addDir',
  SKILLS_REMOVE_DIR: 'skills:removeDir',
  PERMISSION_APPROVE: 'permission:approve',
  PERMISSION_APPROVE_SESSION: 'permission:approveSession',
  PERMISSION_APPROVE_ALWAYS: 'permission:approveAlways',
  PERMISSION_DENY: 'permission:deny',
  PERMISSION_SET_MODE: 'permission:setMode',
  FS_READ_FILE: 'fs:readFile',
  FS_WRITE_FILE: 'fs:writeFile',
  FS_LIST_DIR: 'fs:listDir',
  FS_LIST_CAD_FILES: 'fs:listCadFiles',
  CAD_LIST_STEPS: 'cad:listSteps',
  FS_WATCH: 'fs:watch',
  FS_SEARCH: 'fs:search',
  TERMINAL_CREATE: 'terminal:create',
  TERMINAL_WRITE: 'terminal:write',
  TERMINAL_RESIZE: 'terminal:resize',
  TERMINAL_DESTROY: 'terminal:destroy',
  CONFIG_GET: 'config:get',
  CONFIG_SET: 'config:set',
  CONFIG_GET_MODEL_LIST: 'config:getModelList',
  CONFIG_TEST_CONNECTION: 'config:testConnection',
  CLAUDE_CODE_RUNTIME_STATUS: 'claudeCode:runtimeStatus',
  CLAUDE_CODE_RUNTIME_INSTALL: 'claudeCode:runtimeInstall',
  APP_VERSION: 'app:version',
  APP_CHECK_UPDATE: 'app:checkUpdate',
  APP_QUIT: 'app:quit',
  APP_OPEN_EXTERNAL: 'app:openExternal',

  // Push (main → renderer)
  STREAM_BLOCK: 'stream:block',       // combined block event (for preload compatibility)
  STREAM_BLOCK_START: 'stream:blockStart',
  STREAM_BLOCK_DELTA: 'stream:blockDelta',
  STREAM_BLOCK_STOP: 'stream:blockStop',
  STREAM_TOOL_STATE: 'stream:toolState',
  STREAM_TOOL_RESULT: 'stream:toolResult',
  STREAM_DONE: 'stream:done',
  STREAM_TURN_DONE: 'stream:turnDone',
  STREAM_ERROR: 'stream:error',
  STREAM_RETRY: 'stream:retry',
  STREAM_PHASE: 'stream:phase',
  STREAM_TASKS: 'stream:tasks',
  STREAM_COMPACT: 'stream:compact',
  STATE_PERMISSION_REQ: 'state:permissionReq',
  STATE_QUESTION_REQ: 'state:questionReq',
  STATE_TOKEN_USAGE: 'state:tokenUsage',
  STATE_COST_UPDATE: 'state:costUpdate',
  STATE_COMPACT: 'state:compact',
  AGENT_UPDATE: 'agent:update',
  AGENT_TRANSCRIPT: 'agent:transcript',
  FS_FILE_CHANGED: 'fs:fileChanged',
  WINDOW_FOCUS: 'window:focus',
  APP_UPDATE_AVAILABLE: 'app:updateAvailable',
  BROWSER_OPEN_URL: 'browser:open-url',
} as const;

// ---------------------------------------------------------------------------
// Helper: get the main BrowserWindow
// ---------------------------------------------------------------------------

function getMainWindow(windowManager: WindowManager): BrowserWindow | null {
  return windowManager.getMainWindow() ?? null;
}

/** An image as the renderer sends it: raw base64, no `data:` prefix. */
interface IncomingImage {
  mediaType: string;
  data: string;
  name?: string;
}

/** Hard cap mirroring the Composer's `MAX_IMAGES`. */
const MAX_IMAGES_PER_MESSAGE = 8;

/**
 * Conversation window sizes for the renderer.
 *
 * The chat view loads a tail page and pages backwards on demand, so opening a
 * long conversation never serializes its whole transcript across IPC (the
 * largest real sessions are >100 MB). A page is a soft limit — the core aligns
 * it up to a user-turn boundary so a turn's tool calls never split across pages.
 */
const CHAT_PAGE_MESSAGES = 60;
const MAX_CHAT_PAGE_MESSAGES = 500;

/**
 * Validate images from the renderer before they reach a provider.
 *
 * This is the trust boundary: the renderer's own checks exist to give the user
 * a reason, but only this copy decides what is sent. A block whose base64 does
 * not decode as the media type it claims makes the provider reject the entire
 * request (400 "unsupported image"), which would kill the turn — so a bad image
 * is dropped with a warning rather than failing the message. Same reasoning as
 * `claude-image-guard.ts`, applied to user attachments.
 */
function sanitizeIncomingImages(images: IncomingImage[] | undefined): IncomingImage[] {
  if (!Array.isArray(images) || images.length === 0) return [];

  const valid: IncomingImage[] = [];
  for (const image of images) {
    if (valid.length >= MAX_IMAGES_PER_MESSAGE) {
      console.warn(`[IpcBridge] dropping image beyond the ${MAX_IMAGES_PER_MESSAGE}-image cap`);
      break;
    }
    const mediaType = typeof image?.mediaType === 'string' ? image.mediaType.toLowerCase() : '';
    const data = typeof image?.data === 'string' ? image.data : '';
    if (!isSupportedImageMediaType(mediaType) || !isValidBase64Image(mediaType, data)) {
      console.warn(`[IpcBridge] dropping invalid image attachment (${mediaType || 'unknown type'})`);
      continue;
    }
    valid.push({ mediaType, data, ...(image.name ? { name: image.name } : {}) });
  }
  return valid;
}

/** Build the user turn's content blocks: images first, then the text (if any). */
function buildUserContent(text: string, images: IncomingImage[]): ContentBlock[] {
  const blocks: ContentBlock[] = images.map((image) => ({
    type: 'image' as const,
    source: { type: 'base64' as const, media_type: image.mediaType, data: image.data },
  }));
  if (text.trim()) blocks.push({ type: 'text', text });
  return blocks;
}

/**
 * Strip non-serializable / heavy fields from a SubAgentRecord before it crosses
 * the IPC boundary. `abortController`, `_backgroundResolve`, `pendingMessages`,
 * `transcript` and `liveToolCalls` are runtime-only or large; the renderer only
 * needs the summary + result to render the side pane.
 */
function sanitizeSubAgent(agent: SubAgentRecord): Record<string, unknown> {
  return {
    id: agent.id,
    name: agent.name,
    agentType: agent.agentType,
    status: agent.status,
    prompt: agent.prompt,
    description: agent.description,
    // The registry is a process-wide singleton shared by every per-session
    // engine; the renderer needs the owning conversation to scope its counts.
    sessionId: agent.sessionId,
    createdAt: agent.createdAt,
    finishedAt: agent.finishedAt,
    turnCount: agent.turnCount,
    messageCount: agent.messageCount,
    toolCount: agent.toolCount,
    result: agent.result,
    error: agent.error,
    outputPath: agent.outputPath,
    toolUseId: agent.toolUseId,
    // Live transcript (shared reference) — forwarded so the side pane can
    // render the sub-agent conversation in real time. The final completion
    // update drops it, but the renderer preserves the last snapshot.
    transcript: agent.transcript,
  };
}

// ---------------------------------------------------------------------------
// registerIpcHandlers
// ---------------------------------------------------------------------------

export function createIpcBridge(config: IpcBridgeConfig): IpcBridge {
  const { windowManager, fileWatcher, terminalManager, sessionManager: initialSessionManager } = config;

  // Internal state
  let sessionManager: SessionManager | null = initialSessionManager;
  let currentWorkDir = resolve(config.workDir || process.cwd());
  let currentModel = config.model || 'deepseek-v4-pro';
  let activeEngine: AgentEngine = 'coderix';
  // Per-session abort controllers: one in-flight stream per session id, so
  // starting a query in one session never aborts another session's stream.
  const abortControllers = new Map<string, AbortController>();
  // Per-session stream epoch: a monotonic counter bumped on every sendMessage so
  // the renderer can ignore a stale turn's late terminal events (done/error)
  // after an interrupt-and-resend. Mirrors ZCode's inputId turn anchoring.
  const streamEpochs = new Map<string, number>();
  // One QueryEngine per concurrently-running session. The in-process coderix
  // engine is serial per instance (`isActive`/`messageQueue`/`abortController`
  // are instance fields), so true parallel requires an instance per session.
  // Engines are built lazily on first submit via the config factory and evicted
  // on session delete / engine reload.
  const engineBySession = new Map<string, QueryEngine>();
  const createEngineForSession = config.createEngineForSession ?? null;
  const listMcpServers = config.listMcpServers ?? null;
  const getMcpManager = config.getMcpManager ?? null;
  const killSessionProcesses = config.killSessionProcesses ?? null;

  const getEngineForSession = async (session: Session): Promise<QueryEngine> => {
    const existing = engineBySession.get(session.id);
    if (existing) return existing;
    if (!createEngineForSession) {
      throw new Error('QueryEngine factory not initialized');
    }
    const engine = await createEngineForSession(session);
    engineBySession.set(session.id, engine);
    // The engine queues a message instead of rejecting it when a previous turn
    // is still running. Nothing else drains that queue on the desktop side, so
    // without this subscription a queued message is simply lost — the user sees
    // their input vanish and the next one fail with "no end signal".
    engine.onQueueDrain((message, images) => {
      void startTurn({
        query: message,
        sessionId: session.id,
        images: images?.map((img) => ({ mediaType: img.mediaType, data: img.data })),
      }).catch((err: unknown) => {
        safeSend(getMainWindow(windowManager), IPC_CHANNELS.STREAM_ERROR, {
          message: sanitizeErrorMessage(err instanceof Error ? err.message : String(err)),
          code: 'RUNTIME',
          sessionId: session.id,
        });
      });
    });
    return engine;
  };

  // Permission / AskUserQuestion prompts keyed by tool-use id. A tool-use id is
  // globally unique across the process, so this is what lets two sessions prompt
  // concurrently without one overwriting the other's deferred (the old single
  // `pendingPermission`/`pendingQuestion` globals could only hold one at a time).
  interface PendingPermission {
    deferred: DeferredPermission;
    toolName: string;
    isClaudeCode: boolean;
    sessionId: string;
  }
  interface PendingQuestionEntry {
    deferred: DeferredQuestion;
    sessionId: string;
  }
  const pendingPermissions = new Map<string, PendingPermission>();
  const pendingQuestions = new Map<string, PendingQuestionEntry>();

  // Background tasks per session. The turn's answer can land while a
  // `run_in_background` command is still running; the renderer needs that to
  // stay out of "idle" until the last task settles.
  interface RunningTaskInfo {
    id: string;
    type?: string;
    description?: string;
    startedAt: number;
  }
  const runningTasksBySession = new Map<string, Map<string, RunningTaskInfo>>();

  const publishRunningTasks = (sessionId: string): void => {
    if (!sessionId) return;
    const tasks = runningTasksBySession.get(sessionId);
    safeSend(getMainWindow(windowManager), IPC_CHANNELS.STREAM_TASKS, {
      sessionId,
      tasks: tasks ? [...tasks.values()] : [],
    });
  };

  const taskStarted = (sessionId: string, task: RunningTaskInfo): void => {
    if (!sessionId) return;
    let tasks = runningTasksBySession.get(sessionId);
    if (!tasks) {
      tasks = new Map();
      runningTasksBySession.set(sessionId, tasks);
    }
    tasks.set(task.id, task);
    publishRunningTasks(sessionId);
  };

  const taskEnded = (sessionId: string, taskId: string): void => {
    const tasks = runningTasksBySession.get(sessionId);
    if (!tasks?.delete(taskId)) return;
    if (tasks.size === 0) runningTasksBySession.delete(sessionId);
    publishRunningTasks(sessionId);
  };

  let updateListenersBound = false;
  let permissionsState: {
    resolve: ((value: boolean) => void) | null;
    reject: ((reason: Error) => void) | null;
  } = { resolve: null, reject: null };
  let questionsState: {
    resolve: ((value: Record<string, string | string[]>) => void) | null;
    reject: ((reason: Error) => void) | null;
  } = { resolve: null, reject: null };

  function bindUpdaterListeners(autoUpdater: {
    on: (...args: any[]) => any;
  }): void {
    if (updateListenersBound) return;
    updateListenersBound = true;

    autoUpdater.on('update-available', (info: { version?: string }) => {
      const mw = getMainWindow(windowManager);
      safeSend(mw, IPC_CHANNELS.APP_UPDATE_AVAILABLE, {
        updateAvailable: true,
        version: info?.version,
        currentVersion: app.getVersion(),
      });
    });

    autoUpdater.on('update-not-available', () => {
      const mw = getMainWindow(windowManager);
      safeSend(mw, IPC_CHANNELS.APP_UPDATE_AVAILABLE, {
        updateAvailable: false,
        currentVersion: app.getVersion(),
      });
    });

    autoUpdater.on('error', (error: Error) => {
      const mw = getMainWindow(windowManager);
      safeSend(mw, IPC_CHANNELS.APP_UPDATE_AVAILABLE, {
        updateAvailable: false,
        error: sanitizeErrorMessage(error.message),
      });
    });
  }

  // -----------------------------------------------------------------------
  // Request / Response channels
  // -----------------------------------------------------------------------

  // ── Query ──────────────────────────────────────────────────────────────

  interface TurnSubmission {
    query: string;
    sessionId?: string;
    skills?: string[];
    images?: IncomingImage[];
  }

  /**
   * Start one turn. Extracted from the IPC handler so a message the engine
   * queued while busy can be started from `onQueueDrain` through the exact same
   * path — without this, an engine-side queue would be a place messages go to
   * disappear.
   */
  const startTurn = async (payload: TurnSubmission) => {
    if (!sessionManager) {
      throw new Error('SessionManager not initialized');
    }
    if (activeEngine === 'coderix' && !createEngineForSession) {
      throw new Error('QueryEngine factory not initialized');
    }

    const { query: userInput, sessionId, skills } = payload;
    const images = sanitizeIncomingImages(payload.images);

    // Ensure an active session exists (the renderer normally creates one before
    // submitting; this covers the bare-submit fallback).
    if (!sessionManager.tryGetActive()) {
      sessionManager.create({ title: '新对话', cwd: currentWorkDir, model: currentModel });
    }

    // Switch to requested session if it exists. `resumeOrFork` never writes
    // into a conversation another live client owns — it copies it instead.
    let forkedFrom: string | undefined;
    if (sessionId) {
      try {
        const resumed = sessionManager.resumeOrFork(sessionId);
        if (resumed.forkedFrom) forkedFrom = resumed.forkedFrom;
      } catch {
        // Session doesn't exist — keep using the current (newly created) one
        console.warn(`[IpcBridge] Session not found: ${sessionId}, using current session`);
      }
    }

    // A plugin session (bound to an agent identity) must run on the in-process
    // Coderix engine — it is the only path that stitches the plugin's system
    // prompt, skills, and MCP tools. The claude-code engine has no notion of a
    // plugin agent, so it would silently drop the identity (see cad-harness).
    const engine: AgentEngine =
      activeEngine === 'claude-code' && !sessionManager.getActive()?.agentType
        ? 'claude-code'
        : 'coderix';
    if (engine === 'coderix' && !createEngineForSession) {
      throw new Error('QueryEngine factory not initialized');
    }

    // The session's workspace is final at creation (the default-workspace base,
    // or the user-selected project) — no per-conversation subdir is minted here.

    // The session id this stream belongs to — captured as a local so every push
    // event from this query is tagged correctly even as other sessions stream
    // concurrently (no shared global to race on).
    const streamSessionId = sessionManager.getActive()?.id ?? sessionId ?? '';
    const streamEpoch = (streamEpochs.get(streamSessionId) ?? 0) + 1;
    streamEpochs.set(streamSessionId, streamEpoch);

    // Abort any existing query for THIS session only (one turn per session),
    // never another session's in-flight stream.
    const prevController = abortControllers.get(streamSessionId);
    if (prevController) {
      prevController.abort();
      await new Promise((r) => setTimeout(r, 0));
    }
    const controller = new AbortController();
    abortControllers.set(streamSessionId, controller);

    const mainWindow = getMainWindow(windowManager);
    if (!mainWindow) throw new Error('No main window');

    // Start streaming in background (don't await — send via push channels)
    const activeConfig = loadDesktopConfig();

    // Resolve the active session's own model + endpoint so a per-session model
    // switch (which no longer mutates the global default) still drives the
    // engine. Falls back to the global config when the session has no bound
    // model yet.
    const activeSession = sessionManager.getActive();
    // The renderer's payload is authoritative when it carries a non-empty list,
    // but a reloaded plugin session (cad-harness, blender-harness, …) must keep
    // its persisted skill selection even if the renderer hasn't re-hydrated it
    // yet after a restart — fall back to the session's own skills so reopening
    // the app doesn't silently drop which skills the conversation was using.
    const effectiveSkills =
      skills && skills.length > 0 ? skills : (activeSession?.skills ?? []);
    const activeSessionModel = activeSession?.model;
    const sessionResolved =
      activeSessionModel && activeSessionModel !== 'unknown'
        ? resolveModelByName(activeSessionModel)
        : undefined;

    // The claude-code engine needs the model's configured context window to
    // size its auto-compact threshold; fall back to the global default model's
    // window when the session's own entry doesn't declare one, and to the 512K
    // app-wide default when neither does.
    const sessionMaxContext = normalizeMaxContext(
      sessionResolved?.maxContext ?? activeConfig.maxContext,
    );

    // Remember the currency this session's prices are denominated in so a
    // reloaded session formats its persisted cost with the right symbol
    // instead of silently falling back to USD.
    const resolvedCurrency = sessionResolved?.currency ?? activeSession?.currency ?? activeConfig.currency;
    if (activeSession && resolvedCurrency) {
      sessionManager.setCurrency(activeSession.id, resolvedCurrency);
    }

    // The claude-code engine must run in the session's OWN workspace — where its
    // claude session lives — not the global `currentWorkDir`, which may still be
    // the boot default if this session was resumed without a prior SESSION_LOAD.
    // Fall back to `currentWorkDir` when the session's cwd is missing/deleted.
    const sessionCwd = activeSession?.cwd ? resolve(activeSession.cwd) : '';
    const engineCwd = sessionCwd && existsSync(sessionCwd) ? sessionCwd : currentWorkDir;

    // One line per turn: the resolved directory is otherwise invisible, and a
    // mismatch (turn running in A while the UI/session say B) then only surfaces
    // as "the agent wrote somewhere I can't see" — hours later. Also flag the
    // case where the session we resolved isn't the one the renderer asked for.
    if (sessionId && activeSession && activeSession.id !== sessionId) {
      console.warn(
        `[turn] session mismatch: renderer submitted ${sessionId}, running ${activeSession.id}`,
      );
    }
    console.log(
      `[turn] session=${activeSession?.id ?? '?'} cwd=${engineCwd}` +
        (sessionCwd && engineCwd !== sessionCwd ? ` (fallback; session cwd ${sessionCwd} unusable)` : ''),
    );

    // Resolve (or lazily build) the in-process engine bound to this session and
    // apply its per-session skill selection. The claude-code engine receives the
    // same list via `runClaudeCodeQuery`.
    let coderixEngine: QueryEngine | null = null;
    if (engine === 'coderix') {
      coderixEngine = await getEngineForSession(activeSession);
      coderixEngine.setSkills(effectiveSkills);
    }

    const engineStream: AsyncGenerator<QueryEngineEvent> =
      engine === 'claude-code'
        ? runClaudeCodeQuery({
            prompt: userInput,
            images,
            sessionId: streamSessionId,
            cwd: engineCwd,
            history: activeSession ? [...activeSession.messages] : [],
            permissionMode: resolvePermissionMode(loadSettings()) as PermissionMode,
            model: sessionResolved?.model ?? activeConfig.model,
            baseUrl: sessionResolved?.baseUrl ?? activeConfig.baseUrl,
            apiKey: sessionResolved?.apiKey ?? activeConfig.apiKey,
            protocol: sessionResolved?.protocol ?? activeConfig.protocol,
            maxContext: sessionMaxContext,
            compactThreshold: activeConfig.compactThreshold,
            autoCompactEnabled: activeConfig.autoCompactEnabled,
            abortController: controller,
            skills: effectiveSkills,
            customSkillDirs: loadSettings().custom_skill_dirs ?? [],
            // Forward AskUserQuestion to the renderer through the same
            // question-request channel the in-process engine uses, so the
            // Claude Code SDK hook can resolve the tool call with the user's
            // answers instead of auto-denying it.
            onAskUserQuestion: (req) => {
              console.log('[AskUserQuestion] onAskUserQuestion callback invoked', req);
              let resolveFn!: (answers: Record<string, string | string[]>) => void;
              const promise = new Promise<Record<string, string | string[]>>((r) => { resolveFn = r; });
              const deferred: DeferredQuestion = {
                toolName: 'AskUserQuestion',
                toolUseId: req.toolUseId,
                questions: req.questions,
                resolve: resolveFn,
                promise,
              };
              pendingQuestions.set(req.toolUseId, { deferred, sessionId: streamSessionId });
              console.log('[AskUserQuestion] STATE_QUESTION_REQ attempting send. mainWindow:', !!mainWindow, 'destroyed:', mainWindow?.isDestroyed?.(), 'rendererDestroyed:', mainWindow?.webContents?.isDestroyed?.());
              safeSend(mainWindow, IPC_CHANNELS.STATE_QUESTION_REQ, {
                toolUseId: req.toolUseId,
                toolName: 'AskUserQuestion',
                questions: req.questions,
                sessionId: streamSessionId,
              });
              // Resolve empty if the turn is aborted while the question is open,
              // so the hook never leaves the Claude Code subprocess hanging.
              controller.signal.addEventListener('abort', () => {
                if (pendingQuestions.delete(req.toolUseId)) {
                  resolveFn({});
                }
              }, { once: true });
              return promise;
            },
            // Forward Claude Code's `can_use_tool` permission prompts to the
            // same renderer permission UI the in-process engine uses, so the
            // "ask" permission mode actually prompts instead of auto-denying.
            onPermissionRequest: (req) => {
              return new Promise<{ behavior: 'allow' | 'deny'; message?: string }>((resolve) => {
                let settled = false;
                const done = (allowed: boolean): void => {
                  if (settled) return;
                  settled = true;
                  resolve({ behavior: allowed ? 'allow' : 'deny', message: allowed ? undefined : '已拒绝' });
                };
                const deferred: DeferredPermission = {
                  toolName: req.toolName,
                  command: req.title ?? req.displayName ?? req.toolName,
                  description: req.description ?? req.title ?? `${req.toolName} 请求权限`,
                  toolUseId: req.toolUseId,
                  toolInput: req.input ?? {},
                  resolve: done,
                  promise: new Promise<boolean>(() => {}),
                };
                pendingPermissions.set(req.toolUseId, {
                  deferred,
                  toolName: deferred.toolName,
                  isClaudeCode: true,
                  sessionId: streamSessionId,
                });
                safeSend(mainWindow, IPC_CHANNELS.STATE_PERMISSION_REQ, {
                  toolUseId: req.toolUseId,
                  toolName: req.toolName,
                  command: deferred.command,
                  description: deferred.description,
                  sessionId: streamSessionId,
                });
                controller.signal.addEventListener('abort', () => {
                  if (pendingPermissions.delete(req.toolUseId)) {
                    done(false);
                  }
                }, { once: true });
              });
            },
            // Redirect browser-open commands (`open <url>`, `xdg-open`, …) to the
            // embedded browser instead of the OS default browser.
            onOpenUrl: (url) => {
              safeSend(mainWindow, IPC_CHANNELS.BROWSER_OPEN_URL, { url });
            },
          })
        : coderixEngine!.submitMessage(userInput, images);

    // The in-process Coderix engine persists the user turn itself inside
    // submitMessage(); the Claude Code SDK engine does not, so record it here
    // to keep the Coderix session store in sync (otherwise the session is
    // never written to disk and `session:load` fails with "Session not found").
    if (engine === 'claude-code') {
      try {
        // Resolve the stream's session explicitly (by id, not the shared active
        // pointer) so a concurrent query to another session can't reroute the
        // user message into the wrong conversation.
        const session = sessionManager.get(streamSessionId);
        if (!session) throw new Error(`Session not found: ${streamSessionId}`);

        // Capture whether this is the conversation's first message BEFORE
        // addMessage() mutates the in-memory message list.
        const isFirstMessage = session.messages.length === 0;

        // Persist the turn with its image blocks, not just the text: the
        // transcript is replayed to the model on later turns and re-rendered on
        // session reload, so the pictures must survive there too.
        sessionManager.addMessage(streamSessionId, {
          role: 'user',
          content: images.length > 0 ? buildUserContent(userInput, images) : userInput,
        });

        // The Coderix engine derives titles inside QueryEngine; the Claude Code
        // path bypasses it, so do the same two-layer derivation here: persist
        // the deterministic fallback immediately, then refine on the session's
        // own model route in the background.
        if (isFirstMessage) {
          // An image-only turn has no text to derive a title from.
          const titleSeed = userInput.trim() || '[图片]';
          const fallback = sessionManager.applyFallbackTitle(session.id, titleSeed);
          if (fallback) {
            safeSend(mainWindow, IPC_CHANNELS.SESSION_TITLE_UPDATED, {
              sessionId: session.id,
              title: fallback,
              source: 'fallback',
            });
          }

          void (async () => {
            try {
              const cfg = loadDesktopConfig();
              const resolved = resolveModelByName(session.model);
              const baseURL = resolved?.baseUrl ?? cfg.baseUrl;
              const apiKey = resolved?.apiKey ?? cfg.apiKey;
              const model = resolved?.model ?? (session.model !== 'unknown' ? session.model : cfg.model);
              if (!baseURL || !apiKey || !model) return;
              const callModel = createCallModel(
                { ...cfg, baseUrl: baseURL, apiKey, protocol: resolved?.protocol ?? cfg.protocol },
                model,
              );
              const title = await summarizeSessionTitle(callModel, titleSeed);
              if (!title) return;
              const live = sessionManager.get(session.id);
              if (!live || live.titleSource === 'user' || live.titleSource === 'fork') return;
              const applied = sessionManager.setSessionTitle(
                session.id,
                title,
                'provider',
                session.model !== 'unknown' ? session.model : model,
              );
              if (applied) {
                safeSend(mainWindow, IPC_CHANNELS.SESSION_TITLE_UPDATED, {
                  sessionId: session.id,
                  title: applied,
                  source: 'provider',
                });
              }
            } catch {
              // Best-effort: keep the fallback.
            }
          })();
        }
      } catch { /* ignore — best-effort persistence */ }
    }

    (async () => {
      // Set once this turn's terminal signal has been pushed (engine `done`) or
      // an error was reported. If the engine ends without either — a provider
      // that closes the stream silently, or an SDK path that returns early —
      // the renderer would otherwise stay on "thinking" until the next message,
      // so the `finally` below publishes a best-effort turn end.
      let turnEnded = false;
      // Set when this turn reported an error. A later `done` must not clear it:
      // the renderer treats turnDone as "clean finish" and drops the error
      // banner, so forwarding both would report a failure as a completed turn.
      let failedTurn = false;
      // The last stop reason the engine reported for this turn. Every model step
      // reports one (`end_turn`, `tool_use`, `max_tokens`, …); the *last* is the
      // one that actually ended the turn, so it is what the UI explains. Kept
      // here because the terminal event fires per turn, not per step.
      let lastStopReason: string | undefined;
      // Accumulate Claude Code's structured content (thinking / tool_use /
      // tool_result) across the turn so the full transcript — not just the
      // final text — can be persisted for later session reloads. The Coderix
      // engine persists its own messages, so this only runs for claude-code.
      //
      // Messages are stored in the same interleaved form the Coderix engine
      // produces: one assistant message per model turn, followed by a user
      // message holding that turn's tool results (when any), repeated until
      // the final assistant turn. A `user` message from the SDK is the turn
      // boundary — it arrives only after the assistant turn's blocks finish
      // streaming — so we flush the current assistant turn there.
      let claudeAssistantBlocks: ContentBlock[] = [];
      const claudeBlockIndexByStreamIndex = new Map<number, number>();
      const claudeRawInputByStreamIndex = new Map<number, string>();
      // Last context footprint pushed from a per-call `assistant` message, so
      // the gauge isn't spammed with identical updates (the SDK emits one
      // assistant message per content block, all carrying the same usage).
      let lastContextFootprint = -1;

      // Sub-agent trajectory accumulation (claude-code engine only): keyed by the
      // parent Task/Agent tool_use id (`parent_tool_use_id`). Messages produced
      // inside a sub-agent land here and are forwarded to the renderer as a
      // growing transcript, so each sub-agent's conversation renders in the side
      // pane like the main agent's.
      const subagentTranscripts = new Map<string, Message[]>();
      const subagentMeta = new Map<string, { agentType?: string; description?: string }>();

      // Push every tracked sub-agent to its final state. A turn that ends
      // without a done event — abort, provider failure, idle watchdog — never
      // reaches the completion branch, and a sub-agent left at "running" makes
      // the status bar report background work forever.
      const settleClaudeSubagents = async (
        finalStatus: 'done' | 'stopped',
        persist: boolean,
      ): Promise<void> => {
        for (const [agentId, transcript] of subagentTranscripts) {
          const meta = subagentMeta.get(agentId);
          safeSend(
            mainWindow,
            IPC_CHANNELS.AGENT_UPDATE,
            normalizeSubAgentEvent({
              type: 'agent_update',
              agentId,
              agent: {
                id: agentId,
                toolUseId: agentId,
                agentType: meta?.agentType,
                description: meta?.description,
                // Synthesized claude-code sub-agents have no registry record;
                // tag them with the conversation whose turn produced them so
                // the renderer can scope background counts per session.
                sessionId: streamSessionId,
                status: finalStatus,
                finishedAt: Date.now(),
                transcript,
              },
            }),
          );
          if (!persist) continue;
          // Persist the transcript to the Coderix session store keyed by the
          // tool_use id (=== parent_tool_use_id) so a cold reload (app restart)
          // can recover it via getAgentTranscript — the claude-code sub-agent id
          // on disk differs from the tool_use id.
          try {
            await saveAgentTranscript(agentId, transcript, sessionDir(streamSessionId));
          } catch { /* best-effort persistence */ }
        }
        subagentTranscripts.clear();
        subagentMeta.clear();
      };

      // Persist one completed LLM call (an assistant message with its thinking /
      // tool_use / text blocks) to the session store the moment it finishes,
      // rather than batching every call until the whole turn ends. Persisting per
      // call means a turn that later errors or is aborted still keeps every call
      // it already finished — reloading shows the trajectory up to the failure
      // point instead of dropping the entire turn.
      const flushClaudeAssistant = (): boolean => {
        if (claudeAssistantBlocks.length === 0) return false;
        try {
          // `sessionManager` is a module-level `let` narrowed to non-null at the
          // top of the handler; the assertion re-states that for this closure.
          sessionManager!.addMessage(streamSessionId, {
            role: 'assistant',
            content: claudeAssistantBlocks,
          });
        } catch {
          // best-effort — never let a persist failure kill the stream
        }
        claudeAssistantBlocks = [];
        claudeBlockIndexByStreamIndex.clear();
        claudeRawInputByStreamIndex.clear();
        return true;
      };

      // Clear any stale coalescing state from a previous (possibly aborted) turn.
      discardStreamBuffer(streamSessionId);

      /** Forward a retry notice as an advisory; the turn keeps running. */
      const sendRetryNotice = (d: { attempt?: number; maxRetries?: number; delayMs?: number; message?: string; errorClass?: string } | undefined): void => {
        safeSend(mainWindow, IPC_CHANNELS.STREAM_RETRY, {
          attempt: d?.attempt ?? 0,
          maxRetries: d?.maxRetries ?? 0,
          delayMs: d?.delayMs ?? 0,
          message: sanitizeErrorMessage(d?.message ?? ''),
          errorClass: d?.errorClass ?? 'transient',
          sessionId: streamSessionId,
        });
      };

      try {
        for await (const event of engineStream) {
          // Once the turn is aborted, stop consuming content — but still let a
          // terminal event through: the engine may be reporting *why* it
          // stopped (e.g. its idle watchdog fired and aborted the same
          // controller), and dropping that would turn a failure into a silent
          // user interrupt.
          if (
            controller.signal.aborted &&
            event.type !== 'error' &&
            event.type !== 'done'
          ) {
            break;
          }

          switch (event.type) {
            case 'retry': {
              // Advisory, not terminal: the turn is still running and the next
              // attempt's blocks must still land. Treating this as an error
              // would end the turn and make the renderer drop the answer that
              // is about to arrive.
              sendRetryNotice(event.data as { attempt?: number; maxRetries?: number; delayMs?: number; message?: string; errorClass?: string });
              break;
            }
            case 'message': {
              const msg = event.data as {
                type: string;
                event?: StreamEvent;
                message?: { content: unknown; stop_reason?: string; usage?: CompletionUsage; model?: string };
                parentToolUseId?: string | null;
                subagentType?: string;
                taskDescription?: string;
              };
              // Sub-agent message (claude-code engine): `parentToolUseId` marks
              // messages produced inside a Task/Agent sub-agent. Group them per
              // sub-agent and forward as agent_register/agent_update so the
              // renderer's side pane renders each sub-agent's trajectory in real
              // time — instead of mixing them into the main conversation.
              if (engine === 'claude-code' && msg.parentToolUseId) {
                const agentId = msg.parentToolUseId;
                let transcript = subagentTranscripts.get(agentId);
                if (!transcript) {
                  transcript = [];
                  subagentTranscripts.set(agentId, transcript);
                }
                if (msg.type === 'assistant' && msg.message) {
                  if (!subagentMeta.has(agentId)) {
                    subagentMeta.set(agentId, {
                      agentType: msg.subagentType,
                      description: msg.taskDescription,
                    });
                  }
                  transcript.push({ role: 'assistant', content: msg.message.content as ContentBlock[] });
                } else if (msg.type === 'user' && msg.message) {
                  transcript.push({ role: 'user', content: msg.message.content as ContentBlock[] });
                } else {
                  // stream_event for the sub-agent — the `assistant` message
                  // carries the complete turn, so skip the raw deltas.
                  continue;
                }
                const meta = subagentMeta.get(agentId);
                // claude-code's sub-agent id already *is* the spawning
                // tool_use id (`parent_tool_use_id`), so tag it as `toolUseId`
                // and route through the normalizer like every other engine.
                safeSend(
                  mainWindow,
                  IPC_CHANNELS.AGENT_UPDATE,
                  normalizeSubAgentEvent({
                    type: transcript.length === 1 ? 'agent_register' : 'agent_update',
                    agentId,
                    agent: {
                      id: agentId,
                      toolUseId: agentId,
                      agentType: meta?.agentType,
                      description: meta?.description,
                      sessionId: streamSessionId,
                      status: 'running',
                      createdAt: Date.now(),
                      transcript,
                    },
                  }),
                );
                continue;
              }
              if (msg.type === 'stream_event' && msg.event) {
                if (engine === 'claude-code') {
                  accumulateClaudeStreamEvent(
                    msg.event,
                    claudeAssistantBlocks,
                    claudeBlockIndexByStreamIndex,
                    claudeRawInputByStreamIndex,
                  );
                }
                forwardStreamEvent(mainWindow, msg.event, streamSessionId);
              } else if (msg.type === 'assistant' && msg.message) {
                // Live context footprint. Each SDK `assistant` message carries
                // the usage of the API call that produced it, so the gauge can
                // track the *current* context while a long turn is still
                // streaming — and drop as soon as a compaction lands — instead
                // of waiting for the turn's terminal `result`. Marked
                // `contextOnly` so the renderer replaces the reading without
                // touching the billable session totals accumulated at `result`.
                if (engine === 'claude-code') {
                  const callUsage = msg.message.usage as
                    | { input_tokens?: number; output_tokens?: number; cache_read_input_tokens?: number }
                    | undefined;
                  if (callUsage) {
                    const footprint =
                      (callUsage.input_tokens ?? 0) +
                      (callUsage.output_tokens ?? 0) +
                      (callUsage.cache_read_input_tokens ?? 0);
                    if (footprint > 0 && footprint !== lastContextFootprint) {
                      lastContextFootprint = footprint;
                      safeSend(mainWindow, IPC_CHANNELS.STATE_TOKEN_USAGE, {
                        contextTokens: footprint,
                        contextOnly: true,
                        sessionId: streamSessionId,
                      });
                    }
                  }
                }
                // The `message_stop` stream event (forwarded above) is the
                // authoritative end-of-turn signal, but it is not the only one:
                // for the claude-code engine we also fall back to STREAM_DONE
                // here, because the assistant message carries the turn's real
                // `stop_reason` (reliable) and keeps the turn marked streaming
                // across tool calls. The Claude Code SDK emits one `assistant`
                // message *per content block* — thinking and text/tool_use
                // arrive separately, each carrying the same `stop_reason` — so
                // firing on the thinking-only message would commit the turn and
                // mark it done before the text/tool_use block streams (dropping
                // the final answer). Only fire for a non-thinking block (the
                // reliable, final content). The Coderix engine uses camelCase
                // `stopReason` and has no message_stop event, so keep the
                // unconditional fallback for it.
                const stopReason =
                  msg.message.stop_reason ??
                  (msg.message as { stopReason?: string }).stopReason;
                const assistantContent = msg.message.content;
                const hasNonThinkingBlock =
                  Array.isArray(assistantContent) &&
                  assistantContent.some(
                    (b) =>
                      b &&
                      typeof b === 'object' &&
                      (b as { type?: string }).type !== 'thinking',
                  );
                if (stopReason && (engine !== 'claude-code' || hasNonThinkingBlock)) {
                  lastStopReason = stopReason;
                  safeSend(mainWindow, IPC_CHANNELS.STREAM_DONE, {
                    stopReason,
                    usage: msg.message.usage,
                    model: msg.message.model,
                    sessionId: streamSessionId,
                  });
                }
              } else if (msg.type === 'user' && msg.message) {
                // Forward tool_result blocks so the renderer can show output below each tool
                const content = msg.message.content;
                if (Array.isArray(content)) {
                  // A `user` message from the SDK is the turn boundary: flush
                  // the assistant blocks streamed for the turn that just
                  // produced these tool results, then record the results as a
                  // separate user message — the same interleaving the Coderix
                  // engine persists (assistant → user(tool results) → …).
                  if (engine === 'claude-code') {
                    // A `user` message from the SDK is the LLM-call boundary: it
                    // carries the tool results for the assistant call that just
                    // finished. Persist that call now, then persist the results as
                    // a user message (the same interleaving the Coderix engine
                    // stores: assistant → user(tool results) → …).
                    flushClaudeAssistant();
                    const toolResultBlocks: ContentBlock[] = [];
                    for (const block of content) {
                      const normalized = normalizeClaudeBlock(block);
                      if (normalized && normalized.type === 'tool_result') {
                        toolResultBlocks.push(normalized);
                      }
                    }
                    if (toolResultBlocks.length > 0) {
                      try {
                        sessionManager.addMessage(streamSessionId, {
                          role: 'user',
                          content: toolResultBlocks,
                        });
                      } catch {
                        // best-effort
                      }
                    }
                  }
                  for (const block of content) {
                    if (block && (block as any).type === 'tool_result') {
                      const tr = block as { type: 'tool_result'; tool_use_id: string; content: unknown; metadata?: Record<string, unknown> };
                      safeSend(mainWindow, IPC_CHANNELS.STREAM_TOOL_RESULT, {
                        toolUseId: tr.tool_use_id,
                        toolName: '',
                        result: typeof tr.content === 'string' ? tr.content : JSON.stringify(tr.content),
                        metadata: tr.metadata,
                        sessionId: streamSessionId,
                      });
                    }
                  }
                }
              }
              break;
            }
            case 'usage': {
              // The Coderix engine emits a first-class per-turn usage delta at
              // each turn boundary. Forward it so the renderer accumulates it
              // into session totals and uses the latest delta as the context
              // footprint (input + output + cache_read).
              const u = event.data as {
                sessionId?: string;
                usage?: CompletionUsage;
              };
              const usage: Partial<CompletionUsage> = u.usage ?? {};
              safeSend(mainWindow, IPC_CHANNELS.STATE_TOKEN_USAGE, {
                inputTokens: usage.input_tokens ?? 0,
                outputTokens: usage.output_tokens ?? 0,
                cacheReadInputTokens: usage.cache_read_input_tokens ?? 0,
                cacheCreationInputTokens: usage.cache_creation_input_tokens ?? 0,
                totalCost: usage.totalCost ?? 0,
                currency: resolvedCurrency,
                contextTokens:
                  (usage.input_tokens ?? 0) +
                  (usage.output_tokens ?? 0) +
                  (usage.cache_read_input_tokens ?? 0),
                sessionId: streamSessionId,
              });
              // Persist the same delta the renderer just accumulated. Without
              // this, a reopened session finds an all-zero meta snapshot and
              // the status bar loses its token/cache figures until the next turn.
              // The engine itself adds and persists the turn cost (see
              // query.ts), so the bridge must not add it again here.
              try {
                sessionManager.updateUsage(streamSessionId, {
                  inputTokens: usage.input_tokens ?? 0,
                  outputTokens: usage.output_tokens ?? 0,
                  cacheCreationInputTokens: usage.cache_creation_input_tokens ?? 0,
                  cacheReadInputTokens: usage.cache_read_input_tokens ?? 0,
                });
                const usageSession = sessionManager.get(streamSessionId);
                if (usageSession) sessionManager.saveSession(usageSession);
              } catch { /* best-effort — a failed persist only affects reloads */ }
              break;
            }
            case 'permission_required': {
              const deferred = event.deferred as DeferredPermission;
              pendingPermissions.set(deferred.toolUseId, {
                deferred,
                toolName: deferred.toolName,
                isClaudeCode: false,
                sessionId: streamSessionId,
              });
              safeSend(mainWindow, IPC_CHANNELS.STATE_PERMISSION_REQ, {
                toolUseId: deferred.toolUseId,
                toolName: deferred.toolName,
                command: deferred.command,
                description: deferred.description,
                sessionId: streamSessionId,
              });
              // Wait for user response (via permission:approve or permission:deny IPC)
              break;
            }
            case 'question_required': {
              const deferred = event.deferred as DeferredQuestion;
              pendingQuestions.set(deferred.toolUseId, { deferred, sessionId: streamSessionId });
              safeSend(mainWindow, IPC_CHANNELS.STATE_QUESTION_REQ, {
                toolUseId: deferred.toolUseId,
                toolName: deferred.toolName,
                questions: deferred.questions,
                sessionId: streamSessionId,
              });
              // Wait for user response (via a question:answer channel or similar)
              break;
            }
            case 'error': {
              const err = event.data as { message?: string; code?: string };
              // An engine-reported error is terminal for the turn; without this
              // the `finally` below would also publish a turn end.
              turnEnded = true;
              failedTurn = true;
              const code = classifyTurnErrorCode(err?.code, err?.message);
              // No epoch: a guard mismatch would drop the error entirely, and a
              // turn that failed must always be able to say so.
              safeSend(mainWindow, IPC_CHANNELS.STREAM_ERROR, {
                message: sanitizeErrorMessage(err?.message ?? 'Unknown error'),
                code,
                sessionId: streamSessionId,
              });
              break;
            }
            case 'task': {
              const task = event.data as TaskLifecycleEvent | undefined;
              if (task?.action === 'start') {
                taskStarted(streamSessionId, {
                  id: task.id,
                  type: task.type,
                  description: task.description,
                  startedAt: Date.now(),
                });
              } else if (task?.action === 'end') {
                taskEnded(streamSessionId, task.id);
              }
              break;
            }
            case 'queued': {
              // The engine refused this turn because a previous one is still
              // running. The message is parked in the engine's queue and now
              // starts from `onQueueDrain` when that turn unwinds — tell the
              // renderer so the input does not silently look accepted and dead.
              const queued = event.data as { position?: number } | undefined;
              safeSend(mainWindow, IPC_CHANNELS.STREAM_RETRY, {
                message: `上一条任务仍在结束中，你的消息已排队（第 ${queued?.position ?? 1} 位），稍后自动发送`,
                attempt: 0,
                maxRetries: 0,
                delayMs: 0,
                errorClass: 'queued',
                sessionId: streamSessionId,
              });
              // The turn did not start; the queue owns it from here.
              turnEnded = true;
              break;
            }
            case 'cost': {
              const costData = event.data as { totalCost?: number; currency?: string };
              safeSend(mainWindow, IPC_CHANNELS.STATE_COST_UPDATE, costData);
              break;
            }
            case 'compact': {
              safeSend(mainWindow, IPC_CHANNELS.STATE_COMPACT, event.data);
              break;
            }
            case 'compact_progress': {
              // Compaction is a long, silent stretch — this is the only signal
              // the renderer gets while it runs. `compact` above only describes
              // the finished boundary.
              const prog = event.data as { status?: string } | undefined;
              safeSend(mainWindow, IPC_CHANNELS.STREAM_COMPACT, {
                compacting: prog?.status !== 'completed',
                sessionId: streamSessionId,
              });
              break;
            }
            case 'done': {
              // Query complete. The Coderix engine persists messages inside
              // submitMessage(); the Claude Code engine hands its final result
              // through here so we can keep the session store in sync.
              if (engine === 'claude-code') {
                // Mark all accumulated sub-agents done now that the turn ended,
                // so their side-pane status flips from "正在工作…" to "已工作".
                await settleClaudeSubagents('done', true);
                const data = event.data as {
                  sessionId?: string;
                  result?: string;
                  stopReason?: string | null;
                  usage?: CompletionUsage;
                  totalCost?: number;
                  lastUsage?: { input_tokens?: number; output_tokens?: number; cache_read_input_tokens?: number };
                };
                // The engine's terminal `done` carries the turn's own stop reason. The
                // per-step assistant messages above report one too, but a turn
                // can end without a final assistant block (a plain-text result,
                // an error surfaced as text), so this is the dependable source.
                if (data.stopReason) lastStopReason = data.stopReason;
                // Persist the final LLM call. When the SDK delivered the answer as
                // structured blocks, `flushClaudeAssistant` already wrote it; the
                // `data.result` fallback covers a plain-text response that never
                // streamed any blocks (e.g. the CLI surfacing a login/quota error
                // as text with no stream_event traffic).
                const flushedFinalCall = flushClaudeAssistant();
                if (!flushedFinalCall && data.result) {
                  try {
                    sessionManager.addMessage(streamSessionId, {
                      role: 'assistant',
                      content: data.result,
                    });
                  } catch { /* ignore — best-effort persistence */ }
                }
                // The emitted `usage` is this turn's *delta* (see claude-code-engine),
                // so price it directly from the model's configured price rather than
                // trusting the SDK's `total_cost_usd` (which uses the SDK's hardcoded
                // pricing and ignores the user's settings).
                const inputTokens = data.usage?.input_tokens ?? 0;
                const outputTokens = data.usage?.output_tokens ?? 0;
                const cacheReadTokens = data.usage?.cache_read_input_tokens ?? 0;
                const inputPrice = sessionResolved?.inputPrice ?? activeConfig.inputPrice ?? 0;
                const outputPrice = sessionResolved?.outputPrice ?? activeConfig.outputPrice ?? 0;
                const cacheReadPrice = sessionResolved?.cacheReadPrice ?? activeConfig.cacheReadPrice ?? 0;
                const currency = sessionResolved?.currency ?? activeSession?.currency ?? activeConfig.currency ?? 'USD';
                const pricedTurnCost =
                  (inputTokens / 1_000_000) * inputPrice +
                  (outputTokens / 1_000_000) * outputPrice +
                  (cacheReadTokens / 1_000_000) * cacheReadPrice;
                // A provider aggregate that shrank would otherwise yield a
                // negative delta; cost is monotonic, so never subtract.
                const turnCost = Number.isFinite(pricedTurnCost) && pricedTurnCost > 0
                  ? pricedTurnCost
                  : 0;
                if (data.usage) {
                  try {
                    sessionManager.addCost(streamSessionId, turnCost);
                    // Persist the same turn delta that the status bar renders,
                    // so a reloaded session shows tokens alongside its cost
                    // instead of a cost with an all-zero token breakdown.
                    sessionManager.updateUsage(streamSessionId, {
                      inputTokens,
                      outputTokens,
                      cacheCreationInputTokens: data.usage.cache_creation_input_tokens ?? 0,
                      cacheReadInputTokens: cacheReadTokens,
                    });
                    // addCost/updateUsage already persist meta.json; saveSession
                    // still runs for the title/metadata snapshot.
                    const session = sessionManager.get(streamSessionId);
                    if (session) sessionManager.saveSession(session);
                  } catch { /* ignore */ }
                }
                // Report this turn's delta (for the ↑/↓ arrows and cost) plus the
                // last turn's per-call usage as the *current* context footprint.
                if (data.usage) {
                  const last = data.lastUsage;
                  // Context footprint is the *last turn's* per-call usage only —
                  // never the accumulated session totals (accumulated cache-read
                  // reaches tens of millions of tokens and is not "context").
                  // Undefined (not 0) when the turn reported no per-call usage:
                  // the renderer keeps whatever footprint it already has instead
                  // of blanking the gauge to 0.
                  const contextTokens = last
                    ? (last.input_tokens ?? 0) + (last.output_tokens ?? 0) + (last.cache_read_input_tokens ?? 0)
                    : undefined;
                  // Persist the footprint alongside the session totals. The
                  // in-process engine writes this from its own turn loop; the
                  // SDK path has to do it here, otherwise a reloaded session
                  // finds no `contextTokens` in meta.json and the ctx gauge reads
                  // 0 until the next turn completes.
                  if (contextTokens !== undefined) {
                    const session = sessionManager.get(streamSessionId);
                    if (session) session.contextTokens = contextTokens;
                    writeSessionMeta(sessionDir(streamSessionId), { contextTokens }).catch(() => {});
                  }
                  safeSend(mainWindow, IPC_CHANNELS.STATE_TOKEN_USAGE, {
                    inputTokens,
                    outputTokens,
                    cacheReadInputTokens: cacheReadTokens,
                    cacheCreationInputTokens: data.usage.cache_creation_input_tokens ?? 0,
                    totalCost: turnCost,
                    currency,
                    contextTokens,
                    sessionId: streamSessionId,
                  });
                }
              }
              // The engine emitted its terminal `done` for this turn — signal
              // the renderer to move the session's turn status to 'idle'. This
              // is the authoritative per-turn signal (unlike `message_stop`,
              // which fires per model step and whose stop reason is unreliable).
              //
              // Unless the turn already failed: an engine that reports an error
              // and then completes its generator normally must not be allowed to
              // erase that error with a clean finish. The renderer clears the
              // error banner on turnDone, so forwarding both turns a timeout
              // back into "completed".
              if (failedTurn) break;
              // A user stop aborts this turn's controller, but the in-process
              // engine still finishes its generator normally and reports `done`.
              // Forwarding that as a clean finish wipes the interrupted marker
              // the renderer set on stop, so a deliberate stop reads as a
              // completed turn. The stop is the ending; say so.
              if (controller.signal.aborted) {
                turnEnded = true;
                safeSend(mainWindow, IPC_CHANNELS.STREAM_ERROR, {
                  message: 'Query interrupted by user',
                  code: 'INTERRUPTED',
                  sessionId: streamSessionId,
                  epoch: streamEpoch,
                });
                break;
              }
              turnEnded = true;
              safeSend(mainWindow, IPC_CHANNELS.STREAM_TURN_DONE, {
                sessionId: streamSessionId,
                epoch: streamEpoch,
                // Why the turn ended, for the summary line under the last
                // message. `undefined` when the engine never reported one.
                stopReason: lastStopReason,
              });
              break;
            }
          }
        }
      } catch (err) {
        discardStreamBuffer(streamSessionId);
        // An error the engine already reported is the informative one; a
        // follow-up throw from the same turn must not replace it.
        if (!failedTurn) {
          turnEnded = true;
          const rawMessage = err instanceof Error ? err.message : String(err);
          const message = sanitizeErrorMessage(rawMessage);
          safeSend(mainWindow, IPC_CHANNELS.STREAM_ERROR, { message, code: 'RUNTIME', sessionId: streamSessionId, epoch: streamEpoch });
        }
      } finally {
        // Cancel any dangling flush timer and drop buffered deltas — a normal
        // completion has already flushed via message_stop, and an aborted turn's
        // buffered text belongs to the message the renderer is about to drop.
        discardStreamBuffer(streamSessionId);
        // A turn can end without the compaction's final `completed` progress
        // (error, abort, provider failure). Clear the flag unconditionally so
        // the badge can never be left stuck on "compacting".
        safeSend(getMainWindow(windowManager), IPC_CHANNELS.STREAM_COMPACT, {
          compacting: false,
          sessionId: streamSessionId,
        });
        // Same reasoning for sub-agents: only the done branch settles them, so
        // an aborted or failed turn would leave them running forever.
        await settleClaudeSubagents('stopped', false);
        if (!turnEnded && controller.signal.aborted) {
          const mw = getMainWindow(windowManager);
          safeSend(mw, IPC_CHANNELS.STREAM_ERROR, {
            message: 'Query interrupted by user',
            code: 'INTERRUPTED',
            sessionId: streamSessionId,
            epoch: streamEpoch,
          });
        } else if (!turnEnded) {
          // The stream ended without a terminal event or an error. Reporting
          // that as a completed turn is how a stalled provider used to look
          // exactly like a finished answer — surface it as a failure instead.
          safeSend(mainWindow, IPC_CHANNELS.STREAM_ERROR, {
            message: '连接中断：本轮没有收到结束信号，请重试',
            code: 'TURN_INCOMPLETE',
            sessionId: streamSessionId,
            epoch: streamEpoch,
          });
        }
        // Release this session's controller once its stream has wound down so a
        // later query in the same session can take over. Guard with `===` so a
        // newer query's controller (already stored for this session) is never
        // removed.
        if (abortControllers.get(streamSessionId) === controller) {
          abortControllers.delete(streamSessionId);
        }
      }
    })();

    return {
      status: 'submitted',
      // The effective session may differ from the requested one when it was
      // owned by another live client and got copied.
      sessionId: streamSessionId,
      forkedFrom,
      // The turn id echoed by every terminal event. The renderer adopts it so
      // both sides agree on which `done`/`error` belongs to the current turn.
      epoch: streamEpoch,
    };
  };

  ipcMain.handle(IPC_CHANNELS.QUERY_SUBMIT, async (_event, payload: TurnSubmission) => {
    return startTurn(payload);
  });

  ipcMain.handle(IPC_CHANNELS.QUERY_INTERRUPT, async (_event, sessionId?: string) => {
    // Interrupt only the named session's stream (the one the user is viewing);
    // other sessions' streams keep running. Omit `sessionId` to abort every
    // in-flight stream (teardown / "stop all").
    //
    // The in-process engine owns its own AbortController, which is what
    // reaches the running tool (query-engine -> query -> ToolContext.signal).
    // Aborting the bridge controller alone only silences the renderer stream.
    // Commands that already moved to the background are owned by the task
    // registry and survive: stopping a turn must not reap a server an earlier
    // turn started.
    if (sessionId) {
      abortControllers.get(sessionId)?.abort();
      engineBySession.get(sessionId)?.interrupt();
    } else {
      for (const controller of abortControllers.values()) controller.abort();
      for (const engine of engineBySession.values()) engine.interrupt();
    }
    return { status: 'interrupted' };
  });

  // ── Session ────────────────────────────────────────────────────────────

  ipcMain.handle('session:create', async (_event, opts?: {
    title?: string;
    agentType?: string;
    pluginId?: string;
    skills?: string[];
    mcpServers?: string[];
  }) => {
    if (!sessionManager) throw new Error('SessionManager not initialized');
    // Park a brand-new conversation on the default-workspace base until the
    // first message mints its hash subdir — unless a specific project is open,
    // in which case the conversation lives in that project.
    const parked = isDefaultWorkspaceContext(currentWorkDir)
      ? getDefaultWorkspaceDir()
      : currentWorkDir;
    const session = sessionManager.create({
      title: opts?.title ?? '新对话',
      cwd: parked,
      model: currentModel,
      agentType: opts?.agentType,
      pluginId: opts?.pluginId,
      skills: opts?.skills,
      mcpServers: opts?.mcpServers,
    });
    // Persist the identity immediately (empty plugin sessions must not lose it
    // on restart — create() defers disk writes until the first message). Written
    // as a SINGLE meta.json write: the per-field setters each fire-and-forget
    // writeSessionMeta, and three concurrent read-modify-write cycles race and
    // clobber each other, so only the last field would survive.
    const identityMeta: { agentType?: string; pluginId?: string; skills?: string[]; mcpServers?: string[] } = {};
    if (opts?.agentType) identityMeta.agentType = opts.agentType;
    if (opts?.pluginId) identityMeta.pluginId = opts.pluginId;
    if (opts?.skills) identityMeta.skills = opts.skills;
    if (opts?.mcpServers) identityMeta.mcpServers = opts.mcpServers;
    if (Object.keys(identityMeta).length > 0) {
      writeSessionMeta(sessionDir(session.id), identityMeta).catch(() => {});
    }
    return {
      id: session.id,
      title: session.title,
      origin: session.origin,
      turnCount: session.turnCount,
      cwd: session.cwd,
      agentType: session.agentType,
      pluginId: session.pluginId,
      skills: session.skills ?? [],
      mcpServers: session.mcpServers ?? [],
    };
  });

  ipcMain.handle(IPC_CHANNELS.SESSION_LIST, async () => {
    // Strict: if the sessions root cannot be read, reject the IPC so the
    // renderer keeps its last good list instead of wiping the sidebar with [].
    //
    // Only conversations started here: the sidebar is the desktop's own list,
    // and CLI sessions are resumed from the CLI. The core applies this before
    // its `limit` slice — filtering afterwards would return fewer rows than
    // asked for and hide older desktop conversations behind CLI ones.
    if (sessionManager) {
      return sessionManager.listSessions(undefined, {
        strict: true,
        origin: ['desktop'],
      });
    }
    // Disk fallback before QueryEngine is ready. It reads the legacy
    // session.json shape, which carries no origin, so nothing here can be
    // proven to be a desktop conversation — return an empty list rather than
    // let unfiltered rows through.
    return [];
  });

  ipcMain.handle(IPC_CHANNELS.SESSION_GET, async (_event, sessionId: string) => {
    if (!sessionManager) throw new Error('SessionManager not initialized');
    return sessionManager.getSummary(sessionId);
  });

  ipcMain.handle(IPC_CHANNELS.SESSION_LOAD, async (_event, sessionId: string) => {
    if (!sessionManager) throw new Error('SessionManager not initialized');
    // Read-only load: refresh from disk when nothing is streaming for this
    // session. Another client (e.g. the CLI) may have appended since this
    // process cached the conversation; serving the cache would hide its turns.
    if (!abortControllers.has(sessionId)) {
      await sessionManager.flush();
      sessionManager.reload(sessionId);
    }
    const session = sessionManager.get(sessionId);
    if (!session) throw new Error(`Session not found: ${sessionId}`);

    // Sessions recorded before usage deltas were persisted carry a cost but an
    // all-zero token breakdown. Backfill the buckets from the Claude Code
    // engine's cumulative usage so the reloaded status bar can reconcile its
    // cost with real tokens.
    const tu = session.tokenUsage;
    const hasTokens =
      (tu.inputTokens ?? 0) + (tu.outputTokens ?? 0) +
      (tu.cacheReadInputTokens ?? 0) + (tu.cacheCreationInputTokens ?? 0) > 0;
    if (!hasTokens) {
      const backfill = getClaudeCumulativeUsage(sessionId);
      const hasBackfill = backfill &&
        backfill.inputTokens + backfill.outputTokens +
        backfill.cacheReadInputTokens + backfill.cacheCreationInputTokens > 0;
      if (backfill && hasBackfill) {
        sessionManager.updateUsage(sessionId, backfill);
        sessionManager.saveSession(session);
      }
    }

    // Restore the session's workspace so a reloaded conversation opens in the
    // directory it was created in (the next submit uses this as its cwd).
    let reloadWorkDir: string | undefined;
    if (session.cwd) {
      const sessionCwd = resolve(session.cwd);
      if (existsSync(sessionCwd) && sessionCwd !== currentWorkDir) {
        currentWorkDir = sessionCwd;
        rememberProject(sessionCwd);
        reloadWorkDir = sessionCwd;
      }
    }

    // Restore the session's own model (per-session model switching). Reload the
    // engine bound to this session's model WITHOUT mutating the global
    // default_model, so loading a session never leaks its model to others.
    const sessionModel = session.model;
    const hasModel = sessionModel && sessionModel !== 'unknown';
    const reloadModel = hasModel ? sessionModel : undefined;
    const needsModelReload = hasModel && sessionModel !== currentModel;

    // Only re-bind the engine when nothing is streaming — a live stream owns
    // its engine, and swapping it mid-flight would tear down the running turn.
    if ((reloadWorkDir !== undefined || needsModelReload) && config.reloadQueryEngine && abortControllers.size === 0) {
      await config.reloadQueryEngine(reloadWorkDir, reloadModel);
    }

    // Serve the conversation from the transcript on disk, not from
    // `session.messages`: that array is the engine's bounded context working
    // copy (capped by MAX_MESSAGES / trimMessages for heap safety), so using it
    // as the display source made long conversations silently lose their
    // earlier turns. Only the tail page is sent; older pages arrive on demand
    // through SESSION_HISTORY as the user scrolls up.
    const tailPage = sessionManager.readMessagePage(sessionId, undefined, CHAT_PAGE_MESSAGES);

    return {
      id: session.id,
      title: session.title,
      messages: tailPage.messages,
      // Parallel to `messages`: stable identities the renderer keys rows by,
      // and the cursor a later `session:history` call pages before.
      messageUuids: tailPage.uuids,
      historyCursor: tailPage.oldestUuid,
      // Byte offset of that cursor, so the next page seeks straight to it
      // instead of re-reading from the end of the file.
      historyOffset: tailPage.oldestOffset,
      hasMoreHistory: tailPage.hasMore,
      turnCount: session.turnCount,
      cwd: session.cwd,
      model: session.model,
      skills: session.skills ?? [],
      mcpServers: session.mcpServers ?? [],
      agentType: session.agentType,
      pluginId: session.pluginId,
      tokenUsage: session.tokenUsage,
      totalCost: session.totalCost,
      // Older sessions predate the persisted currency field; recover it from
      // the model's price configuration so the symbol is not assumed to be USD.
      currency: session.currency ?? resolveModelByName(session.model)?.currency,
      contextTokens: session.contextTokens,
      // Another live client is writing it; the renderer must not send here.
      busy: sessionManager.isBusy(sessionId),
    };
  });

  ipcMain.handle(IPC_CHANNELS.SESSION_HISTORY, async (_event, payload: {
    sessionId: string;
    beforeUuid?: string;
    limit?: number;
    beforeOffset?: number;
  }) => {
    if (!sessionManager) throw new Error('SessionManager not initialized');
    const sessionId = payload?.sessionId;
    if (!sessionId) throw new Error('sessionId is required');
    const limit = typeof payload.limit === 'number' && payload.limit > 0
      ? Math.min(payload.limit, MAX_CHAT_PAGE_MESSAGES)
      : CHAT_PAGE_MESSAGES;
    const beforeOffset = typeof payload.beforeOffset === 'number' && payload.beforeOffset >= 0
      ? payload.beforeOffset
      : undefined;
    return sessionManager.readMessagePage(sessionId, payload.beforeUuid, limit, undefined, beforeOffset);
  });

  ipcMain.handle(IPC_CHANNELS.SESSION_CLAIM, async (_event, sessionId: string) => {
    if (!sessionManager) throw new Error('SessionManager not initialized');
    const { session, forkedFrom } = sessionManager.resumeOrFork(sessionId);
    return {
      id: session.id,
      forkedFrom,
      title: session.title,
      turnCount: session.turnCount,
    };
  });

  ipcMain.handle(IPC_CHANNELS.SESSION_FORK, async (_event, sessionId: string) => {
    if (!sessionManager) throw new Error('SessionManager not initialized');
    const forked = sessionManager.fork({ sessionId });
    return { id: forked.id, title: forked.title, origin: forked.origin, turnCount: forked.turnCount };
  });

  ipcMain.handle(IPC_CHANNELS.SESSION_DELETE, async (_event, sessionId: string) => {
    if (!sessionManager) throw new Error('SessionManager not initialized');
    // Tear down any live stream and evict the session's engine before removing
    // its files, so a mid-stream delete never leaves a zombie engine writing
    // to a deleted session directory.
    abortControllers.get(sessionId)?.abort();
    killSessionProcesses?.(sessionId);
    engineBySession.delete(sessionId);
    sessionManager.delete(sessionId);
    return { status: 'deleted' };
  });

  ipcMain.handle(IPC_CHANNELS.SESSION_SET_MODEL, async (_event, payload: { sessionId?: string; model: string }) => {
    if (!sessionManager) throw new Error('SessionManager not initialized');
    const model = payload?.model;
    const sessionId = payload?.sessionId;
    if (!model || typeof model !== 'string') {
      throw new Error('Invalid model name');
    }

    // Bind the named session to the chosen model (persists to meta.json). When
    // no session id is supplied yet (e.g. before the first message), skip the
    // per-session bind — the next created session inherits the global default.
    const hasSession = !!sessionId;
    if (hasSession) {
      // Cross-provider switch invalidates the conversation's thinking blocks
      // (they're signed by the producing provider and can't round-trip across
      // providers). Strip them before rebinding so the new provider never sees
      // stale blocks — the renderer already warned the user about this drop.
      const oldModel = sessionManager.get(sessionId!)?.model;
      const oldProvider = modelProviderOf(oldModel ?? '');
      const newProvider = modelProviderOf(model);
      if (oldProvider && newProvider && oldProvider !== newProvider) {
        sessionManager.stripThinking(sessionId!);
      }
      sessionManager.setModel(sessionId!, model);
    }

    if (hasSession) {
      // Reload the engine bound to this session's model WITHOUT changing the
      // global default, so a per-session switch never leaks to other
      // sessions. Skip the swap while any stream is live — a running turn owns
      // its engine.
      if (config.reloadQueryEngine && abortControllers.size === 0) {
        await config.reloadQueryEngine(undefined, model);
      }
    } else {
      // No session — persist desktop_default_model so future sessions use it.
      const settingsDir = join(homedir(), '.coderix');
      const settingsPath = join(settingsDir, 'settings.json');
      const current = loadSettings();
      const merged = { ...current, desktop_default_model: model };
      if (!existsSync(settingsDir)) mkdirSync(settingsDir, { recursive: true });
      writeFileSync(settingsPath, JSON.stringify(merged, null, 2), 'utf-8');
      if (config.reloadQueryEngine && abortControllers.size === 0) {
        await config.reloadQueryEngine();
      }
    }

    return { status: 'ok', model };
  });

  ipcMain.handle(IPC_CHANNELS.SESSION_SET_SKILLS, async (_event, payload: { sessionId?: string; skills: string[] }) => {
    if (!sessionManager) throw new Error('SessionManager not initialized');
    const next = Array.isArray(payload?.skills) ? payload.skills.filter((s) => typeof s === 'string') : [];
    const sessionId = payload?.sessionId;
    if (sessionId) {
      sessionManager.setSkills(sessionId, next);
    } else {
      try {
        sessionManager.setActiveSkills(next);
      } catch {
        // No active session yet — the next created session starts with no skills.
      }
    }
    return { status: 'ok', skills: next };
  });

  ipcMain.handle(IPC_CHANNELS.SESSION_SET_MCP_SERVERS, async (_event, payload: { sessionId?: string; mcpServers: string[] }) => {
    if (!sessionManager) throw new Error('SessionManager not initialized');
    const next = Array.isArray(payload?.mcpServers) ? payload.mcpServers.filter((s) => typeof s === 'string') : [];
    const sessionId = payload?.sessionId;
    if (sessionId) {
      sessionManager.setMcpServers(sessionId, next);
    } else {
      try {
        sessionManager.setActiveMcpServers(next);
      } catch {
        // No active session yet — the next created session starts with no MCP servers.
      }
    }
    // Evict the cached engine so the next submit rebuilds with the new MCP toolset.
    if (sessionId) engineBySession.delete(sessionId);
    else engineBySession.clear();
    return { status: 'ok', mcpServers: next };
  });

  ipcMain.handle(IPC_CHANNELS.SESSION_SET_AGENT_TYPE, async (_event, payload: { sessionId?: string; agentType: string; pluginId?: string }) => {
    if (!sessionManager) throw new Error('SessionManager not initialized');
    const agentType = payload?.agentType;
    const sessionId = payload?.sessionId;
    if (!agentType || typeof agentType !== 'string') {
      throw new Error('Invalid agentType');
    }
    if (sessionId) {
      sessionManager.setAgentType(sessionId, agentType, payload?.pluginId);
      // Evict the cached engine so the next submit rebuilds with the new identity.
      engineBySession.delete(sessionId);
    } else {
      try {
        sessionManager.setAgentType(sessionManager.getActive().id, agentType, payload?.pluginId);
        engineBySession.clear();
      } catch {
        // No active session yet — identity applied on the next created session.
      }
    }
    return { status: 'ok', agentType, pluginId: payload?.pluginId };
  });

  // Re-bind a conversation to a different workspace directory. Switching the
  // workspace only changed the global `currentWorkDir`, while QUERY_SUBMIT
  // prefers the active session's own cwd — so the conversation kept running in
  // its old directory. Persisting the cwd here makes the open conversation
  // follow the switch (skills/model stay untouched).
  ipcMain.handle(IPC_CHANNELS.SESSION_SET_CWD, async (_event, payload: { sessionId?: string; cwd: string }) => {
    if (!sessionManager) throw new Error('SessionManager not initialized');
    const cwd = payload?.cwd;
    if (!cwd || typeof cwd !== 'string') {
      throw new Error('Invalid cwd');
    }
    const nextCwd = resolve(cwd);
    if (!existsSync(nextCwd)) {
      throw new Error(`Directory does not exist: ${nextCwd}`);
    }
    const sessionId = payload?.sessionId;
    if (sessionId) {
      // Await the meta write: the renderer treats this call as "the switch is
      // done" and submits in the new directory right away. Returning before the
      // write landed let a reload() read the old workDir and move the very next
      // turn back — the run then wrote into a directory the UI no longer showed.
      await sessionManager.setCwd(sessionId, nextCwd);
      // Drop the cached per-session engine so the next submit rebuilds in the
      // new directory. A live stream is unaffected — its generator already
      // holds the old engine and finishes in the directory it started in.
      engineBySession.delete(sessionId);
    } else {
      try {
        const activeId = sessionManager.getActive().id;
        await sessionManager.setCwd(activeId, nextCwd);
        engineBySession.delete(activeId);
      } catch {
        // No active session yet — nothing to re-bind.
      }
    }
    // Keep the main-process globals in step: `currentWorkDir` is the fallback
    // for turns whose session has no cwd yet and what `session:create` binds a
    // new conversation to. `project:set` is the only other writer, and switching
    // a workspace does not go through it — leaving these stale meant a fresh
    // conversation could still be parked on the previous directory.
    currentWorkDir = nextCwd;
    rememberProject(nextCwd);
    return { status: 'ok', cwd: nextCwd };
  });

  ipcMain.handle(IPC_CHANNELS.PLUGINS_LIST, async () => {
    // File-based plugin manifests (global + project) → renderer plugin cards.
    try {
      const records = await loadPluginManifests(currentWorkDir, { includeGlobal: true });
      // Mirror agentstudio's `pluginIconFile()`: a manifest `icon` is file-backed
      // only when it is a relative path resolving to a file *inside* the plugin
      // root (no scheme, not absolute). The renderer can't read the plugin dir,
      // so inline such files as a data URI; Lucide keys (`boxes`, `blender`, …),
      // emojis and http/data URLs pass through untouched.
      const ICON_MIME: Record<string, string> = {
        svg: 'image/svg+xml', png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg',
        webp: 'image/webp', gif: 'image/gif', ico: 'image/x-icon',
      };
      return records.map((r) => {
        let icon = r.icon;
        if (icon && !/^(?:[a-z][a-z0-9+.-]*:|\/)/i.test(icon)) {
          const root = resolve(r.root);
          const abs = resolve(root, icon);
          const rel = relative(root, abs);
          const inside = rel !== '' && !rel.startsWith('..') && !isAbsolute(rel);
          const mime = ICON_MIME[icon.toLowerCase().split('.').pop() ?? ''];
          if (inside && mime) {
            try {
              if (statSync(abs).isFile()) {
                icon = `data:${mime};base64,${readFileSync(abs).toString('base64')}`;
              }
            } catch {
              // unreadable/missing asset — keep the raw value; renderer falls back
            }
          }
        }
        return { ...r, icon };
      });
    } catch (err) {
      console.warn('[Coderix] plugins:list failed:', err instanceof Error ? err.message : err);
      return [];
    }
  });

  ipcMain.handle(IPC_CHANNELS.MCP_LIST, async () => {
    if (!listMcpServers) return [];
    return listMcpServers(currentWorkDir);
  });

  // Same data as MCP_LIST but a distinct channel so the 链接器 page can refresh
  // without the picker's lighter channel semantics diverging later.
  ipcMain.handle(IPC_CHANNELS.MCP_CATALOG, async () => {
    if (!listMcpServers) return [];
    return listMcpServers(currentWorkDir);
  });

  // Spawn the server and list its real tools (no manager state touched).
  ipcMain.handle(IPC_CHANNELS.MCP_TEST, async (_event, payload: { name?: string }) => {
    const name = String(payload?.name ?? '');
    if (!name) return { ok: false, error: 'Missing server name' };
    const config = getMcpConfig(name, currentWorkDir);
    if (!config) return { ok: false, error: `Unknown server: ${name}` };
    return testMcpServer(name, config, currentWorkDir);
  });

  // Persistently enable/disable a server. Enabling also clears a prior removal.
  ipcMain.handle(IPC_CHANNELS.MCP_SET_ENABLED, async (_event, payload: { name?: string; enabled?: boolean }) => {
    const name = String(payload?.name ?? '');
    if (!name || !getMcpManager) return { status: 'error' };
    const manager = await getMcpManager(currentWorkDir);
    if (payload?.enabled) {
      const config = getMcpConfig(name, currentWorkDir);
      if (config) restoreServer(name, config.scope, currentWorkDir);
      await manager.enableServer(name);
    } else {
      await manager.disableServer(name);
    }
    // Rebuild session engines so the next turn picks up the new toolset.
    engineBySession.clear();
    return { status: 'ok', enabled: !!payload?.enabled };
  });

  // Store secret env values and/or path args for a server, then reconnect it.
  // `secrets` maps env var name → value; `args` maps argIndex (as string) → value.
  ipcMain.handle(
    IPC_CHANNELS.MCP_CONFIGURE,
    async (_event, payload: { name?: string; secrets?: Record<string, string>; args?: Record<string, string>; reconnect?: boolean }) => {
      const name = String(payload?.name ?? '');
      if (!name) return { status: 'error' };

      for (const [key, value] of Object.entries(payload?.secrets ?? {})) {
        if (typeof value === 'string' && value.length > 0) setSecret(name, key, value);
      }

      const args = payload?.args;
      if (args && Object.keys(args).length > 0) {
        const config = getMcpConfig(name, currentWorkDir);
        if (config && 'command' in config) {
          const nextArgs = [...(config.args ?? [])];
          for (const [idx, value] of Object.entries(args)) {
            const i = Number(idx);
            if (Number.isInteger(i) && i >= 0 && typeof value === 'string' && value.length > 0) {
              nextArgs[i] = value;
            }
          }
          const { scope, ...serverConfig } = config;
          addMcpConfig(name, { ...serverConfig, args: nextArgs }, scope, currentWorkDir);
          restoreServer(name, scope, currentWorkDir);
        }
      }

      if (getMcpManager && payload?.reconnect !== false) {
        const manager = await getMcpManager(currentWorkDir);
        if (manager.getConnection(name)) {
          await manager.reconnectServer(name).catch(() => {});
        }
        engineBySession.clear();
      }
      return { status: 'ok' };
    },
  );

  // Remove a server: disconnect + record a removal marker (works for servers
  // that only exist in the installed bundle) + drop its stored secrets.
  ipcMain.handle(IPC_CHANNELS.MCP_REMOVE, async (_event, payload: { name?: string }) => {
    const name = String(payload?.name ?? '');
    if (!name) return { status: 'error' };
    const config = getMcpConfig(name, currentWorkDir);
    const scope = config?.scope ?? 'user';
    if (getMcpManager) {
      const manager = await getMcpManager(currentWorkDir);
      await manager.disableServer(name).catch(() => {});
    }
    removeServerPermanently(name, scope, currentWorkDir);
    try {
      clearServerSecrets(name);
    } catch {
      /* no secrets stored */
    }
    engineBySession.clear();
    return { status: 'ok' };
  });

  // The skill list must match the active engine's actual loader: the coderix
  // engine scans coderix+claude+custom roots, the claude-code engine scans the
  // claude roots + custom. Otherwise the picker shows skills the engine can't use.
  const listSkills = () =>
    activeEngine === 'coderix' ? listCoderixSkills() : listAvailableSkills(currentWorkDir);

  // Custom skill dirs change the coderix registry's roots, so rebuild it and
  // drop the cached system prompt so the next turn reflects the change.
  const rebuildCoderixRegistry = () => {
    if (activeEngine !== 'coderix') return;
    setSkillRegistry(new SkillRegistry(coderixSkillDirs()));
    for (const engine of engineBySession.values()) {
      engine.invalidateSystemPrompt();
    }
  };

  ipcMain.handle(IPC_CHANNELS.SKILLS_LIST, async () => listSkills());

  ipcMain.handle(IPC_CHANNELS.SKILLS_LIST_DIRS, async () => {
    return listCustomSkillDirs();
  });

  ipcMain.handle(IPC_CHANNELS.SKILLS_ADD_DIR, async () => {
    const mainWindow = getMainWindow(windowManager);
    if (!mainWindow) throw new Error('No main window');

    const result = await dialog.showOpenDialog(mainWindow, {
      title: '选择 Skills 目录',
      properties: ['openDirectory'],
    });

    if (result.canceled || result.filePaths.length === 0) {
      return { canceled: true, dirs: listCustomSkillDirs(), skills: listSkills() };
    }

    const dirs = addCustomSkillDir(result.filePaths[0]!);
    rebuildCoderixRegistry();
    return { canceled: false, dirs, skills: listSkills() };
  });

  ipcMain.handle(IPC_CHANNELS.SKILLS_REMOVE_DIR, async (_event, payload: { path: string }) => {
    const dirs = removeCustomSkillDir(payload?.path ?? '');
    rebuildCoderixRegistry();
    return { dirs, skills: listSkills() };
  });

  // ── Permission ─────────────────────────────────────────────────────────

  ipcMain.handle(IPC_CHANNELS.PERMISSION_APPROVE, async (_event, toolUseId: string) => {
    const pending = pendingPermissions.get(toolUseId);
    if (pending) {
      pendingPermissions.delete(toolUseId);
      pending.deferred.resolve(true);
    }
    return { status: 'approved' };
  });

  ipcMain.handle(IPC_CHANNELS.PERMISSION_APPROVE_SESSION, async (_event, toolUseId: string) => {
    const pending = pendingPermissions.get(toolUseId);
    if (pending) {
      pendingPermissions.delete(toolUseId);
      pending.deferred.resolve(true);
      // "Allow for this session" only persists a rule for the in-process engine
      // (Claude Code manages its own permission persistence per-subprocess).
      if (pending.toolName && !pending.isClaudeCode) {
        engineBySession.get(pending.sessionId)?.addPermissionRule(pending.toolName, undefined, 'allow');
      }
    }
    return { status: 'approved_session' };
  });

  ipcMain.handle(IPC_CHANNELS.PERMISSION_APPROVE_ALWAYS, async (_event, toolUseId: string) => {
    const pending = pendingPermissions.get(toolUseId);
    if (pending) {
      pendingPermissions.delete(toolUseId);
      pending.deferred.resolve(true);
      if (pending.toolName && !pending.isClaudeCode) {
        engineBySession.get(pending.sessionId)?.persistPermissionRule(pending.toolName, undefined, 'allow');
      }
    }
    return { status: 'approved_always' };
  });

  ipcMain.handle(IPC_CHANNELS.PERMISSION_DENY, async (_event, toolUseId: string) => {
    const pending = pendingPermissions.get(toolUseId);
    if (pending) {
      pendingPermissions.delete(toolUseId);
      pending.deferred.resolve(false);
    }
    return { status: 'denied' };
  });

  // ── Question (AskUserQuestion) ──────────────────────────────────────

  ipcMain.handle('question:answer', async (_event, payload: { toolUseId: string; answers: Record<string, string | string[]> }) => {
    const pending = pendingQuestions.get(payload.toolUseId);
    if (pending) {
      pendingQuestions.delete(payload.toolUseId);
      pending.deferred.resolve(payload.answers);
      // Complete the AskUserQuestion tool card in the renderer immediately, keyed
      // by the same tool_use id. The Claude Code CLI surfaces the answer as a
      // user-facing text turn ("[User answered …]") rather than a matching
      // tool_result in some paths, so relying only on the SDK's tool_result can
      // leave the card stuck in "executing" (and the status bar stuck after a
      // stop). Synthesizing a result here guarantees the card resolves on answer.
      safeSend(getMainWindow(windowManager), IPC_CHANNELS.STREAM_TOOL_RESULT, {
        toolUseId: payload.toolUseId,
        toolName: 'AskUserQuestion',
        result: JSON.stringify(payload.answers),
        sessionId: pending.sessionId,
      });
    }
    return { status: 'answered' };
  });

  ipcMain.handle(IPC_CHANNELS.PERMISSION_SET_MODE, async (_event, mode: string) => {
    // Mode can be 'plan' | 'ask' | 'auto'
    if (mode === 'plan' || mode === 'ask' || mode === 'auto') {
      for (const engine of engineBySession.values()) {
        engine.setPermissionMode(mode as PermissionMode);
      }
      // ~/.coderix/settings.json is the single source of truth for permission
      // settings, shared by the desktop, the protocol gateway, and the CLI.
      // Permission is a single app-wide setting (`default_permission_mode`)
      // shared by every conversation — no per-project override.
      const settings = loadSettings();
      settings.default_permission_mode = mode;
      saveSettings(settings);
    }
    return { mode };
  });

  // ── File System ────────────────────────────────────────────────────────

  ipcMain.handle(IPC_CHANNELS.FS_READ_FILE, async (_event, filePath: string) => {
    const sanitized = resolveProjectPath(filePath, currentWorkDir);
    const content = await readFile(sanitized, 'utf-8');
    return { content, path: filePath };
  });

  ipcMain.handle(IPC_CHANNELS.FS_WRITE_FILE, async (_event, payload: { path: string; content: string }) => {
    const sanitized = resolveProjectPath(payload.path, currentWorkDir);
    await writeFile(sanitized, payload.content, 'utf-8');
    return { status: 'written', path: payload.path };
  });

  ipcMain.handle(IPC_CHANNELS.FS_LIST_DIR, async (_event, dirPath: string) => {
    const sanitized = resolveProjectPath(dirPath, currentWorkDir);
    const entries = await readdir(sanitized, { withFileTypes: true });
    const result = await Promise.all(
      entries.map(async (entry) => {
        let fileStats: Stats | null = null;
        try {
          fileStats = await stat(join(sanitized, entry.name));
        } catch { /* ignore */ }
        return {
          name: entry.name,
          isDirectory: entry.isDirectory(),
          isFile: entry.isFile(),
          isSymbolicLink: entry.isSymbolicLink(),
          size: fileStats?.size ?? 0,
          modifiedAt: fileStats?.mtime.toISOString() ?? null,
        };
      }),
    );
    return { path: dirPath, entries: result };
  });

  ipcMain.handle(IPC_CHANNELS.FS_LIST_CAD_FILES, async (_event, dirPath: string) => {
    const root = resolveProjectPath(dirPath, currentWorkDir);

    const CAD_EXTS = ['.step.py', '.step', '.stp', '.glb', '.stl', '.3mf'];
    const SKIP_DIRS = new Set([
      'node_modules', '.git', 'dist', 'build', '__pycache__', '.coderix',
      '__cadgen__', '.cadgen', 'history', 'frames', 'cache', 'artifacts',
    ]);
    const isCad = (name: string): boolean => {
      const lower = name.toLowerCase();
      return CAD_EXTS.some((ext) => lower.endsWith(ext));
    };

    const walk = async (dir: string): Promise<Array<{ name: string; relativePath: string }>> => {
      let entries;
      try {
        entries = await readdir(dir, { withFileTypes: true });
      } catch {
        return [];
      }
      const out: Array<{ name: string; relativePath: string }> = [];
      for (const entry of entries) {
        if (entry.name.startsWith('.')) continue;
        const full = join(dir, entry.name);
        if (entry.isDirectory()) {
          if (SKIP_DIRS.has(entry.name)) continue;
          out.push(...(await walk(full)));
        } else if (entry.isFile() && isCad(entry.name)) {
          out.push({ name: entry.name, relativePath: relative(root, full) });
        }
      }
      return out;
    };

    const files = await walk(root);
    files.sort((a, b) => a.relativePath.localeCompare(b.relativePath));
    return { path: dirPath, files };
  });

  ipcMain.handle(IPC_CHANNELS.CAD_LIST_STEPS, async (_event, dirPath: string) => {
    // Structured, versioned CAD steps (grouped by baseName, classified
    // assembly/part/frame) for the app display panel — mirrors cad_harness's
    // native parts list instead of the flat `fs:listCadFiles` scan.
    // The workspace here is the conversation's own cwd (the renderer's
    // `projectPath`), which may differ from the main-process `currentWorkDir`
    // (that is a per-turn notion); use the absolute path directly instead of the
    // currentWorkDir-relative `resolveProjectPath` guard, which would reject it.
    const root = resolve(dirPath);
    try {
      return scanSteps(root);
    } catch (err) {
      console.warn('[Coderix] cad:listSteps failed:', err instanceof Error ? err.message : err);
      return [];
    }
  });

  ipcMain.handle(IPC_CHANNELS.FS_SEARCH, async (_event, query: string) => {
    return searchProjectFiles(query, currentWorkDir);
  });

  ipcMain.handle(IPC_CHANNELS.FS_WATCH, async (_event, watchPath: string) => {
    const sanitized = resolveProjectPath(watchPath, currentWorkDir);
    const watcherId = fileWatcher.watch(sanitized);
    return { watcherId, path: watchPath };
  });

  ipcMain.handle('project:get', async () => {
    // Keep the active directory at the front of the recent list.
    rememberProject(currentWorkDir);
    return { path: currentWorkDir };
  });

  ipcMain.handle('project:list', async () => {
    return { paths: readRecentProjects() };
  });

  ipcMain.handle('project:set', async (_event, path: string) => {
    if (!path || typeof path !== 'string') {
      throw new Error('Invalid project path');
    }
    // Expand a leading `~` (the workspace editor lets users type tilde paths).
    const nextWorkDir = resolve(path.replace(/^~/, homedir()));
    if (!existsSync(nextWorkDir)) {
      throw new Error(`目录不存在: ${nextWorkDir}`);
    }

    currentWorkDir = nextWorkDir;
    rememberProject(nextWorkDir);

    if (config.reloadQueryEngine) {
      await config.reloadQueryEngine(nextWorkDir);
    }

    return { canceled: false, path: nextWorkDir };
  });

  ipcMain.handle('project:exists', async (_event, path: string) => {
    if (!path || typeof path !== 'string') {
      return { exists: false, path: '' };
    }
    const resolved = resolve(path.replace(/^~/, homedir()));
    return { exists: existsSync(resolved), path: resolved };
  });

  // Create the directory (and any missing parents) then activate it as the
  // current workspace — used when the user types a path that doesn't exist yet.
  ipcMain.handle('project:create', async (_event, path: string) => {
    if (!path || typeof path !== 'string') {
      throw new Error('Invalid project path');
    }
    const nextWorkDir = resolve(path.replace(/^~/, homedir()));
    mkdirSync(nextWorkDir, { recursive: true });

    currentWorkDir = nextWorkDir;
    rememberProject(nextWorkDir);

    if (config.reloadQueryEngine) {
      await config.reloadQueryEngine(nextWorkDir);
    }

    return { canceled: false, path: nextWorkDir };
  });

  ipcMain.handle('project:select', async () => {
    const mainWindow = getMainWindow(windowManager);
    if (!mainWindow) {
      throw new Error('No main window');
    }

    const result = await dialog.showOpenDialog(mainWindow, {
      title: '选择项目目录',
      properties: ['openDirectory', 'createDirectory'],
    });

    if (result.canceled || result.filePaths.length === 0) {
      return { canceled: true, path: currentWorkDir };
    }

    const nextWorkDir = resolve(result.filePaths[0]!);
    currentWorkDir = nextWorkDir;
    rememberProject(nextWorkDir);

    if (config.reloadQueryEngine) {
      await config.reloadQueryEngine(nextWorkDir);
    }

    return { canceled: false, path: nextWorkDir };
  });

  // Open a folder picker WITHOUT switching/remembering — the workspace editor
  // previews the path in its input and only applies it on explicit confirm.
  ipcMain.handle('project:pick', async () => {
    const mainWindow = getMainWindow(windowManager);
    if (!mainWindow) {
      throw new Error('No main window');
    }

    const result = await dialog.showOpenDialog(mainWindow, {
      title: '选择项目目录',
      properties: ['openDirectory', 'createDirectory'],
    });

    if (result.canceled || result.filePaths.length === 0) {
      return { canceled: true, path: currentWorkDir };
    }

    return { canceled: false, path: resolve(result.filePaths[0]!) };
  });

  ipcMain.handle('project:remove', async (_event, path: string) => {
    if (typeof path === 'string' && path.trim()) {
      forgetProject(path);
    }
    return { paths: readRecentProjects() };
  });

  // ── Default workspace ───────────────────────────────────────────────────

  ipcMain.handle('defaultWorkspace:get', async () => {
    return { path: getDefaultWorkspaceDir() };
  });

  ipcMain.handle('defaultWorkspace:set', async (_event, path: string) => {
    if (!path || typeof path !== 'string') {
      throw new Error('Invalid workspace path');
    }
    return { path: setDefaultWorkspaceDir(path) };
  });

  ipcMain.handle('defaultWorkspace:select', async () => {
    const mainWindow = getMainWindow(windowManager);
    if (!mainWindow) {
      throw new Error('No main window');
    }
    const result = await dialog.showOpenDialog(mainWindow, {
      title: '选择默认工作区',
      properties: ['openDirectory', 'createDirectory'],
    });
    if (result.canceled || result.filePaths.length === 0) {
      return { canceled: true, path: getDefaultWorkspaceDir() };
    }
    return { canceled: false, path: setDefaultWorkspaceDir(result.filePaths[0]!) };
  });

  // ── Terminal ───────────────────────────────────────────────────────────

  ipcMain.handle(IPC_CHANNELS.TERMINAL_CREATE, async (_event, opts: { cwd?: string; rows?: number; cols?: number }) => {
    const terminalId = randomUUID();
    const mainWindow = getMainWindow(windowManager);
    if (!mainWindow) throw new Error('No main window');

    const result = await terminalManager.create(terminalId, {
      cwd: opts.cwd ?? currentWorkDir,
      rows: opts.rows ?? 30,
      cols: opts.cols ?? 120,
      onData: (data: string) => {
        safeSend(mainWindow, `terminal:${terminalId}:data`, data);
      },
      onExit: (exitCode: number) => {
        safeSend(mainWindow, `terminal:${terminalId}:exit`, exitCode);
      },
    });

    return {
      terminalId: result.id,
      shell: result.shell,
      fontFamily: result.fontFamily,
      fontSize: result.fontSize,
      theme: result.theme,
      fontFamilySource: result.fontFamilySource,
      windowsPty: result.windowsPty,
    };
  });

  ipcMain.on(IPC_CHANNELS.TERMINAL_WRITE, (_event, payload: { sessionId: string; data: string }) => {
    terminalManager.write(payload.sessionId, payload.data);
  });

  ipcMain.on(IPC_CHANNELS.TERMINAL_RESIZE, (_event, payload: { sessionId: string; rows: number; cols: number }) => {
    terminalManager.resize(payload.sessionId, payload.rows, payload.cols);
  });

  ipcMain.on(IPC_CHANNELS.TERMINAL_DESTROY, (_event, payload: { sessionId: string }) => {
    terminalManager.destroy(payload.sessionId);
  });

  // ── Git ────────────────────────────────────────────────────────────────

  ipcMain.handle('git:status', async () => {
    let cwd: string;
    try { cwd = findGitRoot(currentWorkDir); } catch { return { branch: '', files: [], commits: [] }; }
    const inRepo = existsSync(require('node:path').join(cwd, '.git'));

    if (!inRepo) {
      console.log('[Coderix] git:status — no git repo found from', process.cwd());
      return { branch: '', files: [], commits: [] };
    }

    try {
      const branch = execSync('git branch --show-current', { cwd, encoding: 'utf-8' }).trim();
      const status = execSync('git status --porcelain', { cwd, encoding: 'utf-8' });
      // Null-byte separated: hash subject, author, relative date, absolute date, full message, refs
      const log = execSync('git log --all --graph --format="%h %s%x00%an%x00%ar%x00%ad%x00%d" -50', { cwd, encoding: 'utf-8' });

      const files = status.split('\n').filter(Boolean).map((line) => {
        const code = line.slice(0, 2).trim();
        const file = line.slice(3);
        // Use single-character type to match GitPanel TYPE_CFG keys (M/A/D/R/?)
        let type = 'M'; // default: Modified
        if (code.includes('?')) type = '?';
        else if (code.includes('A')) type = 'A';
        else if (code.includes('D')) type = 'D';
        else if (code.includes('R')) type = 'R';
        return { file, type, code };
      });

      const commits = log.split('\n').filter(Boolean).map((line) => {
        // Format: [graph][short hash] [subject]\x00[author]\x00[relative date]\x00[absolute date]\x00[refs]
        const match = line.match(/^([*|/\\_\s]+)([0-9a-f]{7,})\s+(.+?)\x00(.*?)\x00(.*?)\x00(.*?)\x00(.*)$/);
        if (match) {
          return {
            hash: match[2],
            message: match[3].trim(),
            author: match[4].trim(),
            date: match[5].trim(),
            dateAbsolute: match[6].trim(),
            graph: match[1],
            refs: match[7].replace(/[()]/g, '').trim(),
          };
        }
        return null;
      }).filter(Boolean) as Array<{ hash: string; message: string; author: string; date: string; dateAbsolute: string; graph: string; refs: string }>;

      // Compute ahead/behind for branch indicator
      let ahead = 0, behind = 0;
      try {
        const upstream = execSync(`git rev-parse --abbrev-ref --symbolic-full-name @{u}`, { cwd, encoding: 'utf-8' }).trim();
        const counts = execSync(`git rev-list --left-right --count ${upstream}...HEAD`, { cwd, encoding: 'utf-8' }).trim();
        const parts = counts.split('\t');
        behind = parseInt(parts[0], 10) || 0;
        ahead = parseInt(parts[1], 10) || 0;
      } catch { /* no upstream configured */ }

      console.log(`[Coderix] git:status — branch=${branch}, files=${files.length}, commits=${commits.length}, ↑${ahead} ↓${behind}`);
      return { branch, files, commits, ahead, behind };
    } catch (e) {
      console.error('[Coderix] git:status failed:', (e as Error).message);
      return { branch: '', files: [], commits: [], ahead: 0, behind: 0 };
    }
  });

  ipcMain.handle('git:diff', async (_event, payload: { file: string; staged?: boolean }) => {
    try {
      const cwd = findGitRoot(currentWorkDir);
      const args = payload.staged
        ? ['diff', '--staged', '--', payload.file]
        : ['diff', '--', payload.file];
      const result = spawnSync('git', args, { cwd, encoding: 'utf-8', maxBuffer: 5 * 1024 * 1024 });
      return { diff: result.stdout };
    } catch (e) { return { diff: '', error: (e as Error).message }; }
  });

  ipcMain.handle('git:log', async (_event, payload?: { maxCount?: number }) => {
    try {
      const cwd = findGitRoot(currentWorkDir);
      const n = payload?.maxCount ?? 30;
      const log = execSync(
        `git log --all --graph --format="%h %s%x00%an%x00%ar%x00%ad%x00%d" -${n}`,
        { cwd, encoding: 'utf-8' },
      );
      const lines = log.split('\n').filter(Boolean);
      const commits: Array<{ hash: string; message: string; author: string; date: string; dateAbsolute: string; graph: string; refs: string }> = [];
      for (const line of lines) {
        const match = line.match(/^([*|/\\_\s]+)([0-9a-f]{7,})\s+(.+?)\x00(.*?)\x00(.*?)\x00(.*?)\x00(.*)$/);
        if (match) {
          commits.push({
            hash: match[2],
            message: match[3].trim(),
            author: match[4].trim(),
            date: match[5].trim(),
            dateAbsolute: match[6].trim(),
            graph: match[1],
            refs: match[7].replace(/[()]/g, '').trim(),
          });
        }
      }
      return { commits };
    } catch { return { commits: [] as Array<{ hash: string; message: string; author: string; date: string; dateAbsolute: string; graph: string; refs: string }> }; }
  });

  ipcMain.handle('git:show', async (_event, payload: { hash: string }) => {
    try {
      const cwd = findGitRoot(currentWorkDir);
      // Validate hash is a hex SHA before passing to git
      if (!/^[0-9a-f]{7,40}$/i.test(payload.hash)) {
        return { diff: '', files: [], error: 'Invalid commit hash' };
      }
      const stat = spawnSync('git', ['show', '--stat', '--name-status', payload.hash], { cwd, encoding: 'utf-8' });
      const show = spawnSync('git', ['show', payload.hash], { cwd, encoding: 'utf-8', maxBuffer: 5 * 1024 * 1024 });

      // Parse author, date, stats from --stat output
      let author = '', date = '', filesChanged = 0, insertions = 0, deletions = 0;
      const statLines = stat.stdout.split('\n');
      for (const line of statLines) {
        const authMatch = line.match(/^Author:\s+(.+)$/);
        if (authMatch) author = authMatch[1];
        const dateMatch = line.match(/^Date:\s+(.+)$/);
        if (dateMatch) date = dateMatch[1];
        // Parse: "N files changed, M insertions(+), K deletions(-)"
        const statMatch = line.match(/(\d+)\s+files?\s*changed(?:,\s*(\d+)\s+insertions?\(\+\))?(?:,\s*(\d+)\s+deletions?\(-\))?/);
        if (statMatch) {
          filesChanged = parseInt(statMatch[1], 10) || 0;
          insertions = parseInt(statMatch[2], 10) || 0;
          deletions = parseInt(statMatch[3], 10) || 0;
        }
      }

      // Parse --name-status output for changed files
      const files: Array<{ file: string; type: string }> = [];
      for (const line of statLines) {
        const match = line.match(/^([MADR]\d{0,3})\s+(.+)$/);
        if (match) files.push({ file: match[2], type: match[1].charAt(0) });
      }

      return { diff: show.stdout, files, author, date, filesChanged, insertions, deletions };
    } catch (e) { return { diff: '', files: [], error: (e as Error).message }; }
  });

  ipcMain.handle('git:stage', async (_event, payload: { file?: string; all?: boolean }) => {
    try {
      const cwd = findGitRoot(currentWorkDir);
      if (payload.all) {
        spawnSync('git', ['add', '-A'], { cwd, encoding: 'utf-8' });
      } else if (payload.file) {
        spawnSync('git', ['add', payload.file], { cwd, encoding: 'utf-8' });
      }
      return { status: 'ok' };
    } catch (e) { return { status: 'error', error: (e as Error).message }; }
  });

  ipcMain.handle('git:unstage', async (_event, payload: { file?: string; all?: boolean }) => {
    try {
      const cwd = findGitRoot(currentWorkDir);
      if (payload.all) {
        spawnSync('git', ['reset', 'HEAD'], { cwd, encoding: 'utf-8' });
      } else if (payload.file) {
        spawnSync('git', ['reset', 'HEAD', payload.file], { cwd, encoding: 'utf-8' });
      }
      return { status: 'ok' };
    } catch (e) { return { status: 'error', error: (e as Error).message }; }
  });

  ipcMain.handle('git:commit', async (_event, payload: { message: string }) => {
    try {
      const cwd = findGitRoot(currentWorkDir);
      // Use -F - to read commit message from stdin (no shell interpolation)
      const result = spawnSync('git', ['commit', '-F', '-'], {
        cwd, encoding: 'utf-8',
        input: payload.message,
      });
      if (result.status !== 0) {
        return { status: 'error', error: result.stderr.trim() };
      }
      return { status: 'ok', output: result.stdout.trim() };
    } catch (e) { return { status: 'error', error: (e as Error).message }; }
  });

  // ── Git: Remote operations ─────────────────────────────────────────────

  ipcMain.handle('git:push', async (_event, payload?: { remote?: string; branch?: string; setUpstream?: boolean; force?: boolean; tags?: boolean }) => {
    try {
      const cwd = findGitRoot(currentWorkDir);
      const args = ['push'];
      if (payload?.force) args.push('--force-with-lease');
      if (payload?.tags) args.push('--tags');
      if (payload?.setUpstream) args.push('--set-upstream');
      if (payload?.remote) args.push(payload.remote);
      if (payload?.branch) args.push(payload.branch);
      const result = spawnSync('git', args, { cwd, encoding: 'utf-8', maxBuffer: 5 * 1024 * 1024 });
      if (result.status !== 0) return { status: 'error', error: result.stderr.trim() };
      return { status: 'ok', output: result.stdout.trim() };
    } catch (e) { return { status: 'error', error: (e as Error).message }; }
  });

  ipcMain.handle('git:pull', async (_event, payload?: { remote?: string; branch?: string; rebase?: boolean }) => {
    try {
      const cwd = findGitRoot(currentWorkDir);
      const args = ['pull'];
      if (payload?.rebase) args.push('--rebase');
      if (payload?.remote) args.push(payload.remote);
      if (payload?.branch) args.push(payload.branch);
      const result = spawnSync('git', args, { cwd, encoding: 'utf-8', maxBuffer: 5 * 1024 * 1024 });
      if (result.status !== 0) return { status: 'error', error: result.stderr.trim() };
      return { status: 'ok', output: result.stdout.trim() };
    } catch (e) { return { status: 'error', error: (e as Error).message }; }
  });

  ipcMain.handle('git:fetch', async (_event, payload?: { remote?: string; prune?: boolean; all?: boolean }) => {
    try {
      const cwd = findGitRoot(currentWorkDir);
      const args = ['fetch'];
      if (payload?.prune) args.push('--prune');
      if (payload?.all) args.push('--all');
      if (payload?.remote) args.push(payload.remote);
      const result = spawnSync('git', args, { cwd, encoding: 'utf-8' });
      if (result.status !== 0) return { status: 'error', error: result.stderr.trim() };
      return { status: 'ok', output: result.stdout.trim() };
    } catch (e) { return { status: 'error', error: (e as Error).message }; }
  });

  ipcMain.handle('git:discard', async (_event, payload: { file: string }) => {
    try {
      const cwd = findGitRoot(currentWorkDir);
      // Unstage first if staged, then checkout to discard
      spawnSync('git', ['reset', 'HEAD', '--', payload.file], { cwd });
      spawnSync('git', ['checkout', '--', payload.file], { cwd });
      spawnSync('git', ['clean', '-f', '--', payload.file], { cwd });
      return { status: 'ok' };
    } catch (e) { return { status: 'error', error: (e as Error).message }; }
  });

  // ── Git: Branch management ─────────────────────────────────────────────

  ipcMain.handle('git:branch-list', async () => {
    try {
      const cwd = findGitRoot(currentWorkDir);
      // List local branches with format
      const local = spawnSync('git', ['branch', '--format=%(refname:short)|%(objectname:short)|%(upstream:short)'], { cwd, encoding: 'utf-8' });
      const current = spawnSync('git', ['branch', '--show-current'], { cwd, encoding: 'utf-8' });
      const branches = local.stdout.split('\n').filter(Boolean).map(line => {
        const [name, hash, upstream] = line.split('|');
        return { name: name.trim(), hash, upstream: upstream?.trim() || '', current: name.trim() === current.stdout.trim() };
      });
      return { branches };
    } catch (e) { return { branches: [] }; }
  });

  ipcMain.handle('git:checkout', async (_event, payload: { branch: string; create?: boolean; base?: string }) => {
    try {
      const cwd = findGitRoot(currentWorkDir);
      const args = payload.create ? ['checkout', '-b', payload.branch] : ['checkout', payload.branch];
      if (payload.create && payload.base) args.push(payload.base);
      const result = spawnSync('git', args, { cwd, encoding: 'utf-8' });
      if (result.status !== 0) return { status: 'error', error: result.stderr.trim() };
      return { status: 'ok', output: result.stdout.trim() };
    } catch (e) { return { status: 'error', error: (e as Error).message }; }
  });

  ipcMain.handle('git:branch-delete', async (_event, payload: { branch: string; force?: boolean }) => {
    try {
      const cwd = findGitRoot(currentWorkDir);
      const args = payload.force ? ['branch', '-D', payload.branch] : ['branch', '-d', payload.branch];
      const result = spawnSync('git', args, { cwd, encoding: 'utf-8' });
      if (result.status !== 0) return { status: 'error', error: result.stderr.trim() };
      return { status: 'ok' };
    } catch (e) { return { status: 'error', error: (e as Error).message }; }
  });

  // ── Git: Stash management ──────────────────────────────────────────────

  ipcMain.handle('git:stash-list', async () => {
    try {
      const cwd = findGitRoot(currentWorkDir);
      const result = spawnSync('git', ['stash', 'list', '--format=%gd|%s|%ar'], { cwd, encoding: 'utf-8' });
      const stashes = result.stdout.split('\n').filter(Boolean).map(line => {
        const [ref, message, date] = line.split('|');
        return { ref: ref.trim(), message: message.trim(), date: date.trim() };
      });
      return { stashes };
    } catch (e) { return { stashes: [] }; }
  });

  ipcMain.handle('git:stash-save', async (_event, payload: { message?: string; includeUntracked?: boolean }) => {
    try {
      const cwd = findGitRoot(currentWorkDir);
      const args = ['stash', 'push'];
      if (payload.includeUntracked) args.push('--include-untracked');
      if (payload.message) args.push('-m', payload.message);
      const result = spawnSync('git', args, { cwd, encoding: 'utf-8' });
      if (result.status !== 0) return { status: 'error', error: result.stderr.trim() };
      return { status: 'ok', output: result.stdout.trim() || 'Changes stashed' };
    } catch (e) { return { status: 'error', error: (e as Error).message }; }
  });

  ipcMain.handle('git:stash-pop', async (_event, payload?: { ref?: string }) => {
    try {
      const cwd = findGitRoot(currentWorkDir);
      const args = ['stash', 'pop'];
      if (payload?.ref) args.push(payload.ref);
      const result = spawnSync('git', args, { cwd, encoding: 'utf-8' });
      if (result.status !== 0) return { status: 'error', error: result.stderr.trim() };
      return { status: 'ok', output: result.stdout.trim() };
    } catch (e) { return { status: 'error', error: (e as Error).message }; }
  });

  ipcMain.handle('git:stash-drop', async (_event, payload?: { ref?: string }) => {
    try {
      const cwd = findGitRoot(currentWorkDir);
      const args = ['stash', 'drop'];
      if (payload?.ref) args.push(payload.ref);
      const result = spawnSync('git', args, { cwd, encoding: 'utf-8' });
      if (result.status !== 0) return { status: 'error', error: result.stderr.trim() };
      return { status: 'ok' };
    } catch (e) { return { status: 'error', error: (e as Error).message }; }
  });

  // ── Git: Amend commit ──────────────────────────────────────────────────

  ipcMain.handle('git:commit-amend', async (_event, payload: { message?: string }) => {
    try {
      const cwd = findGitRoot(currentWorkDir);
      const args = ['commit', '--amend'];
      if (payload.message) {
        args.push('-F', '-');
      } else {
        args.push('--no-edit');
      }
      const opts: any = { cwd, encoding: 'utf-8' };
      if (payload.message) opts.input = payload.message;
      const result = spawnSync('git', args, opts);
      if (result.status !== 0) return { status: 'error', error: result.stderr.trim() };
      return { status: 'ok', output: result.stdout.trim() };
    } catch (e) { return { status: 'error', error: (e as Error).message }; }
  });

  ipcMain.handle('git:show-file', async (_event, payload: { hash: string; file: string }) => {
    try {
      const cwd = findGitRoot(currentWorkDir);
      if (!/^[0-9a-f]{7,40}$/i.test(payload.hash)) {
        return { diff: '', content: '', error: 'Invalid commit hash' };
      }
      // Get file content at this commit
      const contentResult = spawnSync('git', ['show', `${payload.hash}:${payload.file}`], { cwd, encoding: 'utf-8', maxBuffer: 5 * 1024 * 1024 });
      // Get per-file diff
      const diffResult = spawnSync('git', ['show', payload.hash, '--', payload.file], { cwd, encoding: 'utf-8', maxBuffer: 5 * 1024 * 1024 });
      return {
        diff: diffResult.status === 0 ? diffResult.stdout : '',
        content: contentResult.status === 0 ? contentResult.stdout : '',
        error: diffResult.status !== 0 ? diffResult.stderr.trim() : undefined,
      };
    } catch (e) { return { diff: '', content: '', error: (e as Error).message }; }
  });

  ipcMain.handle('git:commit-body', async (_event, payload: { hash: string }) => {
    try {
      const cwd = findGitRoot(currentWorkDir);
      if (!/^[0-9a-f]{7,40}$/i.test(payload.hash)) return { body: '' };
      const result = spawnSync('git', ['log', '-1', '--format=%B', payload.hash], { cwd, encoding: 'utf-8' });
      return { body: result.stdout.trim() };
    } catch (e) { return { body: '' }; }
  });

  // ── Git: Hunk-level operations ────────────────────────────────────────

  ipcMain.handle('git:stage-hunk', async (_event, payload: { file: string; hunk: string }) => {
    try {
      const cwd = findGitRoot(currentWorkDir);
      const result = spawnSync('git', ['apply', '--cached'], {
        cwd, encoding: 'utf-8',
        input: payload.hunk,
      });
      if (result.status !== 0) return { status: 'error', error: result.stderr.trim() };
      return { status: 'ok' };
    } catch (e) { return { status: 'error', error: (e as Error).message }; }
  });

  ipcMain.handle('git:revert-hunk', async (_event, payload: { file: string; hunk: string }) => {
    try {
      const cwd = findGitRoot(currentWorkDir);
      const result = spawnSync('git', ['apply', '--reverse'], {
        cwd, encoding: 'utf-8',
        input: payload.hunk,
      });
      if (result.status !== 0) return { status: 'error', error: result.stderr.trim() };
      return { status: 'ok' };
    } catch (e) { return { status: 'error', error: (e as Error).message }; }
  });


  // ── Config ─────────────────────────────────────────────────────────────

  ipcMain.handle(IPC_CHANNELS.CONFIG_GET, async () => {
    return loadSettings();
  });

  ipcMain.handle(IPC_CHANNELS.CLAUDE_CODE_RUNTIME_STATUS, async () => {
    return claudeCodeRuntimeStatus();
  });

  ipcMain.handle(IPC_CHANNELS.CLAUDE_CODE_RUNTIME_INSTALL, async () => {
    await ensureClaudeCodeInstalled();
    return claudeCodeRuntimeStatus();
  });

  ipcMain.handle(IPC_CHANNELS.CONFIG_SET, async (_event, payload: { key: string; value: unknown }) => {
    const settingsDir = join(homedir(), '.coderix');
    const settingsPath = join(settingsDir, 'settings.json');
    const current = loadSettings();

    if (!payload.key) {
      // Empty key → merge value at top level
      const merged = { ...current, ...(payload.value as Record<string, unknown>) };
      if (!existsSync(settingsDir)) mkdirSync(settingsDir, { recursive: true });
      writeFileSync(settingsPath, JSON.stringify(merged, null, 2), 'utf-8');
    } else {
      (current as Record<string, unknown>)[payload.key] = payload.value;
      if (!existsSync(settingsDir)) mkdirSync(settingsDir, { recursive: true });
      writeFileSync(settingsPath, JSON.stringify(current, null, 2), 'utf-8');
    }
    return { status: 'saved' };
  });

  ipcMain.handle('config:reload', async () => {
    console.log('[Coderix] config:reload triggered');
    if (config.reloadQueryEngine) {
      await config.reloadQueryEngine();
      console.log('[Coderix] config:reload completed');
      return { status: 'reloaded' };
    }
    console.log('[Coderix] config:reload skipped — no callback');
    return { status: 'skipped', reason: 'no reload callback' };
  });

  ipcMain.handle(IPC_CHANNELS.CONFIG_GET_MODEL_LIST, async () => {
    const settings = loadSettings();
    return settings.model_list ?? [];
  });

  ipcMain.handle(IPC_CHANNELS.CONFIG_TEST_CONNECTION, async (_event, payload: { baseUrl: string; apiKey?: string }) => {
    try {
      return await testModelConnection({ baseUrl: payload.baseUrl, apiKey: payload.apiKey });
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      return { ok: false, message: sanitizeErrorMessage(message) };
    }
  });

  // ── App ────────────────────────────────────────────────────────────────

  ipcMain.handle(IPC_CHANNELS.APP_VERSION, async () => app.getVersion());

  ipcMain.handle(IPC_CHANNELS.APP_CHECK_UPDATE, async () => {
    if (!app.isPackaged) {
      return { updateAvailable: false, skipped: true, reason: 'development' };
    }

    try {
      const { autoUpdater } = require('electron-updater');
      bindUpdaterListeners(autoUpdater);
      autoUpdater.autoDownload = false;
      autoUpdater.autoInstallOnAppQuit = false;

      const result = await autoUpdater.checkForUpdates();
      const updateInfo = result?.updateInfo;
      const updateAvailable = !!updateInfo && updateInfo.version !== app.getVersion();

      if (updateAvailable) {
        const mw = getMainWindow(windowManager);
        safeSend(mw, IPC_CHANNELS.APP_UPDATE_AVAILABLE, {
          updateAvailable: true,
          version: updateInfo?.version,
          currentVersion: app.getVersion(),
        });
      }

      return {
        updateAvailable,
        currentVersion: app.getVersion(),
        version: updateInfo?.version,
      };
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      console.warn('[Coderix] update check failed:', message);
      return {
        updateAvailable: false,
        error: sanitizeErrorMessage(message),
      };
    }
  });

  ipcMain.on(IPC_CHANNELS.APP_QUIT, () => {
    app.quit();
  });

  // Open an http(s) URL in the system default browser — used by the settings
  // screens' "参考文档" links, which must not open in the embedded browser
  // (that panel is hidden while settings is open, so the page would be unseen).
  ipcMain.handle(IPC_CHANNELS.APP_OPEN_EXTERNAL, async (_event, url: string) => {
    if (typeof url !== 'string' || !/^https?:\/\//i.test(url)) {
      return { status: 'error', error: 'invalid-url' };
    }
    await shell.openExternal(url);
    return { status: 'ok' };
  });

  ipcMain.handle('app:homeDir', async () => ({ path: homedir() }));

  // -----------------------------------------------------------------------
  // Push channel registration helpers
  // -----------------------------------------------------------------------

  // ── Per-session stream text/thinking delta coalescing ──────────────────
  // Claude/Anthropic emit `content_block_delta` per token (≈1 CJK character),
  // so a Chinese reply streams as hundreds of one-character deltas. Forwarding
  // each one over IPC makes the renderer redraw character-by-character. We
  // buffer text/thinking deltas per block index and flush on a short time
  // window, so a burst of deltas becomes a single larger delta message — the
  // renderer then sees text in chunks instead of characters, and we avoid N
  // `webContents.send` calls per second. Boundary events (content_block_stop /
  // message_delta / message_stop) and turn end flush immediately so the final
  // chunk is never lost.
  //
  // Coalescing state (buffer, flush timer, stop reason) is keyed by sessionId
  // so two sessions streaming concurrently never interleave their buffered
  // deltas or stop reasons. The Anthropic API carries the turn's stop reason
  // in `message_delta` (the following `message_stop` has no payload); we
  // remember it per-session to forward the *real* reason — not a hardcoded
  // 'end_turn' — when `message_stop` arrives, which is what lets the renderer
  // keep listening across a multi-turn tool loop (stop reason 'tool_use').
  const STREAM_FLUSH_INTERVAL_MS = 80;

  interface StreamContext {
    lastStopReason: string | null;
    buffer: Map<number, { text: string; thinking: string }>;
    flushTimer: ReturnType<typeof setTimeout> | null;
  }

  const streamContexts = new Map<string, StreamContext>();

  function getStreamContext(sessionId: string): StreamContext {
    let ctx = streamContexts.get(sessionId);
    if (!ctx) {
      ctx = { lastStopReason: null, buffer: new Map(), flushTimer: null };
      streamContexts.set(sessionId, ctx);
    }
    return ctx;
  }

  function flushStreamBuffer(sessionId: string): void {
    const ctx = getStreamContext(sessionId);
    if (ctx.flushTimer !== null) {
      clearTimeout(ctx.flushTimer);
      ctx.flushTimer = null;
    }
    if (ctx.buffer.size === 0) return;
    const mw = getMainWindow(windowManager);
    for (const [index, acc] of ctx.buffer) {
      const delta: { text?: string; thinking?: string } = {};
      if (acc.text) delta.text = acc.text;
      if (acc.thinking) delta.thinking = acc.thinking;
      safeSend(mw, IPC_CHANNELS.STREAM_BLOCK_DELTA, {
        index,
        delta,
        sessionId,
      });
    }
    ctx.buffer.clear();
  }

  function scheduleStreamFlush(sessionId: string): void {
    const ctx = getStreamContext(sessionId);
    if (ctx.flushTimer !== null) return;
    ctx.flushTimer = setTimeout(() => flushStreamBuffer(sessionId), STREAM_FLUSH_INTERVAL_MS);
  }

  function discardStreamBuffer(sessionId: string): void {
    const ctx = getStreamContext(sessionId);
    if (ctx.flushTimer !== null) {
      clearTimeout(ctx.flushTimer);
      ctx.flushTimer = null;
    }
    ctx.buffer.clear();
  }

  // Forward StreamEvent to the correct push channel
  function forwardStreamEvent(mainWindow: BrowserWindow, event: StreamEvent, sessionId: string): void {
    const ctx = getStreamContext(sessionId);
    switch (event.type) {
      case 'content_block_start':
        safeSend(mainWindow, IPC_CHANNELS.STREAM_BLOCK_START, {
          index: event.index,
          content_block: event.content_block,
          sessionId,
        });
        break;
      case 'content_block_delta': {
        const delta = event.delta as {
          text?: string;
          thinking?: string;
          partial_json?: string;
        };
        // Text/thinking deltas are buffered and coalesced; tool input JSON
        // deltas (partial_json) still forward immediately so tool cards update
        // in real time.
        if (delta.text !== undefined || delta.thinking !== undefined) {
          const acc = ctx.buffer.get(event.index) ?? { text: '', thinking: '' };
          if (delta.text !== undefined) acc.text += delta.text;
          if (delta.thinking !== undefined) acc.thinking += delta.thinking;
          ctx.buffer.set(event.index, acc);
          scheduleStreamFlush(sessionId);
          break;
        }
        safeSend(mainWindow, IPC_CHANNELS.STREAM_BLOCK_DELTA, {
          index: event.index,
          delta: event.delta,
          sessionId,
        });
        break;
      }
      case 'content_block_stop':
        // Flush this block's buffered deltas before the stop so the renderer
        // sees the full text chunk before the block is marked done.
        flushStreamBuffer(sessionId);
        safeSend(mainWindow, IPC_CHANNELS.STREAM_BLOCK_STOP, {
          index: event.index,
          sessionId,
        });
        break;
      case 'message_start':
        // Message start — could be used to reset UI state
        break;
      case 'request_start': {
        // The request is out but nothing has come back yet. Both engines emit
        // this (the in-process loop directly, the SDK via `system/status`), so
        // the renderer can tell "waiting on the model" from "stalled".
        safeSend(mainWindow, IPC_CHANNELS.STREAM_PHASE, {
          phase: 'requesting',
          sessionId,
        });
        break;
      }
      case 'message_delta': {
        // Message delta — forward as delta event, and remember the turn's
        // stop reason so `message_stop` can be forwarded with the real value.
        flushStreamBuffer(sessionId);
        const delta = event.delta as { stop_reason?: string | null };
        if (delta.stop_reason) ctx.lastStopReason = delta.stop_reason;
        safeSend(mainWindow, IPC_CHANNELS.STREAM_BLOCK_DELTA, {
          index: -1,
          delta: event.delta,
          sessionId,
        });
        break;
      }
      case 'message_stop': {
        // Flush any still-buffered text/thinking deltas before signalling done,
        // otherwise the turn's last chunk would be dropped by the renderer.
        flushStreamBuffer(sessionId);
        // The Coderix engine attaches the AssistantMessage (with its camelCase
        // `stopReason`) to `message_stop`; the Claude Code SDK's raw
        // `message_stop` carries no payload, so fall back to the reason
        // captured from the preceding `message_delta`.
        const message = (event as {
          message?: { stopReason?: string; stop_reason?: string };
        }).message;
        safeSend(mainWindow, IPC_CHANNELS.STREAM_DONE, {
          stopReason:
            message?.stopReason ?? message?.stop_reason ?? ctx.lastStopReason ?? 'end_turn',
          sessionId,
        });
        ctx.lastStopReason = null;
        break;
      }
      default:
        break;
    }
  }

  /**
   * Normalize a Claude Code SDK content block into the core `ContentBlock`
   * shape persisted by the session store. Only the block types the renderer
   * renders (text / thinking / tool_use / tool_result) are kept; everything
   * else (server_tool_use, web_search, redacted_thinking, …) is dropped.
   */
  function normalizeClaudeBlock(block: unknown): ContentBlock | null {
    if (!block || typeof block !== 'object') return null;
    const b = block as {
      type?: string;
      text?: string;
      thinking?: string;
      signature?: string;
      id?: string;
      name?: string;
      input?: Record<string, unknown>;
      tool_use_id?: string;
      content?: unknown;
      is_error?: boolean;
    };

    switch (b.type) {
      case 'text':
        return { type: 'text', text: b.text ?? '' };
      case 'thinking':
        return { type: 'thinking', thinking: b.thinking ?? '', signature: b.signature };
      case 'tool_use':
        return { type: 'tool_use', id: b.id, name: b.name, input: b.input ?? {} };
      case 'tool_result': {
        // The renderer renders tool results as plain text — flatten structured
        // content into a single string so reloads render consistently.
        let content = '';
        if (typeof b.content === 'string') {
          content = b.content;
        } else if (Array.isArray(b.content)) {
          content = b.content
            .map((c) => (typeof c === 'string' ? c : ((c as { text?: string })?.text ?? '')))
            .join('\n');
        }
        return { type: 'tool_result', tool_use_id: b.tool_use_id, content, is_error: b.is_error };
      }
      default:
        return null;
    }
  }

  /**
   * Accumulate a Claude Code stream event into the in-progress content blocks,
   * mirroring the renderer's `onStreamBlock` accumulation so the persisted
   * transcript matches what the user sees live. Tool input streams as
   * `input_json_delta` fragments and is reassembled on `content_block_stop`.
   */
  function accumulateClaudeStreamEvent(
    event: StreamEvent,
    blocks: ContentBlock[],
    indexByStreamIndex: Map<number, number>,
    rawInputByStreamIndex: Map<number, string>,
  ): void {
    if (event.type === 'content_block_start') {
      const block = normalizeClaudeBlock(event.content_block);
      if (!block) return;
      block.startedAt = Date.now();
      indexByStreamIndex.set(event.index, blocks.length);
      blocks.push(block);
      if (block.type === 'tool_use') {
        rawInputByStreamIndex.set(event.index, '');
      }
    } else if (event.type === 'content_block_delta') {
      const idx = indexByStreamIndex.get(event.index);
      if (idx === undefined) return;
      const block = blocks[idx]!;
      const delta = event.delta as { text?: string; thinking?: string; partial_json?: string };
      if (delta.text !== undefined) {
        block.text = (block.text ?? '') + delta.text;
      } else if (delta.thinking !== undefined) {
        block.thinking = (block.thinking ?? '') + delta.thinking;
      } else if (delta.partial_json !== undefined) {
        rawInputByStreamIndex.set(
          event.index,
          (rawInputByStreamIndex.get(event.index) ?? '') + delta.partial_json,
        );
      }
    } else if (event.type === 'content_block_stop') {
      const idx = indexByStreamIndex.get(event.index);
      if (idx === undefined) return;
      const block = blocks[idx]!;
      block.endedAt = Date.now();
      if (block.type === 'tool_use') {
        const raw = rawInputByStreamIndex.get(event.index) ?? '';
        if (raw.trim()) {
          try {
            block.input = JSON.parse(raw) as Record<string, unknown>;
          } catch { /* keep the (empty) input as-is */ }
        }
        rawInputByStreamIndex.delete(event.index);
      }
      indexByStreamIndex.delete(event.index);
    }
  }

  // -----------------------------------------------------------------------
  // Cleanup handler
  // -----------------------------------------------------------------------

  // -----------------------------------------------------------------------
  // Sub-agent transcript loading
  // -----------------------------------------------------------------------

  // Load a sub-agent's full conversation transcript from disk (JSONL) so the
  // renderer's side pane can render the complete sub-agent turn timeline, not
  // just the compressed result string.
  ipcMain.handle(
    IPC_CHANNELS.AGENT_TRANSCRIPT,
    async (_event, payload: { agentId: string; sessionId: string }) => {
      const agentId = payload?.agentId;
      const parentSessionId = payload?.sessionId;
      if (!agentId || !parentSessionId) return null;
      // Coderix engine path — per-agent JSONL under the session dir.
      try {
        const transcript = await getAgentTranscript(agentId, sessionDir(parentSessionId));
        if (transcript) return transcript;
      } catch {
        /* fall through to claude-code */
      }
      // Claude Code engine path — sub-agent transcript under the CLI's session.
      const claudeSessionId = getClaudeSessionId(parentSessionId);
      if (claudeSessionId) {
        const transcript = await loadClaudeSubagentTranscript(claudeSessionId, agentId);
        if (transcript) return transcript;
      }
      return null;
    },
  );

  // -----------------------------------------------------------------------
  // Sub-agent lifecycle forwarding
  // -----------------------------------------------------------------------

  // Forward agent_register / agent_update / agent_remove from the shared
  // EventBus to the renderer so it can render live sub-agent status in the
  // side pane, and background_task_* so the status bar can show a background
  // task that outlives the turn.
  const unsubAgentEvents = config.eventBus
    ? config.eventBus.toolRequests.subscribe({
        next(req: ToolRequestEvent) {
          if (req.type === 'background_task_update' || req.type === 'background_task_remove') {
            const sid = req.sessionId;
            if (!sid) return;
            if (req.type === 'background_task_remove') {
              taskEnded(sid, req.taskId);
              return;
            }
            const task = req.task as { status?: string; type?: string; description?: string };
            if (task.status === 'running') {
              taskStarted(sid, {
                id: req.taskId,
                type: task.type,
                description: task.description,
                startedAt: Date.now(),
              });
            } else {
              taskEnded(sid, req.taskId);
            }
            return;
          }
          if (
            req.type !== 'agent_register' &&
            req.type !== 'agent_update' &&
            req.type !== 'agent_remove'
          ) {
            return;
          }
          // Canonicalize: the renderer correlates sub-agents with the spawning
          // Agent/Task tool_use id, so re-key the event by `toolUseId`.
          safeSend(
            getMainWindow(windowManager),
            IPC_CHANNELS.AGENT_UPDATE,
            normalizeSubAgentEvent({
              type: req.type,
              agentId: req.agentId,
              agent:
                req.type === 'agent_remove'
                  ? undefined
                  : sanitizeSubAgent(req.agent as unknown as SubAgentRecord),
            }),
          );
        },
        error() {},
      })
    : null;

  // Forward title updates from the engine's EventBus. Provider refinement is
  // asynchronous and may finish after the turn's generator is exhausted, so
  // the event bus (not the stream) is the reliable push channel.
  const unsubTitleEvents = config.eventBus
    ? config.eventBus.engineEvents.subscribe({
        next(event) {
          if (event.type !== 'title') return;
          const data = event.data as { sessionId?: unknown; title?: unknown; source?: unknown } | undefined;
          if (typeof data?.sessionId !== 'string' || typeof data.title !== 'string') return;
          safeSend(getMainWindow(windowManager), IPC_CHANNELS.SESSION_TITLE_UPDATED, {
            sessionId: data.sessionId,
            title: data.title,
            source: data.source,
          });
        },
        error() {},
      })
    : null;

  // -----------------------------------------------------------------------
  // Public API
  // -----------------------------------------------------------------------

  return {
    get engine() {
      return activeEngine;
    },

    setEngine(engine: AgentEngine): void {
      activeEngine = engine;
      console.log('[Coderix] Agent engine set to:', engine);
    },

    async initEngine(config: EngineBootstrapConfig): Promise<void> {
      // sessionManager is already set from IpcBridgeConfig; only update on explicit override
      if (config.sessionManager) {
        sessionManager = config.sessionManager;
      }
      if (config.cwd) {
        currentWorkDir = resolve(config.cwd);
      }
      if (config.model) {
        currentModel = config.model;
      }

      if (!sessionManager) {
        throw new Error('SessionManager not initialized');
      }

      // Point the in-process engine's skill registry at the same roots the
      // picker lists (bundled coderix skills + Claude Code user skills +
      // custom dirs) so a selected skill actually resolves for this engine.
      setSkillRegistry(new SkillRegistry(coderixSkillDirs()));

      // Invalidate any previously-built per-session engines so the next submit
      // for a session rebuilds with the new shared registry / model / cwd. A
      // live stream is unaffected — its generator already holds its engine, and
      // the engine persists its own messages through its per-session manager.
      engineBySession.clear();
    },

    // Ends every in-flight turn and lands the transcripts. `destroy()` is the
    // synchronous teardown that runs afterwards; this is the part that must be
    // awaited, because it waits on the engine and the on-disk writes.
    async shutdown(): Promise<void> {
      // 1. Stop the turns. Aborting the bridge controller unwinds the renderer
      // stream; interrupting the engine ends the model call / tool loop it owns
      // so the generator returns instead of being orphaned mid-step.
      for (const controller of abortControllers.values()) {
        controller.abort();
      }
      for (const engine of engineBySession.values()) {
        try {
          engine.interrupt();
        } catch {
          /* best-effort — a broken engine must not block shutdown */
        }
      }
      // Let the aborted generators settle so no write is queued behind us.
      await new Promise((resolve) => setTimeout(resolve, 0));

      // 2. Land the transcripts. Skipping this is what truncated the final turn
      // of a conversation that was still streaming when the window closed.
      try {
        await sessionManager?.flush();
      } catch (err) {
        console.error('[IpcBridge] Failed to flush sessions on shutdown:', err);
      }
    },

    destroy(): void {
      // Hand the conversations back before anything else. This runs even when
      // `shutdown()` timed out, so a stalled engine can never leave this run's
      // sessions leased to a pid the next launch will see as a live writer
      // (which is what made every message fork a copy of the conversation).
      try {
        const released = releaseAllProcessLeases(SESSIONS_DIR);
        if (released > 0) {
          console.log(`[IpcBridge] Released ${released} session lease(s)`);
        }
      } catch (err) {
        console.error('[IpcBridge] Failed to release session leases:', err);
      }
      unsubAgentEvents?.();
      unsubTitleEvents?.();
      ipcMain.removeHandler(IPC_CHANNELS.AGENT_TRANSCRIPT);
      for (const controller of abortControllers.values()) {
        controller.abort();
      }
      abortControllers.clear();
      engineBySession.clear();
      ipcMain.removeHandler(IPC_CHANNELS.QUERY_SUBMIT);
      ipcMain.removeHandler(IPC_CHANNELS.QUERY_INTERRUPT);
      ipcMain.removeHandler(IPC_CHANNELS.SESSION_LIST);
      ipcMain.removeHandler(IPC_CHANNELS.SESSION_GET);
      ipcMain.removeHandler(IPC_CHANNELS.SESSION_LOAD);
      ipcMain.removeHandler(IPC_CHANNELS.SESSION_HISTORY);
      ipcMain.removeHandler(IPC_CHANNELS.SESSION_CLAIM);
      ipcMain.removeHandler(IPC_CHANNELS.SESSION_FORK);
      ipcMain.removeHandler(IPC_CHANNELS.SESSION_DELETE);
      ipcMain.removeHandler(IPC_CHANNELS.SESSION_SET_MODEL);
      ipcMain.removeHandler(IPC_CHANNELS.SESSION_SET_CWD);
      ipcMain.removeHandler(IPC_CHANNELS.PERMISSION_APPROVE);
      ipcMain.removeHandler(IPC_CHANNELS.PERMISSION_APPROVE_SESSION);
      ipcMain.removeHandler(IPC_CHANNELS.PERMISSION_APPROVE_ALWAYS);
      ipcMain.removeHandler(IPC_CHANNELS.PERMISSION_DENY);
      ipcMain.removeHandler(IPC_CHANNELS.PERMISSION_SET_MODE);
      ipcMain.removeHandler(IPC_CHANNELS.FS_READ_FILE);
      ipcMain.removeHandler(IPC_CHANNELS.FS_WRITE_FILE);
      ipcMain.removeHandler(IPC_CHANNELS.FS_LIST_DIR);
      ipcMain.removeHandler(IPC_CHANNELS.FS_WATCH);
      ipcMain.removeHandler(IPC_CHANNELS.FS_SEARCH);
      ipcMain.removeHandler(IPC_CHANNELS.TERMINAL_CREATE);
      ipcMain.removeHandler(IPC_CHANNELS.CONFIG_GET);
      ipcMain.removeHandler(IPC_CHANNELS.CONFIG_SET);
      ipcMain.removeHandler(IPC_CHANNELS.CONFIG_GET_MODEL_LIST);
      ipcMain.removeHandler(IPC_CHANNELS.CONFIG_TEST_CONNECTION);
      ipcMain.removeHandler(IPC_CHANNELS.CLAUDE_CODE_RUNTIME_STATUS);
      ipcMain.removeHandler(IPC_CHANNELS.CLAUDE_CODE_RUNTIME_INSTALL);
      ipcMain.removeHandler(IPC_CHANNELS.APP_VERSION);
      ipcMain.removeHandler(IPC_CHANNELS.APP_CHECK_UPDATE);
      ipcMain.removeHandler(IPC_CHANNELS.APP_OPEN_EXTERNAL);
      ipcMain.removeHandler('project:get');
      ipcMain.removeHandler('project:list');
      ipcMain.removeHandler('project:set');
      ipcMain.removeHandler('project:exists');
      ipcMain.removeHandler('project:create');
      ipcMain.removeHandler('project:select');
      ipcMain.removeHandler('project:pick');
      ipcMain.removeHandler('project:remove');
      ipcMain.removeHandler('app:homeDir');
      ipcMain.removeHandler('defaultWorkspace:get');
      ipcMain.removeHandler('defaultWorkspace:set');
      ipcMain.removeHandler('defaultWorkspace:select');
    },
  };
}

// ---------------------------------------------------------------------------
// Git helper — find repo root
// ---------------------------------------------------------------------------

function findGitRoot(startDir: string): string {
  let current = resolve(startDir);
  const { join, dirname } = require('node:path') as typeof import('node:path');
  while (!require('node:fs').existsSync(join(current, '.git')) && current !== dirname(current)) {
    current = dirname(current);
  }
  if (!require('node:fs').existsSync(join(current, '.git'))) {
    throw new Error('Not in a git repository');
  }
  return current;
}

// ---------------------------------------------------------------------------
// Error message sanitization — strip HTML, friendlier messages
// ---------------------------------------------------------------------------

/** Codes the renderer's turn-outcome line understands as a specific ending. */
function classifyTurnErrorCode(code: string | undefined, message: string | undefined): string {
  if (code === 'INTERRUPTED' || code === 'IDLE_TIMEOUT' || code === 'TURN_INCOMPLETE') {
    return code;
  }
  // A specific code the engine chose (MAX_TURNS, BUDGET, HOOK_STOP, …) already
  // says why the turn ended; leave it alone.
  if (code && code !== 'API_ERROR' && code !== 'UNKNOWN') return code;
  // Otherwise the in-process engine reported a dead endpoint as API_ERROR and
  // the adapter's timeout text is the only evidence. Promote it to the timeout
  // ending the user actually saw, rather than a generic failure.
  const text = (message ?? '').toLowerCase();
  if (text.includes('timed out') || text.includes('timeout')) return 'IDLE_TIMEOUT';
  return code ?? 'UNKNOWN';
}

function sanitizeErrorMessage(raw: string): string {
  // Strip HTML tags (some APIs return HTML error pages)
  const stripped = raw.replace(/<[^>]*>/g, '').replace(/&[^;]+;/g, '').trim();

  // Common API errors → user-friendly messages
  if (raw.includes('401') || raw.includes('Unauthorized'))
    return '❌ API Key 无效或未配置，请在设置中填入正确的 API Key。';
  if (raw.includes('403') || raw.includes('Forbidden'))
    return '❌ API 访问被拒绝（403），请检查 API Key 权限。';
  if (raw.includes('429') || raw.includes('Too Many Requests'))
    return '⏳ API 请求频率过高（429），请稍后重试。';
  if (raw.includes('ENOTFOUND') || raw.includes('ECONNREFUSED') || raw.includes('getaddrinfo'))
    return '🔌 无法连接到 API 服务器，请检查 Base URL 和网络连接。';
  if (raw.includes('timeout') || raw.includes('ETIMEDOUT'))
    return '⏰ API 请求超时，请检查网络或稍后重试。';
  // A degraded model can end the turn properly while emitting nothing at all.
  // The raw message names the finish reason and token count, which reads as
  // jargon; say what it means and what to do about it.
  if (raw.includes('empty response'))
    return '⚠️ 模型返回了空响应（没有输出任何内容就结束了本轮）。这通常是模型服务侧的临时问题，可以重试；如果反复出现，请换用其他模型。';

  // Truncate long raw messages
  if (stripped.length > 300) return stripped.slice(0, 300) + '...';
  return stripped || '未知错误，请检查 API 配置。';
}

// ---------------------------------------------------------------------------
// Model provider resolution — map "provider/model" or a bare model name to its
// provider slug. Older sessions persist bare names (e.g. "Atria-Dawn-Preview"
// without the "astria/" prefix); resolve those via model_list so a
// cross-provider switch is still detected and its thinking blocks stripped.
// ---------------------------------------------------------------------------

function modelProviderOf(model: string): string | undefined {
  if (!model || model === 'unknown') return undefined;
  const idx = model.indexOf('/');
  if (idx > 0) return model.slice(0, idx).toLowerCase();
  const resolved = resolveModelByName(model);
  return resolved?.provider?.toLowerCase();
}

// ---------------------------------------------------------------------------
// Path sanitization — prevent directory traversal attacks
// ---------------------------------------------------------------------------

function resolveProjectPath(userPath: string, projectRoot: string): string {
  const root = resolve(projectRoot);
  const candidate = isAbsolute(userPath) ? resolve(userPath) : resolve(root, userPath || '.');
  const rel = relative(root, candidate);
  if (rel.startsWith('..') || isAbsolute(rel)) {
    throw new Error(`Path traversal not allowed: ${userPath}`);
  }
  return candidate;
}

// ---------------------------------------------------------------------------
// Project file search (name + content)
// ---------------------------------------------------------------------------

const SEARCH_SKIP_DIRS = new Set([
  'node_modules', '.git', 'dist', 'build', 'out', '.next', '.nuxt',
  '.cache', 'coverage', 'target', '.coderix', '.idea', '.vscode',
]);

const SEARCH_SKIP_EXT = new Set([
  'png', 'jpg', 'jpeg', 'gif', 'webp', 'ico', 'bmp', 'tiff', 'avif',
  'pdf', 'zip', 'gz', 'tgz', 'tar', '7z', 'rar', 'xz', 'bz2',
  'exe', 'dll', 'so', 'dylib', 'bin', 'o', 'a', 'wasm',
  'woff', 'woff2', 'ttf', 'otf', 'eot',
  'mp3', 'mp4', 'avi', 'mov', 'mkv', 'webm', 'wav', 'flac', 'ogg', 'm4a',
  'db', 'sqlite', 'sqlite3', 'lock', 'jar',
]);

const SEARCH_MAX_RESULTS = 200;
const SEARCH_MAX_FILE_BYTES = 256 * 1024; // skip content search beyond this size
const SEARCH_MAX_CONTENT_SCANS = 1000;    // bound total files read for content

interface FileSearchMatch {
  path: string;
  name: string;
  type: 'file' | 'directory';
  matched: 'name' | 'content';
  line?: string;
}

/**
 * Recursively search the active project for `query`, matching file/directory
 * names (case-insensitive substring) and, for likely-text files, their content.
 * Bounded by result count, per-file size, and total content scans so a huge
 * repo can't freeze the main process.
 */
async function searchProjectFiles(query: string, root: string): Promise<{ matches: FileSearchMatch[] }> {
  const q = String(query ?? '').trim().toLowerCase();
  if (!q) return { matches: [] };

  const matches: FileSearchMatch[] = [];
  let contentScans = 0;
  const rootAbs = resolve(root);

  async function walk(dirAbs: string, relPrefix: string): Promise<void> {
    if (matches.length >= SEARCH_MAX_RESULTS) return;
    let entries;
    try {
      entries = await readdir(dirAbs, { withFileTypes: true });
    } catch {
      return; // unreadable directory — skip
    }
    for (const entry of entries) {
      if (matches.length >= SEARCH_MAX_RESULTS) return;
      const name = entry.name;
      const rel = relPrefix ? `${relPrefix}/${name}` : name;
      const abs = join(dirAbs, name);

      if (entry.isDirectory()) {
        if (SEARCH_SKIP_DIRS.has(name) || name.startsWith('.')) continue;
        if (name.toLowerCase().includes(q)) {
          matches.push({ path: rel, name, type: 'directory', matched: 'name' });
        }
        await walk(abs, rel);
      } else if (entry.isFile()) {
        if (name.toLowerCase().includes(q)) {
          matches.push({ path: rel, name, type: 'file', matched: 'name' });
          continue;
        }
        if (contentScans >= SEARCH_MAX_CONTENT_SCANS) continue;
        const ext = name.includes('.') ? name.split('.').pop()!.toLowerCase() : '';
        if (SEARCH_SKIP_EXT.has(ext)) continue;
        try {
          const st = await stat(abs);
          if (st.size > SEARCH_MAX_FILE_BYTES) continue;
          contentScans++;
          const content = await readFile(abs, 'utf-8');
          const idx = content.toLowerCase().indexOf(q);
          if (idx >= 0) {
            matches.push({ path: rel, name, type: 'file', matched: 'content', line: previewMatchLine(content, idx) });
          }
        } catch {
          // binary / unreadable — ignore
        }
      }
    }
  }

  await walk(rootAbs, '');
  return { matches };
}

/** Extract the (trimmed, truncated) line containing the match at `idx`. */
function previewMatchLine(content: string, idx: number): string {
  const start = content.lastIndexOf('\n', idx) + 1;
  const end = content.indexOf('\n', idx);
  const line = content.slice(start, end === -1 ? undefined : end).trim();
  return line.length > 120 ? `${line.slice(0, 120)}…` : line;
}

// ---------------------------------------------------------------------------
// Default workspace — base directory
// ---------------------------------------------------------------------------

/** The persisted (or platform-default) base directory, created if missing. */
export function getDefaultWorkspaceDir(): string {
  const base = resolveDefaultWorkspaceDir();
  if (!existsSync(base)) mkdirSync(base, { recursive: true });
  return base;
}

/** Persist a new default workspace base dir (mkdir -p + tilde expansion). */
export function setDefaultWorkspaceDir(path: string): string {
  const trimmed = path.trim();
  const dir = trimmed ? trimmed.replace(/^~/, homedir()) : platformDefaultWorkspaceDir();
  if (!existsSync(dir)) mkdirSync(dir, { recursive: true });
  const settings = loadSettings();
  settings.default_workspace_dir = dir;
  saveSettings(settings);
  return dir;
}

/**
 * True when `cwd` is the default workspace base dir — i.e. the user has not
 * chosen an explicit project directory.
 */
export function isDefaultWorkspaceContext(cwd: string): boolean {
  return resolve(cwd) === resolve(getDefaultWorkspaceDir());
}

// Recent project (workspace) history — persisted to ~/.coderix/recent_projects.json
// ---------------------------------------------------------------------------

const RECENT_PROJECTS_FILE = join(homedir(), '.coderix', 'recent_projects.json');
const MAX_RECENT_PROJECTS = 10;

function readRecentProjects(): string[] {
  try {
    if (!existsSync(RECENT_PROJECTS_FILE)) return [];
    const parsed = JSON.parse(readFileSync(RECENT_PROJECTS_FILE, 'utf-8')) as unknown;
    if (Array.isArray(parsed)) {
      return parsed.filter((p): p is string => typeof p === 'string');
    }
    return [];
  } catch {
    return [];
  }
}

function writeRecentProjects(paths: string[]): void {
  try {
    const dir = join(homedir(), '.coderix');
    if (!existsSync(dir)) mkdirSync(dir, { recursive: true });
    writeFileSync(RECENT_PROJECTS_FILE, JSON.stringify(paths, null, 2), 'utf-8');
  } catch {
    // Best-effort persistence — history loss is acceptable.
  }
}

/** Move `path` to the front of the recent list and return the updated list. */
function rememberProject(path: string): string[] {
  const next = [path, ...readRecentProjects().filter((p) => p !== path)].slice(0, MAX_RECENT_PROJECTS);
  writeRecentProjects(next);
  return next;
}

/** Remove `path` from the recent list and return the updated list. */
function forgetProject(path: string): string[] {
  const next = readRecentProjects().filter((p) => p !== path);
  writeRecentProjects(next);
  return next;
}

/**
 * The most recent workspace that should be restored on app startup.
 *
 * `recent_projects.json` is the persistence source, but it accumulates noise —
 * the app's own launch directory (`process.cwd()`, e.g. `packages/coderix-desktop`
 * in dev), the filesystem root, entries that no longer exist. Skip those and
 * return the newest real directory. Projects live anywhere on disk, so
 * restricting the result to the default-workspace base would reopen that base
 * on every restart instead of the project the user was actually in.
 */
export function getLastWorkspace(): string | undefined {
  const launchDir = resolve(process.cwd());
  for (const p of readRecentProjects()) {
    if (!p) continue;
    const dir = resolve(p);
    if (dir === launchDir) continue;
    if (dirname(dir) === dir) continue; // filesystem root
    try {
      if (!statSync(dir).isDirectory()) continue;
    } catch {
      continue;
    }
    return dir;
  }
  return undefined;
}


