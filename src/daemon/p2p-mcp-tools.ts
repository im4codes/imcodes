import { readFile, realpath } from 'node:fs/promises';
import { isAbsolute, resolve, sep } from 'node:path';
import { z } from 'zod';
import type { McpServer, RegisteredTool } from '@modelcontextprotocol/sdk/server/mcp.js';
import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js';
import type { McpRuntimeCaller } from './memory-mcp-caller.js';
import { HookAuthorityUnavailableError } from './hook-port.js';
import { HookRateLimitError } from './shared-machine-authority.js';
import { DAEMON_MEMORY_WORKER_STALE_RUNTIME_ERROR } from './memory-mcp-error-codes.js';
import { HOOK_SESSION_CREDENTIAL_ERROR } from '../../shared/hook-session-credential.js';
import { MCP_ERROR_REASONS } from '../../shared/memory-mcp-errors.js';
import { isP2pBrainSessionName, isP2pMemberEligibleSession } from '../../shared/p2p-modes.js';
import { P2P_TERMINAL_RUN_STATUSES } from '../../shared/p2p-status.js';
import { resolveEffectiveProjectName } from '../../shared/session-scope.js';
import {
  P2P_MCP_LIMITS,
  P2P_MCP_TOOL_NAME_LIST,
  P2P_MCP_TOOLS,
  isValidP2pMcpMode,
  type P2pMcpToolName,
} from '../../shared/p2p-mcp-tools.js';
import { listSessions, type SessionRecord } from '../store/session-store.js';
import { getActiveServerLink } from './active-server-link.js';
import type { ServerLink } from './server-link.js';
import {
  cancelP2pRun,
  getP2pRunOrRecent,
  isSubSessionInP2pDomain,
  listP2pRuns,
  listP2pRunsWithRecent,
  resolveP2pSessionDomain,
  startP2pRun,
  type P2pRun,
  type P2pTarget,
  type StartP2pRunOptions,
} from './p2p-orchestrator.js';
import { getTaskPairStore } from './task-pairs/store.js';

type ToolResult = Record<string, unknown>;
type ToolHandler = (input?: unknown) => Promise<ToolResult>;

const NON_DISCUSSABLE_AGENT_TYPES = new Set(['shell', 'script']);

export interface P2pMcpToolDeps {
  isProjectBrain?: (caller: McpRuntimeCaller) => boolean;
  participantTurnRequired?: () => Promise<boolean>;
  listSessions?: () => SessionRecord[];
  getServerLink?: () => ServerLink | null;
  startRun?: (opts: StartP2pRunOptions) => Promise<P2pRun>;
  getRun?: (runId: string) => P2pRun | undefined;
  listRuns?: () => P2pRun[];
  cancelRun?: (runId: string, serverLink: ServerLink | null, options?: { source?: string; reason?: string; requestedBySession?: string | null; activeOnly?: boolean }) => Promise<boolean>;
  isOpenPairParticipant?: (sessionName: string) => boolean;
  /** Production stdio seam: execute p2p_* inside the main daemon so activeRuns and ServerLink stay authoritative. */
  invokeDaemonTool?: (name: P2pMcpToolName, input?: unknown) => Promise<Record<string, unknown>> | Record<string, unknown>;
}

const targetInputSchema = z.strictObject({
  sessionName: z.string().trim().min(1),
  mode: z.string().trim().min(1).max(64).optional(),
});

const schemas: Record<P2pMcpToolName, z.ZodTypeAny> = {
  [P2P_MCP_TOOLS.START]: z.strictObject({
    userText: z.string().trim().min(1).max(P2P_MCP_LIMITS.MAX_USER_TEXT_CHARS)
      .describe('Topic, audit scope, or design request for the Team discussion.'),
    mode: z.string().trim().min(1).max(64).optional()
      .describe('Mode (audit, review, plan, discuss, brainstorm, or combo like audit>plan). Default: audit.'),
    rounds: z.number().int().min(1).max(P2P_MCP_LIMITS.MAX_ROUNDS).optional()
      .describe('Discussion/audit cycle count (1..5, default 1).'),
    targets: z.array(targetInputSchema).min(1).max(P2P_MCP_LIMITS.MAX_TARGETS).optional()
      .describe('Explicit same-project participant sub-sessions. Omit to auto-select idle sub-sessions.'),
    contextSummary: z.string().max(P2P_MCP_LIMITS.MAX_CONTEXT_SUMMARY_CHARS).optional()
      .describe('Optional summary (e.g. merged commits or prior findings) seeded into discussion context.'),
    priorDiscussionFile: z.string().trim().min(1).max(P2P_MCP_LIMITS.MAX_PRIOR_FILE_CHARS).optional()
      .describe('Optional path inside caller project to a prior discussion markdown file.'),
    locale: z.string().trim().min(1).max(16).optional(),
  }),
  [P2P_MCP_TOOLS.STATUS]: z.strictObject({
    runId: z.string().trim().min(1),
  }),
  [P2P_MCP_TOOLS.LIST]: z.strictObject({
    limit: z.number().int().min(1).max(P2P_MCP_LIMITS.MAX_LIST_LIMIT).optional(),
  }),
  [P2P_MCP_TOOLS.CANCEL]: z.strictObject({
    runId: z.string().trim().min(1),
  }),
};

function result(value: ToolResult): CallToolResult {
  return {
    structuredContent: value,
    content: [{ type: 'text', text: JSON.stringify(value) }],
    isError: value.status === 'error',
  };
}

function error(message: string, reason: string = MCP_ERROR_REASONS.VALIDATION_FAILED): ToolResult {
  return { status: 'error', reason, message };
}

function classifyDaemonRpcError(err: unknown): {
  kind: 'legacy_404' | 'unreachable_or_timeout' | 'auth_refusal' | 'other';
  message: string;
} {
  const message = err instanceof Error ? err.message : String(err);
  const statusCode = (err as { statusCode?: unknown } | null)?.statusCode;
  const errCode = (err as { code?: unknown } | null)?.code;
  if (statusCode === 404 || /\bstatus 404\b/i.test(message)) {
    return { kind: 'legacy_404', message };
  }
  if (
    statusCode === 401
    || statusCode === 403
    || statusCode === 409
    || statusCode === 429
    || err instanceof HookRateLimitError
    || message === DAEMON_MEMORY_WORKER_STALE_RUNTIME_ERROR
    || message.startsWith(HOOK_SESSION_CREDENTIAL_ERROR)
    || message === 'daemon_p2p_identity_unavailable'
    || /forbidden|unauthorized|invalid caller|scope_forbidden/i.test(message)
  ) {
    return { kind: 'auth_refusal', message };
  }
  if (
    err instanceof HookAuthorityUnavailableError
    || (err instanceof Error && err.name === 'HookAuthorityUnavailableError')
    || (typeof errCode === 'string' && ['ECONNREFUSED', 'ECONNRESET', 'ETIMEDOUT', 'EPIPE', 'ENOTFOUND', 'EHOSTUNREACH'].includes(errCode))
    || /timed out|ECONNREFUSED|ECONNRESET|ETIMEDOUT|socket hang up|hook server is unavailable|hook authority/i.test(message)
  ) {
    return { kind: 'unreachable_or_timeout', message };
  }
  return { kind: 'other', message };
}

function resolveCallerProject(
  caller: McpRuntimeCaller,
  sessions: readonly SessionRecord[],
): string | null {
  const sessionName = caller.sessionName?.trim();
  if (!sessionName) return null;
  const record = sessions.find((s) => s.name === sessionName);
  const project = record
    ? (resolveEffectiveProjectName(record, sessions) ?? record.projectName)
    : caller.projectName?.trim();
  return project?.trim() || null;
}

function resolveRunProject(
  run: Pick<P2pRun, 'initiatorSession' | 'mainSession' | 'projectName'>,
  sessions: readonly SessionRecord[],
): string | null {
  if (run.projectName?.trim()) return run.projectName.trim();
  const initiatorRecord = sessions.find((s) => s.name === run.initiatorSession);
  if (initiatorRecord) {
    return resolveEffectiveProjectName(initiatorRecord, sessions) ?? initiatorRecord.projectName ?? null;
  }
  if (run.mainSession.startsWith('deck_') && run.mainSession.length > 'deck_'.length) {
    return run.mainSession.slice('deck_'.length);
  }
  return null;
}

function isRunInCallerProject(
  run: P2pRun,
  callerProject: string,
  callerSessionName: string,
  sessions: readonly SessionRecord[],
): boolean {
  const runProject = resolveRunProject(run, sessions);
  if (runProject) return runProject === callerProject;
  return run.initiatorSession === callerSessionName;
}

function summarizeRun(run: P2pRun): Record<string, unknown> {
  return {
    id: run.id,
    discussionId: run.discussionId,
    status: run.status,
    runPhase: run.runPhase,
    activePhase: run.activePhase,
    mode: run.mode,
    currentRound: run.currentRound,
    rounds: run.rounds,
    initiatorSession: run.initiatorSession,
    targets: run.allTargets.map((t) => ({ sessionName: t.session, mode: t.mode })),
    discussionFile: run.contextFilePath,
    executionMode: run.executionMode ?? null,
    executionPairTaskIds: run.executionPairTaskIds ?? [],
    error: run.error,
    resultSummary: run.resultSummary ? run.resultSummary.slice(-1500) : null,
    createdAt: run.createdAt,
    updatedAt: run.updatedAt,
    completedAt: run.completedAt,
  };
}

function defaultOpenPairChecker(sessionName: string): boolean {
  try {
    return getTaskPairStore().isParticipantOfOpenPair(sessionName);
  } catch {
    return false;
  }
}

export function createP2pMcpToolHandlers(
  caller: McpRuntimeCaller,
  deps: P2pMcpToolDeps = {},
): Record<P2pMcpToolName, ToolHandler> {
  const readSessions = deps.listSessions ?? listSessions;
  const readServerLink = deps.getServerLink ?? (() => getActiveServerLink() as ServerLink | null);
  const startRun = deps.startRun ?? ((opts) => startP2pRun(opts));
  const getRun = deps.getRun ?? getP2pRunOrRecent;
  const listActiveRuns = deps.listRuns ?? listP2pRuns;
  const listRuns = deps.listRuns ?? listP2pRunsWithRecent;
  const cancelRun = deps.cancelRun ?? ((runId, link, opts) => cancelP2pRun(runId, link, opts));
  const isOpenPairParticipant = deps.isOpenPairParticipant ?? defaultOpenPairChecker;

  const participantTurnForbidden = async (): Promise<boolean> => {
    if (caller.isParticipantTurn) return true;
    if (!deps.participantTurnRequired) return false;
    try {
      return await deps.participantTurnRequired();
    } catch {
      return true;
    }
  };

  const authorizeBrain = async (): Promise<
    | { ok: true; sessionName: string; project: string; sessions: SessionRecord[]; callerRecord?: SessionRecord }
    | { ok: false; result: ToolResult }
  > => {
    if (!caller.sessionName || !caller.projectName || !deps.isProjectBrain?.(caller) || await participantTurnForbidden()) {
      return {
        ok: false,
        result: error('Team P2P MCP tools require the authoritative project Brain session', MCP_ERROR_REASONS.SCOPE_FORBIDDEN),
      };
    }
    const sessions = readSessions();
    const project = resolveCallerProject(caller, sessions);
    if (!project) {
      return { ok: false, result: error('caller project is unavailable', MCP_ERROR_REASONS.SCOPE_FORBIDDEN) };
    }
    const callerRecord = sessions.find((s) => s.name === caller.sessionName);
    return { ok: true, sessionName: caller.sessionName, project, sessions, callerRecord };
  };

  const proxyOrRunLocal = async (
    tool: P2pMcpToolName,
    input: unknown,
    localRun: () => Promise<ToolResult>,
  ): Promise<ToolResult> => {
    const auth = await authorizeBrain();
    if (!auth.ok) return auth.result;
    if (!deps.invokeDaemonTool) return localRun();
    try {
      return await deps.invokeDaemonTool(tool, input);
    } catch (err) {
      const classified = classifyDaemonRpcError(err);
      if (classified.kind === 'auth_refusal') {
        return error(classified.message, MCP_ERROR_REASONS.SCOPE_FORBIDDEN);
      }
      if (classified.kind === 'legacy_404' || classified.kind === 'unreachable_or_timeout') {
        return error(
          `Team P2P daemon control plane unavailable (${classified.message})`,
          MCP_ERROR_REASONS.CONTROL_PLANE_UNAVAILABLE,
        );
      }
      throw err;
    }
  };

  const localStart = async (input: unknown): Promise<ToolResult> => {
    const auth = await authorizeBrain();
    if (!auth.ok) return auth.result;
    const parsed = schemas[P2P_MCP_TOOLS.START].safeParse(input);
    if (!parsed.success) {
      return error(parsed.error.issues.map((i) => i.message).join('; ') || 'invalid p2p_start arguments');
    }
    const args = parsed.data as z.infer<typeof schemas['p2p_start']> & {
      userText: string;
      mode?: string;
      rounds?: number;
      targets?: Array<{ sessionName: string; mode?: string }>;
      contextSummary?: string;
      priorDiscussionFile?: string;
      locale?: string;
    };

    const mode = args.mode?.trim() || P2P_MCP_LIMITS.DEFAULT_MODE;
    if (!isValidP2pMcpMode(mode)) {
      return error(`unsupported P2P mode: ${mode}`);
    }

    const activeExisting = listActiveRuns().find(
      (r) => r.initiatorSession === auth.sessionName && !P2P_TERMINAL_RUN_STATUSES.has(r.status),
    );
    if (activeExisting) {
      return error(`an active Team P2P run already exists (${activeExisting.id}); inspect with p2p_status or cancel with p2p_cancel`);
    }

    const initiatorDomain = resolveP2pSessionDomain(auth.sessionName, auth.sessions);
    const isSameProjectAndDomain = (record: SessionRecord): boolean => {
      const targetProject = resolveEffectiveProjectName(record, auth.sessions) ?? record.projectName;
      if (targetProject !== auth.project) return false;
      return resolveP2pSessionDomain(record.name, auth.sessions) === initiatorDomain;
    };

    let resolvedTargets: P2pTarget[] = [];
    if (args.targets && args.targets.length > 0) {
      const seen = new Set<string>();
      for (const entry of args.targets) {
        const name = entry.sessionName.trim();
        if (seen.has(name)) continue;
        seen.add(name);
        if (name === auth.sessionName) {
          return error(`target ${name} cannot be the initiator Brain session`);
        }
        const targetRecord = auth.sessions.find((s) => s.name === name);
        if (!targetRecord) {
          return error(`target session ${name} not found in caller project`, MCP_ERROR_REASONS.SCOPE_FORBIDDEN);
        }
        if (!isSameProjectAndDomain(targetRecord)) {
          return error(`target session ${name} is outside caller project ${auth.project}`, MCP_ERROR_REASONS.SCOPE_FORBIDDEN);
        }
        if (targetRecord.state === 'stopped' || targetRecord.state === 'error') {
          return error(`target session ${name} is ${targetRecord.state}`);
        }
        if (NON_DISCUSSABLE_AGENT_TYPES.has(targetRecord.agentType ?? '')) {
          return error(`target session ${name} (${targetRecord.agentType}) cannot participate in Team P2P discussions`);
        }
        if (!isP2pMemberEligibleSession(name, { scopeSession: auth.sessionName, role: targetRecord.role }) || isP2pBrainSessionName(name)) {
          return error(`target session ${name} is not eligible as a Team P2P participant`);
        }
        const targetMode = entry.mode?.trim() || mode;
        if (!isValidP2pMcpMode(targetMode)) {
          return error(`unsupported target mode for ${name}: ${targetMode}`);
        }
        resolvedTargets.push({ session: name, mode: targetMode });
      }
    } else {
      const candidates = auth.sessions
        .filter((s) => {
          if (s.name === auth.sessionName) return false;
          if (s.state !== 'idle') return false;
          if (NON_DISCUSSABLE_AGENT_TYPES.has(s.agentType ?? '')) return false;
          if (!isP2pMemberEligibleSession(s.name, { scopeSession: auth.sessionName, role: s.role })) return false;
          if (!isSameProjectAndDomain(s)) return false;
          if (!isSubSessionInP2pDomain(s, auth.sessionName, auth.sessions)) return false;
          return !isOpenPairParticipant(s.name);
        })
        .sort((a, b) => a.name.localeCompare(b.name))
        .slice(0, P2P_MCP_LIMITS.AUTO_TARGET_CAP);

      resolvedTargets = candidates.map((s) => ({ session: s.name, mode }));
      if (resolvedTargets.length === 0) {
        return error(
          `No idle free same-project sub-sessions available in ${auth.project}; create a sub-session or pass explicit targets`,
          MCP_ERROR_REASONS.CONTROL_PLANE_UNAVAILABLE,
        );
      }
    }

    const fileContents: Array<{ path: string; content: string }> = [];
    if (args.contextSummary?.trim()) {
      fileContents.push({
        path: 'context-summary.md',
        content: args.contextSummary.slice(0, P2P_MCP_LIMITS.MAX_CONTEXT_SUMMARY_CHARS),
      });
    }
    if (args.priorDiscussionFile) {
      const projectDir = auth.callerRecord?.projectDir?.trim() || caller.projectRoot?.trim();
      if (!projectDir) {
        return error('caller projectDir is unavailable to resolve priorDiscussionFile');
      }
      const baseDir = resolve(projectDir);
      const resolvedPath = isAbsolute(args.priorDiscussionFile)
        ? resolve(args.priorDiscussionFile)
        : resolve(baseDir, args.priorDiscussionFile);
      if (resolvedPath !== baseDir && !resolvedPath.startsWith(baseDir + sep)) {
        return error('priorDiscussionFile must resolve inside the caller project directory', MCP_ERROR_REASONS.SCOPE_FORBIDDEN);
      }
      try {
        const [realBase, realTarget] = await Promise.all([
          realpath(baseDir).catch(() => baseDir),
          realpath(resolvedPath),
        ]);
        if (realTarget !== realBase && !realTarget.startsWith(realBase + sep)) {
          return error('priorDiscussionFile must resolve inside the caller project directory', MCP_ERROR_REASONS.SCOPE_FORBIDDEN);
        }
        const priorText = await readFile(realTarget, 'utf8');
        fileContents.push({
          path: args.priorDiscussionFile,
          content: priorText.slice(0, P2P_MCP_LIMITS.MAX_CONTEXT_SUMMARY_CHARS),
        });
      } catch (err) {
        return error(`failed to read priorDiscussionFile: ${err instanceof Error ? err.message : String(err)}`);
      }
    }

    try {
      const run = await startRun({
        initiatorSession: auth.sessionName,
        targets: resolvedTargets,
        userText: args.userText,
        ...(args.locale ? { locale: args.locale } : {}),
        fileContents,
        serverLink: readServerLink(),
        rounds: args.rounds ?? 1,
        modeOverride: mode,
        launchOrigin: { kind: 'manual' },
      });
      return {
        status: 'ok',
        runId: run.id,
        discussionId: run.discussionId,
        discussionFile: run.contextFilePath,
        mode: run.mode,
        rounds: run.rounds,
        targets: resolvedTargets.map((t) => ({ sessionName: t.session, mode: t.mode })),
      };
    } catch (err) {
      return error(err instanceof Error ? err.message : String(err), MCP_ERROR_REASONS.CONTROL_PLANE_UNAVAILABLE);
    }
  };

  const localStatus = async (input: unknown): Promise<ToolResult> => {
    const auth = await authorizeBrain();
    if (!auth.ok) return auth.result;
    const parsed = schemas[P2P_MCP_TOOLS.STATUS].safeParse(input);
    if (!parsed.success) {
      return error(parsed.error.issues.map((i) => i.message).join('; ') || 'runId is required');
    }
    const { runId } = parsed.data as { runId: string };
    const run = getRun(runId);
    if (!run) {
      return error(`Team P2P run not found: ${runId}`, MCP_ERROR_REASONS.PROJECTION_UNAVAILABLE);
    }
    if (!isRunInCallerProject(run, auth.project, auth.sessionName, auth.sessions)) {
      return error(`Team P2P run ${runId} is outside caller project ${auth.project}`, MCP_ERROR_REASONS.SCOPE_FORBIDDEN);
    }
    return { status: 'ok', run: summarizeRun(run) };
  };

  const localList = async (input: unknown): Promise<ToolResult> => {
    const auth = await authorizeBrain();
    if (!auth.ok) return auth.result;
    const parsed = schemas[P2P_MCP_TOOLS.LIST].safeParse(input ?? {});
    if (!parsed.success) {
      return error(parsed.error.issues.map((i) => i.message).join('; ') || 'invalid p2p_list arguments');
    }
    const { limit = P2P_MCP_LIMITS.DEFAULT_LIST_LIMIT } = parsed.data as { limit?: number };
    const runs = listRuns()
      .filter((run) => isRunInCallerProject(run, auth.project, auth.sessionName, auth.sessions))
      .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt) || b.createdAt.localeCompare(a.createdAt))
      .slice(0, limit)
      .map(summarizeRun);
    return { status: 'ok', runs };
  };

  const localCancel = async (input: unknown): Promise<ToolResult> => {
    const auth = await authorizeBrain();
    if (!auth.ok) return auth.result;
    const parsed = schemas[P2P_MCP_TOOLS.CANCEL].safeParse(input);
    if (!parsed.success) {
      return error(parsed.error.issues.map((i) => i.message).join('; ') || 'runId is required');
    }
    const { runId } = parsed.data as { runId: string };
    const run = getRun(runId);
    if (!run) {
      return error(`Team P2P run not found: ${runId}`, MCP_ERROR_REASONS.PROJECTION_UNAVAILABLE);
    }
    if (!isRunInCallerProject(run, auth.project, auth.sessionName, auth.sessions)) {
      return error(`Team P2P run ${runId} is outside caller project ${auth.project}`, MCP_ERROR_REASONS.SCOPE_FORBIDDEN);
    }
    if (P2P_TERMINAL_RUN_STATUSES.has(run.status)) {
      return { status: 'ok', runId, cancelled: false };
    }
    const cancelled = await cancelRun(runId, readServerLink(), {
      source: 'mcp_p2p_cancel',
      reason: 'brain_cancelled',
      requestedBySession: auth.sessionName,
      activeOnly: true,
    });
    return { status: 'ok', runId, cancelled };
  };

  return {
    [P2P_MCP_TOOLS.START]: (input) => proxyOrRunLocal(P2P_MCP_TOOLS.START, input, () => localStart(input)),
    [P2P_MCP_TOOLS.STATUS]: (input) => proxyOrRunLocal(P2P_MCP_TOOLS.STATUS, input, () => localStatus(input)),
    [P2P_MCP_TOOLS.LIST]: (input) => proxyOrRunLocal(P2P_MCP_TOOLS.LIST, input ?? {}, () => localList(input)),
    [P2P_MCP_TOOLS.CANCEL]: (input) => proxyOrRunLocal(P2P_MCP_TOOLS.CANCEL, input, () => localCancel(input)),
  };
}

export function registerP2pMcpTools(
  server: McpServer,
  caller: McpRuntimeCaller,
  deps: P2pMcpToolDeps = {},
): ReadonlyMap<string, RegisteredTool> {
  const handlers = createP2pMcpToolHandlers(caller, deps);
  const descriptions: Record<P2pMcpToolName, string> = {
    [P2P_MCP_TOOLS.START]: 'Start a Team P2P discussion in the caller project (Brain-only). Supports mode, rounds, explicit or auto-selected idle targets, and contextSummary.',
    [P2P_MCP_TOOLS.STATUS]: 'Inspect a Team P2P discussion run by runId within the caller project.',
    [P2P_MCP_TOOLS.LIST]: 'List active and recent Team P2P discussion runs in the caller project.',
    [P2P_MCP_TOOLS.CANCEL]: 'Cancel an active Team P2P discussion run in the caller project (Brain-only).',
  };
  const registered = new Map<string, RegisteredTool>();
  for (const name of P2P_MCP_TOOL_NAME_LIST) {
    registered.set(
      name,
      server.registerTool(name, { description: descriptions[name], inputSchema: schemas[name] }, async (args: unknown) => result(await handlers[name](args))),
    );
  }
  return registered;
}
