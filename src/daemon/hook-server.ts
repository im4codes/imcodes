/**
 * Local HTTP server for agent hook callbacks.
 *
 * POST /notify  { event: "idle"|"notification"|"tool_start"|"tool_end", session, ... }
 * POST /send    { from, to, message, files?, context?, depth? }
 * POST /audit-reply  PeerAuditReplyEnvelope (sender bound by x-imcodes-session)
 *
 * Port selection:
 *   1. Load persisted port from ~/.imcodes/hook-port (remembered across restarts)
 *   2. Try to bind; if EADDRINUSE, increment and retry (up to 20 attempts)
 *   3. Save the successfully bound port back to the file
 *
 * After startHookServer() resolves, `activeHookPort` holds the actual port.
 * All hook scripts and plugins read this value at write time.
 */
import {
  handleCronPreCheckCallbackRequest,
  setActiveCronHookPort,
} from './cron-executor.js';
import { CRON_PRECHECK_CALLBACK_PATH, CRON_PRECHECK_DEFAULTS } from '../../shared/cron-types.js';
import { scheduleProcessAutomationDrain } from './process-automation-queue.js';
import { isLocalHookRequest } from './hook-request-guard.js';
import { getEffectiveHookCredential, hookClaimAllowed, hookCredentialMatches, sameHookCredential } from './hook-session-credential.js';
import { HOOK_SESSION_CREDENTIAL_ERROR, HOOK_SESSION_CREDENTIAL_HEADER } from '../../shared/hook-session-credential.js';
import { FS_READ_ERROR_CODES } from '../../shared/fs-read-error-codes.js';
import {
  EXECUTION_POOL_DAEMON_INTERNAL_TOOLS,
  EXECUTION_POOL_DAEMON_RPC_PATH,
  EXECUTION_POOL_MCP_TOOLS,
  EXECUTION_POOL_SDKS_HOOK_PATH,
  isExecutionPoolDaemonRpcToolName,
  validateExecutionPoolBatchSwitchRequest,
  validateExecutionPoolMcpPatch,
  type ExecutionPoolMcpToolName,
} from '../../shared/execution-pool-mcp.js';
import {
  P2P_DAEMON_RPC_PATH,
  isP2pDaemonToolName,
  type P2pMcpToolName,
} from '../../shared/p2p-mcp-tools.js';
import { TASK_PAIR_ENGINE_HOOK_PATH, TASK_PAIR_LEGACY_TOOL_HOOK_PATH } from '../../shared/task-pair.js';
import { IMPORTANT_MEMORY_MUTATION_HOOK_PATH, handleImportantMemoryMutationNotice, type ImportantMemoryMutationHookPayload } from './important-memory-sync.js';
import {
  MEMORY_MCP_TOOL_NAMES,
  RETIRED_SUPERVISION_MCP_MESSAGE,
  RETIRED_SUPERVISION_MCP_TOOL_SET,
} from '../../shared/memory-mcp-contracts.js';
import {
  SESSION_CREATE_HOOK_MAX_BODY_BYTES,
  SESSION_CREATE_KINDS,
} from '../../shared/session-mcp-control.js';
import http from 'http';
import logger from '../util/logger.js';
import { timelineEmitter } from './timeline-emitter.js';
import { readProcessSharedMachineActivityEpoch } from './shared-machine-authority-context.js';
import { getSession, upsertSession, listSessions } from '../store/session-store.js';
import { DAEMON_MEMORY_WORKER_STALE_RUNTIME_ERROR } from './memory-mcp-error-codes.js';
import type { SessionRecord } from '../store/session-store.js';
import { refreshSessionWatcher } from './watcher-controls.js';
import { IMCODES_EXTERNAL_CLI_SENDER } from '../../shared/imcodes-send.js';
import {
  type CliControlVerifyResult,
} from './cli-control-state.js';
import { isDiscoverableInterAgentSession, resolveEffectiveProjectName } from '../../shared/session-scope.js';
import { isExecutionClone } from '../../shared/execution-clone.js';
import { dispatchHookSend } from './send-tool.js';
import { SEND_COMMAND_HOOK_PATH, validateSendCommandRequest } from '../../shared/send-command-mode.js';
import { crossProjectRejectionHintCli } from '../../shared/cross-project-send.js';
import {
  DEFAULT_HOOK_PORT,
  HOOK_BIND_RETRY_SPAN,
  HOOK_REBIND_RETRY,
  publishHookAuthority,
  readLocalDaemonServerToken,
  readSavedHookPort,
} from './hook-port.js';
import { boundedExponentialBackoffMs } from '../../shared/context-store-rpc.js';
import {
  HOOK_AUTHORITY_ERROR,
  HOOK_AUTHORITY_RECORD_VERSION,
  HOOK_IDENTITY_HOOK_PATH,
  type HookIdentityResponse,
} from '../../shared/hook-authority.js';
import { currentDaemonProcessIdentity } from './instance-lock.js';
import {
  containsLegacyAuditControlMarker,
  PEER_AUDIT_REPLY_ERRORS,
  PEER_AUDIT_REPLY_TOTAL_BYTES,
} from '../../shared/peer-audit.js';
import { submitPeerAuditReply } from './peer-audit-reply-ingress.js';
import { submitDelegationReply } from './delegation-reply-ingress.js';
import {
  AGENT_DELEGATION_REPLY_ERRORS,
  AGENT_DELEGATION_REPLY_TOTAL_BYTES,
} from '../../shared/agent-delegation.js';
import { getAuthenticatedCapabilityOwner } from '../capability/capability-authorization.js';
import { ADVISORY_COUNCIL_HOOK_PATH } from '../../shared/advisory-council.js';
import { ORG_UNIT_PROVISION_HOOK_PATH } from '../../shared/org-units.js';
import { MINI_APPS_HOOK_PATH } from '../../shared/mini-apps.js';
import { handleMiniAppsHookRequest, type MiniAppsRpcResponse } from './mini-apps/local-ipc.js';
import { isLocalOrgHierarchyDirectPair } from './session-identity-resolver.js';

function checkLocalOrgHierarchyDirectPairSync(fromName: string, toName: string): boolean {
  try {
    return isLocalOrgHierarchyDirectPair(fromName, toName);
  } catch {
    return false;
  }
}
import type { ContextNamespace } from '../../shared/context-types.js';
import {
  MEMORY_MCP_SESSION_RESTART_HOOK_PATH,
  MEMORY_MCP_SESSION_RESTART_BATCH_HOOK_PATH,
  MEMORY_MCP_SESSION_CLOSE_HOOK_PATH,
  MEMORY_MCP_SESSION_RENAME_HOOK_PATH,
  MEMORY_MCP_SESSION_PIN_HOOK_PATH,
  MEMORY_MCP_SESSION_CREATE_HOOK_PATH,
  MEMORY_MCP_SESSION_MODEL_LIST_HOOK_PATH,
  MEMORY_MCP_SESSION_MODEL_SET_HOOK_PATH,
  MEMORY_MCP_SEND_DELIVERY_MODES,
  type MemoryMcpSendDeliveryMode,
} from '../../shared/memory-mcp-contracts.js';
import { isSendMessageId, type SendMessageId } from '../../shared/send-message-id.js';
import {
  TASK_ADMISSION_HOOK_PATH,
  TASK_ADMISSION_OPERATION,
  TASK_ADMISSION_STALE_RUNTIME_ERROR,
} from '../../shared/session-resource-lifecycle.js';
import { getDaemonTaskAdmissionController } from './daemon-task-admission.js';
import { measureSessionProcessTreeRssBytes } from './session-resource-service.js';
import {
  MEMORY_MCP_DAEMON_RPC_MAX_BODY_BYTES,
  MEMORY_MCP_DAEMON_RPC_PATH,
  isMemoryMcpDaemonToolName,
  type MemoryMcpDaemonToolName,
} from '../../shared/memory-mcp-daemon-rpc.js';
import type { McpRuntimeCaller } from './memory-mcp-caller.js';
import type { MemoryMcpHttpHandler } from './memory-mcp-http.js';
import {
  hasVerifiedParticipantTurnAuthority,
  resolveSessionMcpCallerContext,
  scopeCallerForParticipantTurn,
  scopeMemoryCallerForParticipantTurn,
  validCapabilityNamespace,
} from './memory-mcp-caller-context.js';
import {
  MEMORY_MCP_HTTP_PATH,
  clearLiveHookServerPort,
  getActiveHookServerPort,
  setLiveHookServerPort,
} from './hook-server-state.js';
import {
  SHARED_MACHINE_AUTHORITY_ACTOR_KIND,
  SHARED_MACHINE_AUTHORITY_HOOK_PATH,
  SHARED_MACHINE_AUTHORITY_REFRESH_HOOK_PATH,
  SHARED_MACHINE_AUTHORITY_STALE_RUNTIME_ERROR,
} from '../../shared/shared-machine-authority.js';
import { MCP_ERROR_REASONS } from '../../shared/memory-mcp-errors.js';
import { isDaemonHostConfirmedShared } from './cli-control-state.js';
import { readSenderParticipantTurn } from './sender-participant-turn.js';
import { resolveSessionUserTriggeredTurn } from './session-user-trigger-state.js';
import {
  SEND_CALLBACK_ERRORS,
  SEND_CALLBACK_HOOK_PATH,
  validateSendCallbackRequest,
  type SendCallbackConfig,
} from '../../shared/send-callback.js';
import {
  clearSendCallbackWatchers,
  reserveSendCallbackSlots,
  type PreparedWatcher,
} from './send-callback.js';
import {
  SESSION_IDENTITY_HOOK_TOKEN_HEADER,
  SESSION_IDENTITY_REPORT_HOOK_PATH,
  SESSION_IDENTITY_REPORT_MAX_BODY_BYTES,
  SESSION_IDENTITY_WS,
} from '../../shared/session-identity-ws.js';
import {
  SESSION_IDENTITY_SCOPES,
  SESSION_IDENTITY_SOURCE_FILE_MAX_CHARS,
  isCanonicalProjectIdentityKey,
  isLocalProjectIdentityOverrideKey,
  sessionIdentityContentError,
  sessionIdentityMaxChars,
  sessionIdentityScopeKeyError,
} from '../../shared/session-identity.js';
import { getSessionIdentityReportSender } from './session-identity-local-store.js';
import {
  SESSION_IDENTITY_CHANGE_SUMMARY_MAX_CHARS,
  SESSION_IDENTITY_INTERNAL_MANAGED_BLOCKS,
  SESSION_IDENTITY_SET_MODES,
  type SessionIdentityInternalManagedBlock,
  type SessionIdentitySetMode,
} from '../../shared/session-identity-guard.js';
import type { SessionIdentityReportAck } from '../../shared/session-identity-ws.js';
import {
  readProcessSharedMachineParticipants,
  refreshOwnerTurnAuthorityForSession,
  resolveSessionEffectiveSharedMachineAuthority,
} from './shared-machine-authority-context.js';

export { DEFAULT_HOOK_PORT, getActiveHookServerPort };


/** Max body size: 1 MB */
const MAX_BODY_SIZE = 1024 * 1024;

/** Queue message expiry: 5 minutes */
const QUEUE_EXPIRY_MS = 5 * 60 * 1000;
/** Max send depth (circular send prevention) */
const MAX_SEND_DEPTH = 3;
/** Rate limit: max messages per source per window */
const RATE_LIMIT_MAX = 10;
/** Rate limit window: 60 seconds */
const RATE_LIMIT_WINDOW_MS = 60 * 1000;
/** Lifecycle controls have a separate, generous burst so batch resets do not
 * consume ordinary send capacity. Excess work waits in a bounded FIFO. */
const LIFECYCLE_RATE_LIMIT_MAX = 30;
const LIFECYCLE_RATE_LIMIT_WINDOW_MS = 60 * 1000;
const LIFECYCLE_QUEUE_MAX = 100;
const SESSION_RESTART_BATCH_MAX = 50;
const LIFECYCLE_IDEMPOTENCY_TTL_MS = 5 * 60 * 1000;
/** Max broadcast recipients */
const MAX_BROADCAST_RECIPIENTS = 8;

function capabilityNamespaceForSession(session: SessionRecord, ownerId: string): ContextNamespace {
  const rawNamespace: unknown = session.contextNamespace;
  if (validCapabilityNamespace(rawNamespace)) {
    return { ...rawNamespace, userId: ownerId };
  }
  const candidateProjectId = rawNamespace && typeof rawNamespace === 'object'
    ? (rawNamespace as Record<string, unknown>).projectId
    : undefined;
  const priorProjectId = typeof candidateProjectId === 'string'
    && Buffer.byteLength(candidateProjectId, 'utf8') <= 512
    ? candidateProjectId
    : undefined;
  return { scope: 'personal', userId: ownerId, ...(priorProjectId ? { projectId: priorProjectId } : {}) };
}

/** The port the hook server is currently listening on. Set after startHookServer() resolves. */
export let activeHookPort: number = DEFAULT_HOOK_PORT;

export type HookPayload =
  | { event: 'idle'; session: string; agentType: string }
  | { event: 'notification'; session: string; title: string; message: string }
  | { event: 'tool_start'; session: string; tool: string }
  | { event: 'tool_end'; session: string };

export type HookCallback = (payload: HookPayload) => void;

/** @deprecated Use HookCallback instead */
export type IdleCallback = (sessionName: string, agentType: string) => void;

// ─── Queue-when-busy ─────────────────────────────────────────────────────────

export interface QueuedMessage {
  from: string;
  message: string;
  queuedAt: number;
  depth: number;
  /** Keep queued entry exempt from QUEUE_EXPIRY_MS (e.g. cron idle-wait messages). */
  noExpiry?: true;
}

/** In-memory queue: target session name → queued messages (FIFO) */
const messageQueue = new Map<string, QueuedMessage[]>();
type ProcessQueueDrainer = (sessionName: string) => Promise<void> | void;
let processQueueDrainer: ProcessQueueDrainer | null = null;

export function registerProcessQueueDrainer(drainer: ProcessQueueDrainer | null): void {
  processQueueDrainer = drainer;
}

/** Rate limiter: source session → timestamps of recent sends */
const rateLimiter = new Map<string, number[]>();

interface LifecycleTask {
  run: () => void | Promise<void>;
}
interface LifecycleBucket {
  timestamps: number[];
  queue: LifecycleTask[];
  timer?: NodeJS.Timeout;
}
const lifecycleLimiter = new Map<string, LifecycleBucket>();
const lifecycleIdempotency = new Map<string, number>();

// ─── Helpers ─────────────────────────────────────────────────────────────────

/** Preferred bind port: the last published record, else the default. Reading is
 *  delegated to `hook-port.ts` so there is exactly ONE parser for the record
 *  (the previous private copy here diverged - it fell back to
 *  `DEFAULT_HOOK_PORT` where the shared reader returns null, and it accepted
 *  `parseInt` prefixes like "51915abc"). */
function loadPreferredPort(home?: string): number {
  return (home === undefined ? readSavedHookPort() : readSavedHookPort(home)) ?? DEFAULT_HOOK_PORT;
}

/** Identity of the daemon generation that owns this hook endpoint. Captured
 *  ONCE so a republish after a rebind keeps the same owner and is therefore not
 *  fenced against itself. */
const hookOwnerIdentity = currentDaemonProcessIdentity();

/** Determinate outcome of a publish attempt. */
export interface PublishAttempt {
  published: boolean;
  reason?: string;
  error?: unknown;
}

/**
 * Publish (or republish) the endpoint record, fenced against a different live
 * owner.
 *
 * Returns a DETERMINATE result. It previously swallowed both refusal and write
 * errors and resolved `void`, so callers could not tell a successful
 * publication from a refused or failed one - which let the rebind path report
 * "rebound and republished authority" while clients stayed routed by stale or
 * never-written authority. A refusal is still not fatal at startup (the server
 * is already serving), but it MUST be reported, not inferred.
 */
async function publishAuthority(port: number, context: string, home?: string): Promise<PublishAttempt> {
  try {
    const result = await publishHookAuthority(port, {
      owner: hookOwnerIdentity,
      ...(home === undefined ? {} : { home, allowGlobalWriteInTests: true }),
    });
    if (result.published) {
      logger.info({ port, context, pid: hookOwnerIdentity.pid }, 'Hook server: published endpoint authority');
      return { published: true };
    }
    logger.warn(
      { port, context, reason: result.reason, heldBy: result.heldBy },
      'Hook server: endpoint authority publish refused (another live owner holds the record)',
    );
    return { published: false, ...(result.reason === undefined ? {} : { reason: result.reason }) };
  } catch (err) {
    // A write failure must not take a healthy listener down, but it also must
    // not be reported as success.
    logger.warn({ err, port, context }, 'Hook server: endpoint authority publish failed');
    return { published: false, reason: 'publish_write_failed', error: err };
  }
}

/** Raised when startup could not converge: a listener was bound but the
 *  owner-fenced authority could not be published within the bounded retry. The
 *  listener is closed before this escapes, so no live-but-undiscoverable
 *  endpoint is ever left behind. */
export class HookStartupPublishError extends Error {
  readonly port: number;
  readonly reason: string;
  readonly attempts: number;
  constructor(port: number, reason: string, attempts: number) {
    super(
      `hook server could not publish authority for port ${port} after ${attempts} attempt(s): ${reason}`,
    );
    this.name = 'HookStartupPublishError';
    this.port = port;
    this.reason = reason;
    this.attempts = attempts;
  }
}

/** Raised when a rebind bound a listener but could not publish the authority.
 *  Carried through the bounded retry so the endpoint is never reported as
 *  recovered while clients are still routed by the old record. */
class HookRebindPublishError extends Error {
  readonly port: number;
  readonly reason: string;
  readonly cause?: unknown;
  constructor(port: number, reason: string, cause?: unknown) {
    super(`hook authority publish failed after rebinding port ${port}: ${reason}`);
    this.name = 'HookRebindPublishError';
    this.port = port;
    this.reason = reason;
    if (cause !== undefined) this.cause = cause;
  }
}

/** Servers whose close was REQUESTED by the daemon. */
const intentionallyClosing = new WeakSet<http.Server>();
const serverCloseCleanups = new WeakMap<http.Server, () => Promise<void>>();

/** Close the hook server and await it. Daemon shutdown MUST use this so the
 *  self-healing rebind is not armed in the middle of teardown. */
export async function closeHookServer(server: http.Server): Promise<void> {
  intentionallyClosing.add(server);
  clearLiveHookServerPort(server);
  const cleanup = serverCloseCleanups.get(server);
  if (cleanup) {
    serverCloseCleanups.delete(server);
    await cleanup().catch(() => {});
  }
  server.closeAllConnections?.();
  await new Promise<void>((resolve, reject) => {
    server.close((error) => (error ? reject(error) : resolve()));
  });
}

function tryBind(server: http.Server, port: number): Promise<void> {
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, '127.0.0.1', () => {
      server.removeListener('error', reject);
      resolve();
    });
  });
}

function extractToolSummary(tool: string, input?: Record<string, unknown>): string {
  if (!input) return '';
  switch (tool) {
    case 'Bash': {
      const cmd = String(input['command'] ?? '');
      return cmd.split('\n').find((l) => l.trim()) ?? cmd;
    }
    case 'Read':
    case 'Write':
    case 'Edit':
      return String(input['file_path'] ?? '');
    case 'Glob':
      return String(input['pattern'] ?? '');
    case 'Grep':
      return `${input['pattern'] ?? ''}${input['path'] ? ` in ${input['path']}` : ''}`;
    case 'Agent':
      return String(input['description'] ?? '');
    default:
      return '';
  }
}

// ─── Target Resolution ───────────────────────────────────────────────────────

export type ResolveResult = {
  ok: true;
  targets: SessionRecord[];
  crossProjectForced?: true;
  orgSubordinateDelegation?: true;
  actualCrossProject?: true;
} | {
  ok: false;
  error: string;
  available: string[];
}

function resolveSenderRecord(from: string, allSessions: SessionRecord[]): SessionRecord | null | 'ambiguous' {
  if (from === IMCODES_EXTERNAL_CLI_SENDER) return null;

  const byName = getSession(from);
  if (byName) return byName;

  const byLabel = allSessions.filter((s) => s.state !== 'stopped' && s.label && s.label.toLowerCase() === from.toLowerCase());
  if (byLabel.length === 1) return byLabel[0];
  if (byLabel.length > 1) return 'ambiguous';
  return null;
}

type VerifiedHookSender =
  | { kind: 'verified'; session: SessionRecord }
  | { kind: 'credential_rejected' }
  | { kind: 'untrusted'; ambiguous: boolean };

function warnHookCredentialRejected(
  path: string,
  claimedSession: string | undefined,
  headers: http.IncomingHttpHeaders,
): void {
  const rawCredential = headers[HOOK_SESSION_CREDENTIAL_HEADER];
  const presented = Array.isArray(rawCredential) ? rawCredential[0] : rawCredential;
  logger.warn(
    {
      path,
      claimedSession,
      hasCredentialHeader: typeof presented === 'string' && presented.length > 0,
      error: HOOK_SESSION_CREDENTIAL_ERROR,
    },
    'Hook: rejected request — missing or invalid hook session credential',
  );
}

function resolveVerifiedHookSender(
  from: string,
  headers: http.IncomingHttpHeaders,
  allSessions: SessionRecord[],
): VerifiedHookSender {
  const resolved = resolveSenderRecord(from, allSessions);
  if (resolved === 'ambiguous') return { kind: 'untrusted', ambiguous: true };
  if (!resolved) return { kind: 'untrusted', ambiguous: false };
  // A session with a stored hookCredential requires an exact matching header.
  // A legacy/adopted session lacking a stored hookCredential stays compatible (no 403)
  // but CANNOT prove identity, so it must take the untrusted external policy branch.
  if (getEffectiveHookCredential(resolved.name)?.trim()) {
    return hookCredentialMatches(resolved.name, headers)
      ? { kind: 'verified', session: resolved }
      : { kind: 'credential_rejected' };
  }
  return { kind: 'untrusted', ambiguous: false };
}

async function readEffectiveHookParticipantTurn(
  sessionName: string,
  _verifyCliControl?: () => Promise<CliControlVerifyResult>,
) {
  const turn = readSenderParticipantTurn(sessionName);
  if (!turn) return null;
  if (
    turn.pureExternalCli === true
    || turn.hasHumanParticipant === false
    || turn.actorUserId === IMCODES_EXTERNAL_CLI_SENDER
  ) {
    return null;
  }
  return turn;
}

function validateHookRuntimeSession(
  senderSessionName: string | undefined,
  body: Record<string, unknown>,
  unavailableError: string,
): { ok: true; session: SessionRecord } | { ok: false; status: number; error: string } {
  const session = senderSessionName ? getSession(senderSessionName) : null;
  if (!session || session.state === 'stopped') {
    return { ok: false, status: 403, error: unavailableError };
  }
  if (body.sessionInstanceId !== session.sessionInstanceId
    || body.runtimeEpoch !== session.runtimeEpoch) {
    return { ok: false, status: 409, error: DAEMON_MEMORY_WORKER_STALE_RUNTIME_ERROR };
  }
  return { ok: true, session };
}

/**
 * Resolve a target session name from the `to` field.
 *
 * Managed-session sender:
 * - Priority: label (case-insensitive) → session name → agent type.
 * - Scope: siblings of `from` session (same parentSession or same project).
 *
 * External CLI sender:
 * - There is no trustworthy sender scope, so only an exact non-stopped session
 *   name is accepted. This preserves shell-originated callback commands such as
 *   `imcodes send "deck_proj_brain" ...` without enabling global
 *   label/type/broadcast fan-out.
 */
/**
 * THE sibling-scope predicate. Defined once and used by every resolution path.
 *
 * A sub-session belongs to exactly ONE owning main. Scoping a main's siblings by
 * shared `projectName` therefore let a DIFFERENT main in the same project
 * address and control it -- with 94 unparented mains in one live project, every
 * main was a sibling of every other main's sub-sessions. A main now sees sibling
 * MAINS plus its OWN subtree, never another main's children.
 *
 * The owner comparison uses `fromRecord.name`, never the raw `from` request
 * field: `from` may be a label, and a label is not an identity.
 */
export function isSiblingSessionOf(candidate: SessionRecord, fromRecord: SessionRecord): boolean {
  if (candidate.name === fromRecord.name) return false;
  if (candidate.state === 'stopped') return false;
  if (fromRecord.parentSession) {
    // Sub-session: its owning main and that main's other children.
    return candidate.parentSession === fromRecord.parentSession
      || candidate.name === fromRecord.parentSession;
  }
  // Main session: sibling mains in the same project, plus its own children only.
  return (candidate.projectName === fromRecord.projectName && !candidate.parentSession)
    || candidate.parentSession === fromRecord.name;
}

export function resolveTarget(
  from: string,
  to: string,
  preResolvedFromRecord?: SessionRecord | null | 'ambiguous',
  options?: {
    force?: boolean;
    allowOrgSubordinateDelegation?: boolean;
    isOrgSubordinateTarget?: (fromName: string, toName: string) => boolean;
  },
): ResolveResult {
  const allSessions = listSessions();
  const fromRecord = preResolvedFromRecord !== undefined
    ? preResolvedFromRecord
    : resolveSenderRecord(from, allSessions);

  if (fromRecord === 'ambiguous') {
    return {
      ok: false,
      error: `sender session label "${from}" is ambiguous; set IMCODES_SESSION to the exact session name`,
      available: allSessions.filter((s) => s.state !== 'stopped').map((s) => s.name),
    };
  }

  if (!fromRecord) {
    const activeSessions = allSessions.filter((s) => s.state !== 'stopped');
    const byExactName = activeSessions.filter((s) => s.name === to);
    if (byExactName.length === 1) {
      return { ok: true, targets: [byExactName[0]] };
    }
    return {
      ok: false,
      error: 'sender session not found; exact active session name required when sending from outside a managed session',
      available: activeSessions.map((s) => s.name),
    };
  }

  // Determine siblings: sessions sharing the same parent or project (exclude stopped)
  const allSiblings = allSessions.filter((s) => isSiblingSessionOf(s, fromRecord));
  // Target discovery and every ordinary send mode must mirror what users can
  // identify. Raw legacy workers hidden by the frontend are internal sessions,
  // not user-addressable conversation targets.
  const siblings = allSiblings.filter(isDiscoverableInterAgentSession);

  const availableNames = siblings.map((s) => s.label || s.name);

  if (to === '*' || to === '--all') {
    if (options?.force) {
      return { ok: false, error: '--force cannot be combined with --all broadcast', available: availableNames };
    }
    const targets = siblings.slice(0, MAX_BROADCAST_RECIPIENTS);
    if (targets.length === 0) {
      return { ok: false, error: 'no sibling sessions found', available: availableNames };
    }
    return { ok: true, targets };
  }

  const callerProjectName = resolveEffectiveProjectName(fromRecord, allSessions);

  // 1. Canonical exact session name ALWAYS takes priority over fuzzy label/agentType
  // matches — separate existence from sendability (state/scope) so a stopped,
  // self, or inaccessible canonical session can never fall back to a colliding alias.
  const canonicalMatch = allSessions.find((s) => s.name === to);
  if (canonicalMatch) {
    if (canonicalMatch.name === fromRecord.name || canonicalMatch.state === 'stopped') {
      return { ok: false, error: `target "${to}" not found`, available: availableNames };
    }

    const exactSibling = siblings.find((s) => s.name === to);
    if (exactSibling) return { ok: true, targets: [exactSibling] };

    if (resolveEffectiveProjectName(canonicalMatch, allSessions) !== callerProjectName) {
      const restricted = isExecutionClone(canonicalMatch) || !isDiscoverableInterAgentSession(canonicalMatch);
      if (!restricted && options?.allowOrgSubordinateDelegation === true) {
        const orgCheck = options?.isOrgSubordinateTarget;
        let isOrgSubordinate = false;
        if (orgCheck) {
          isOrgSubordinate = orgCheck(fromRecord.name, canonicalMatch.name);
        } else {
          // Synchronous dynamic lookup via cached local org-units snapshot.
          isOrgSubordinate = checkLocalOrgHierarchyDirectPairSync(fromRecord.name, canonicalMatch.name);
        }
        if (isOrgSubordinate) {
          return {
            ok: true,
            targets: [canonicalMatch],
            orgSubordinateDelegation: true,
            actualCrossProject: true,
          };
        }
      }
      if (options?.force === true) {
        if (restricted) {
          return { ok: false, error: 'cross-project --force cannot target execution clones or internal sessions', available: availableNames };
        }
        return { ok: true, targets: [canonicalMatch], crossProjectForced: true, actualCrossProject: true };
      }
      return {
        ok: false,
        error: restricted ? `target "${to}" is outside the caller project` : crossProjectRejectionHintCli(to),
        available: availableNames,
      };
    }

    return { ok: false, error: `target "${to}" not found`, available: availableNames };
  }

  // 2. Match by label (case-insensitive, same-project siblings only)
  const byLabel = siblings.filter((s) => s.label && s.label.toLowerCase() === to.toLowerCase());
  if (byLabel.length === 1) return { ok: true, targets: [byLabel[0]] };
  if (byLabel.length > 1) {
    return { ok: false, error: `ambiguous target "${to}" matches ${byLabel.length} sessions`, available: availableNames };
  }

  // 3. Match by agent type (same-project siblings only)
  const byType = siblings.filter((s) => s.agentType === to);
  if (byType.length === 1) return { ok: true, targets: [byType[0]] };
  if (byType.length > 1) {
    return { ok: false, error: `ambiguous target "${to}" matches ${byType.length} sessions by agent type`, available: availableNames };
  }

  // 4. Cross-project fuzzy label/agentType detection (never delivered even with --force)
  const crossProjectFuzzy = allSessions.some((s) => (
    s.name !== fromRecord.name
    && s.state !== 'stopped'
    && !isExecutionClone(s)
    && isDiscoverableInterAgentSession(s)
    && resolveEffectiveProjectName(s, allSessions) !== callerProjectName
    && ((s.label && s.label.toLowerCase() === to.toLowerCase()) || s.agentType === to)
  ));
  if (crossProjectFuzzy) {
    return {
      ok: false,
      error: options?.force === true
        ? 'cross-project --force requires an exact session name; label and agentType matching are not allowed across projects'
        : crossProjectRejectionHintCli(to),
      available: availableNames,
    };
  }

  return { ok: false, error: `target "${to}" not found`, available: availableNames };
}

// ─── Message Dispatch ────────────────────────────────────────────────────────

// ─── Circuit Breakers ────────────────────────────────────────────────────────

function checkRateLimit(from: string): boolean {
  const now = Date.now();
  const timestamps = rateLimiter.get(from) ?? [];
  const recent = timestamps.filter((t) => t > now - RATE_LIMIT_WINDOW_MS);
  rateLimiter.set(from, recent);
  return recent.length < RATE_LIMIT_MAX;
}

function ordinaryRateLimitRetryAfterMs(from: string): number {
  const timestamps = rateLimiter.get(from) ?? [];
  const oldest = timestamps[0];
  return oldest === undefined ? RATE_LIMIT_WINDOW_MS : Math.max(1, oldest + RATE_LIMIT_WINDOW_MS - Date.now());
}

function recordSend(from: string): void {
  const timestamps = rateLimiter.get(from) ?? [];
  timestamps.push(Date.now());
  rateLimiter.set(from, timestamps);
}

function lifecycleBucketFor(from: string): LifecycleBucket {
  const bucket = lifecycleLimiter.get(from) ?? { timestamps: [], queue: [] };
  lifecycleLimiter.set(from, bucket);
  return bucket;
}

function pruneLifecycle(bucket: LifecycleBucket, now = Date.now()): void {
  bucket.timestamps = bucket.timestamps.filter((timestamp) => timestamp > now - LIFECYCLE_RATE_LIMIT_WINDOW_MS);
  for (const [key, createdAt] of lifecycleIdempotency) {
    if (createdAt <= now - LIFECYCLE_IDEMPOTENCY_TTL_MS) lifecycleIdempotency.delete(key);
  }
}

function lifecycleRetryAfterMs(bucket: LifecycleBucket, now = Date.now()): number {
  const oldest = bucket.timestamps[0];
  return oldest === undefined ? 0 : Math.max(1, oldest + LIFECYCLE_RATE_LIMIT_WINDOW_MS - now);
}

function drainLifecycle(from: string): void {
  const bucket = lifecycleLimiter.get(from);
  if (!bucket) return;
  bucket.timer = undefined;
  const now = Date.now();
  pruneLifecycle(bucket, now);
  while (bucket.queue.length > 0 && bucket.timestamps.length < LIFECYCLE_RATE_LIMIT_MAX) {
    const task = bucket.queue.shift()!;
    bucket.timestamps.push(Date.now());
    setImmediate(() => { void Promise.resolve(task.run()).catch((err: unknown) => logger.warn({ err, from }, 'Lifecycle control task failed')); });
  }
  if (bucket.queue.length > 0) {
    bucket.timer = setTimeout(() => drainLifecycle(from), lifecycleRetryAfterMs(bucket));
  } else if (bucket.timestamps.length === 0) {
    lifecycleLimiter.delete(from);
  }
}

function scheduleLifecycleTask(
  from: string,
  task: LifecycleTask,
  idempotencyKey?: string,
): { accepted: boolean; queued: boolean; duplicate: boolean; retryAfterMs?: number } {
  const bucket = lifecycleBucketFor(from);
  const idempotency = idempotencyKey?.trim();
  if (idempotency) {
    const key = `${from}\u0000${idempotency}`;
    if (lifecycleIdempotency.has(key)) return { accepted: true, queued: false, duplicate: true };
  }
  pruneLifecycle(bucket);
  if (bucket.timestamps.length < LIFECYCLE_RATE_LIMIT_MAX) {
    if (idempotency) lifecycleIdempotency.set(`${from}\u0000${idempotency}`, Date.now());
    bucket.timestamps.push(Date.now());
    setImmediate(() => { void Promise.resolve(task.run()).catch((err: unknown) => logger.warn({ err, from }, 'Lifecycle control task failed')); });
    return { accepted: true, queued: false, duplicate: false };
  }
  if (bucket.queue.length >= LIFECYCLE_QUEUE_MAX) {
    return { accepted: false, queued: false, duplicate: false, retryAfterMs: lifecycleRetryAfterMs(bucket) };
  }
  if (idempotency) lifecycleIdempotency.set(`${from}\u0000${idempotency}`, Date.now());
  bucket.queue.push(task);
  if (!bucket.timer) bucket.timer = setTimeout(() => drainLifecycle(from), lifecycleRetryAfterMs(bucket));
  return { accepted: true, queued: true, duplicate: false };
}

/**
 * Batch lifecycle operations must be admitted atomically. Count only new
 * idempotency keys against both burst and FIFO capacity before reserving any
 * task, preventing a 429 after partially accepting a batch.
 */
function preflightLifecycleBatch(
  from: string,
  idempotencyKeys: Array<string | undefined>,
): { accepted: boolean; retryAfterMs?: number } {
  const bucket = lifecycleBucketFor(from);
  pruneLifecycle(bucket);
  const seen = new Set<string>();
  let needed = 0;
  for (const idempotencyKey of idempotencyKeys) {
    const idempotency = idempotencyKey?.trim();
    if (idempotency) {
      const key = `${from}\u0000${idempotency}`;
      if (lifecycleIdempotency.has(key) || seen.has(key)) continue;
      seen.add(key);
    }
    needed += 1;
  }
  const available = Math.max(0, LIFECYCLE_RATE_LIMIT_MAX - bucket.timestamps.length)
    + Math.max(0, LIFECYCLE_QUEUE_MAX - bucket.queue.length);
  if (needed <= available) return { accepted: true };
  return { accepted: false, retryAfterMs: lifecycleRetryAfterMs(bucket) || LIFECYCLE_RATE_LIMIT_WINDOW_MS };
}

/**
 * Drain queued messages for a session that just became idle.
 * Delivers FIFO, skipping expired messages.
 */
export async function drainQueue(sessionName: string): Promise<void> {
  const queue = messageQueue.get(sessionName);
  if (!queue || queue.length === 0) {
    if (processQueueDrainer) {
      await processQueueDrainer(sessionName);
    } else {
      scheduleProcessAutomationDrain(sessionName);
    }
    return;
  }

  const now = Date.now();
  let deliveredFromHookQueue = false;

  // Drain ONE message at a time. After sending, the session goes running → idle,
  // which triggers drainQueue again for the next message. This prevents burst-injecting
  // the entire backlog into a session that can only process one message at a time.
  while (queue.length > 0) {
    const msg = queue.shift()!;
    if (!msg.noExpiry && now - msg.queuedAt > QUEUE_EXPIRY_MS) {
      logger.debug({ target: sessionName, from: msg.from }, 'Skipping expired queued message');
      continue; // skip expired, try next
    }
    // Found a non-expired message — deliver it and stop
    const record = getSession(sessionName);
    if (!record) break;
    try {
      await dispatchHookSend({ from: msg.from, targetRecords: [record], message: msg.message });
      logger.info({ target: sessionName, from: msg.from }, 'Delivered queued message');
    } catch (err) {
      logger.warn({ err, target: sessionName, from: msg.from }, 'Failed to deliver queued message');
    }
    deliveredFromHookQueue = true;
    // Stop after one delivery — next idle transition will drain the next message
    break;
  }
  // Clean up empty queue entry
  if (queue.length === 0) messageQueue.delete(sessionName);
  if (!deliveredFromHookQueue) {
    if (processQueueDrainer) {
      await processQueueDrainer(sessionName);
    } else {
      scheduleProcessAutomationDrain(sessionName);
    }
  }
}

/** Get current queue for a target (for testing) */
export function getQueue(target: string): QueuedMessage[] {
  return messageQueue.get(target) ?? [];
}

/** Clear all queues (for testing) */
export function clearQueues(): void {
  messageQueue.clear();
  rateLimiter.clear();
  clearSendCallbackWatchers();
  for (const bucket of lifecycleLimiter.values()) if (bucket.timer) clearTimeout(bucket.timer);
  lifecycleLimiter.clear();
  lifecycleIdempotency.clear();
}

// ─── /send Handler ───────────────────────────────────────────────────────────

interface SendRequest {
  from: string;
  to: string;
  message: string;
  files?: string[];
  context?: string;
  depth?: number;
  reply?: boolean;
  force?: boolean;
  /** Only meaningful on SEND_COMMAND_HOOK_PATH; rejected on `/send` (see handleSend). */
  command?: boolean;
  /** Only meaningful on SEND_CALLBACK_HOOK_PATH; rejected on `/send` (see handleSend). */
  callback?: SendCallbackConfig;
  deliveryMode?: MemoryMcpSendDeliveryMode;
  emergency?: boolean;
  enmergency?: boolean;
  enmergacy?: boolean;
  supervision?: { taskId: string; assignmentId: string; auditAttemptId?: string; auditRevision?: string };
  messageId?: SendMessageId;
  idempotencyKey?: string;
}

const HOOK_SEND_IDEMPOTENCY_TTL_MS = 10 * 60 * 1_000;
const HOOK_SEND_IDEMPOTENCY_MAX_ENTRIES = 512;
const hookSendIdempotencyCache = new Map<
  string,
  { expiresAt: number; promise: Promise<{ status: number; body: Record<string, unknown> }> }
>();

function pruneHookSendIdempotencyCache(now: number): void {
  for (const [k, v] of hookSendIdempotencyCache) {
    if (v.expiresAt <= now) hookSendIdempotencyCache.delete(k);
  }
  while (hookSendIdempotencyCache.size >= HOOK_SEND_IDEMPOTENCY_MAX_ENTRIES) {
    const oldest = hookSendIdempotencyCache.keys().next().value;
    if (oldest === undefined) break;
    hookSendIdempotencyCache.delete(oldest);
  }
}

const SUPERVISION_SEND_BINDING_KEYS = new Set(['taskId', 'assignmentId', 'auditAttemptId', 'auditRevision']);

function validSupervisionSendBinding(value: unknown): value is NonNullable<SendRequest['supervision']> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const record = value as Record<string, unknown>;
  // Strict allow-list: unknown keys are still rejected outright. `auditAttemptId`
  // and `auditRevision` are optional and, when present, make the binding an exact
  // four-tuple that the resolver matches instead of scanning for a candidate.
  if (Object.keys(record).some((key) => !SUPERVISION_SEND_BINDING_KEYS.has(key))) return false;
  const validBoundedString = (candidate: unknown): boolean => typeof candidate === 'string'
    && candidate.trim().length > 0
    && Buffer.byteLength(candidate, 'utf8') <= 512;
  return validBoundedString(record.taskId)
    && validBoundedString(record.assignmentId)
    && (record.auditAttemptId === undefined || validBoundedString(record.auditAttemptId))
    && (record.auditRevision === undefined || validBoundedString(record.auditRevision));
}

export async function handleSend(
  body: SendRequest,
  commandMode = false,
  headers: http.IncomingHttpHeaders = {},
  callbackMode = false,
): Promise<{ status: number; body: Record<string, unknown> }> {
  const { from, to, message, depth = 0 } = body;

  // Command mode is selected ONLY by the dedicated path, never by a body flag:
  // a flag on `/send` would be silently ignored by an older daemon and deliver
  // the message wrapped. Refuse the ambiguous form outright.
  if (!commandMode && body.command !== undefined) {
    return { status: 400, body: { ok: false, error: `command mode requires ${SEND_COMMAND_HOOK_PATH}` } };
  }
  // Same fail-closed version-skew contract for external webhook callbacks.
  if (!callbackMode && body.callback !== undefined) {
    return { status: 400, body: { ok: false, error: SEND_CALLBACK_ERRORS.REQUIRES_DEDICATED_PATH } };
  }
  if (commandMode) {
    const invalid = validateSendCommandRequest({
      message,
      reply: body.reply,
      files: body.files,
      callback: body.callback,
      hasSendMetadata: body.supervision !== undefined || body.messageId !== undefined,
    });
    if (invalid) return { status: 400, body: { ok: false, error: invalid } };
  }
  if (callbackMode) {
    const invalidCb = validateSendCallbackRequest({
      callback: body.callback,
      reply: body.reply,
      command: commandMode || body.command === true,
      message,
    });
    if (invalidCb) return { status: 400, body: { ok: false, error: invalidCb } };
  }

  // Validate required fields
  if (!from || !to || !message) {
    return { status: 400, body: { ok: false, error: 'missing required fields: from, to, message' } };
  }

  if (body.context) {
    return { status: 501, body: { ok: false, error: 'context is not yet supported — send plain message only' } };
  }
  if (body.deliveryMode !== undefined
      && !Object.values(MEMORY_MCP_SEND_DELIVERY_MODES).includes(body.deliveryMode)) {
    return { status: 400, body: { ok: false, error: 'invalid delivery mode' } };
  }
  if (body.supervision !== undefined && !validSupervisionSendBinding(body.supervision)) {
    return { status: 400, body: { ok: false, error: 'invalid supervision binding' } };
  }
  if (body.messageId !== undefined && (!body.supervision || !isSendMessageId(body.messageId))) {
    return { status: 400, body: { ok: false, error: 'invalid supervised message id' } };
  }

  if (containsLegacyAuditControlMarker(message)) {
    return { status: 400, body: { ok: false, error: 'peer_audit_control_requires_dedicated_ingress' } };
  }

  // Circuit breaker: depth limit
  if (depth >= MAX_SEND_DEPTH) {
    return { status: 429, body: { ok: false, error: 'depth limit exceeded' } };
  }

  const allSessions = listSessions();
  const senderAuth = resolveVerifiedHookSender(from, headers, allSessions);
  if (senderAuth.kind === 'credential_rejected') {
    warnHookCredentialRejected(
      callbackMode ? SEND_CALLBACK_HOOK_PATH : commandMode ? SEND_COMMAND_HOOK_PATH : '/send',
      from,
      headers,
    );
    return { status: 403, body: { ok: false, error: HOOK_SESSION_CREDENTIAL_ERROR } };
  }
  const senderRecord = senderAuth.kind === 'verified' ? senderAuth.session : null;

  const canonicalFrom = senderRecord ? senderRecord.name : from;
  const hasCallbackWebhook = callbackMode && typeof body.callback?.url === 'string' && body.callback.url.length > 0;
  const hasCallbackDoc = callbackMode && typeof body.callback?.doc === 'string' && body.callback.doc.trim().length > 0;
  // Security boundary: shared-session participant turns cannot ask the host
  // daemon to POST arbitrary LAN/external URLs via --callback.
  if (hasCallbackWebhook && senderRecord) {
    const participantTurn = readSenderParticipantTurn(canonicalFrom);
    if (
      participantTurn
      && participantTurn.hasHumanParticipant !== false
      && participantTurn.actorUserId !== IMCODES_EXTERNAL_CLI_SENDER
    ) {
      return { status: 403, body: { ok: false, error: SEND_CALLBACK_ERRORS.FORBIDDEN_PARTICIPANT } };
    }
  }
  const resolvedSenderArg: SessionRecord | null | 'ambiguous' = senderAuth.kind === 'verified'
    ? senderAuth.session
    : senderAuth.ambiguous
      ? 'ambiguous'
      : null;

  if (body.force === true && (to === '*' || to === '--all' || body.supervision !== undefined)) {
    return { status: 400, body: { ok: false, error: '--force requires one exact non-supervised target session' } };
  }

  // Resolve target (org-subordinate cross-project exemption applies ONLY to ordinary non-stop sends).
  const allowOrgSubordinateDelegation = !commandMode
    && !callbackMode
    && message.trim() !== '/stop'
    && body.supervision === undefined
    && to !== '*'
    && to !== '--all';
  const result = resolveTarget(canonicalFrom, to, resolvedSenderArg, {
    force: body.force === true,
    allowOrgSubordinateDelegation,
  });
  if (!result.ok) {
    return { status: 404, body: { ok: false, error: result.error, available: result.available } };
  }
  if (body.supervision && result.targets.length !== 1) {
    return { status: 400, body: { ok: false, error: 'supervision binding requires one exact target' } };
  }
  if (result.crossProjectForced || result.actualCrossProject) {
    if (message.trim() === '/stop') {
      return {
        status: 403,
        body: {
          ok: false,
          error: result.crossProjectForced
            ? 'cross-project --force cannot be used with /stop'
            : 'cross-project /stop is not allowed',
        },
      };
    }
    if (result.crossProjectForced) {
      logger.info(
        { from: canonicalFrom, target: result.targets[0]?.name, commandMode },
        'Cross-project hook send allowed via --force',
      );
    } else if (result.orgSubordinateDelegation) {
      logger.info(
        { from: canonicalFrom, target: result.targets[0]?.name, commandMode },
        'Cross-project org head delegation allowed without --force',
      );
    }
  }

  // Transport command liveness mandate (CLAUDE.md): `/stop` is a CONTROL
  // command and must take the priority stop path from EVERY ingress — never
  // the ordinary send queue. Without this, `imcodes send <target> "/stop"`
  // (CLI / MCP send_message pipeline) queues "/stop" as an ordinary message
  // behind the running turn and eventually delivers it to the MODEL as text
  // (observed live on 211: deck_cd_w41 answered "/stop isn't available in
  // this environment." while its running turn kept going). Exact-match only:
  // messages that merely contain "/stop" stay ordinary text.
  if (message.trim() === '/stop') {
    // Lazy import — same heavy-module-cycle rationale as handleStop below.
    const { stopSessionNow } = await import('./command-handler.js');
    const stopped: string[] = [];
    const notStopped: string[] = [];
    for (const target of result.targets) {
      if (stopSessionNow(target.name)) stopped.push(target.name);
      else notStopped.push(target.name);
    }
    if (result.targets.length === 1) {
      const target = result.targets[0].name;
      const ok = stopped.length === 1;
      return {
        status: 200,
        body: { ok, stopped: ok, target, ...(ok ? {} : { error: 'session not found or not stoppable' }) },
      };
    }
    return {
      status: 200,
      body: { ok: notStopped.length === 0, stopped, ...(notStopped.length > 0 ? { notStopped } : {}) },
    };
  }

  const rawIdempotencyKey = typeof body.idempotencyKey === 'string' ? body.idempotencyKey.trim() : '';
  const idemCacheKey = rawIdempotencyKey && rawIdempotencyKey.length <= 128 && message.trim() !== '/stop' && result.targets.length === 1
    ? `${canonicalFrom}\0${result.targets[0]!.name}\0${rawIdempotencyKey}`
    : '';
  if (idemCacheKey) {
    const now = Date.now();
    const existing = hookSendIdempotencyCache.get(idemCacheKey);
    if (existing && existing.expiresAt > now) {
      return existing.promise;
    }
    if (existing) hookSendIdempotencyCache.delete(idemCacheKey);
    pruneHookSendIdempotencyCache(now);
    const executeSend = async (): Promise<{ status: number; body: Record<string, unknown> }> => {
      const outcome = await dispatchValidatedHookSend({
        body,
        message,
        commandMode,
        callbackMode,
        hasCallbackWebhook,
        hasCallbackDoc,
        canonicalFrom,
        senderRecord,
        result,
      });
      if (outcome.status < 200 || outcome.status >= 300 || outcome.body.ok !== true) {
        hookSendIdempotencyCache.delete(idemCacheKey);
      }
      return outcome;
    };
    const promise = executeSend();
    hookSendIdempotencyCache.set(idemCacheKey, { expiresAt: now + HOOK_SEND_IDEMPOTENCY_TTL_MS, promise });
    return promise;
  }

  return dispatchValidatedHookSend({
    body,
    message,
    commandMode,
    callbackMode,
    hasCallbackWebhook,
    hasCallbackDoc,
    canonicalFrom,
    senderRecord,
    result,
  });
}

async function dispatchValidatedHookSend(params: {
  body: SendRequest;
  message: string;
  commandMode: boolean;
  callbackMode: boolean;
  hasCallbackWebhook: boolean;
  hasCallbackDoc: boolean;
  canonicalFrom: string;
  senderRecord: SessionRecord | null;
  result: Extract<ResolveResult, { ok: true }>;
}): Promise<{ status: number; body: Record<string, unknown> }> {
  const { body, message, commandMode, callbackMode, hasCallbackWebhook, hasCallbackDoc, canonicalFrom, senderRecord, result } = params;
  // Atomically reserve watcher slots BEFORE rate-limit/dispatch awaits so concurrent
  // webhook requests cannot race past MAX_ACTIVE_WATCHERS. Doc-only sends consume zero slots.
  const callbackReservation = hasCallbackWebhook ? reserveSendCallbackSlots(result.targets.length) : null;
  if (hasCallbackWebhook && !callbackReservation) {
    return { status: 429, body: { ok: false, error: SEND_CALLBACK_ERRORS.CAPACITY_EXCEEDED } };
  }

  // Ordinary messages retain abuse protection. Urgent /stop was handled above
  // on the priority path and must never consume or wait on this bucket.
  if (!checkRateLimit(canonicalFrom)) {
    callbackReservation?.release();
    return { status: 429, body: { ok: false, error: 'rate limit exceeded', retryAfterMs: ordinaryRateLimitRetryAfterMs(canonicalFrom) } };
  }
  // Record only after exact target validation; failed requests do not pollute
  // the ordinary send bucket.
  recordSend(canonicalFrom);

  const projectRoot = senderRecord ? senderRecord.projectDir : null;
  const preparedWatchers = new Map<string, PreparedWatcher>();
  const confirmedTargets = new Set<string>();
  let dispatch;
  try {
    dispatch = await dispatchHookSend({
      from: canonicalFrom,
      targetRecords: result.targets,
      message,
      files: body.files,
      projectRoot,
      senderRecord,
      reply: body.reply === true,
      ...(body.emergency === true || body.enmergency === true || body.enmergacy === true ? { emergency: true } : {}),
      ...(commandMode ? { command: true } : {}),
      ...(hasCallbackDoc && body.callback?.doc ? { callbackDoc: body.callback.doc } : {}),
      ...(hasCallbackDoc && body.callback?.meta !== undefined ? { callbackMeta: body.callback.meta } : {}),
      ...(hasCallbackWebhook ? { hasCallbackWebhook: true } : {}),
      // Force deterministic serial queue delivery for webhook callbacks so turns are never
      // merged via APPEND into an unrelated active turn.
      ...(hasCallbackWebhook
        ? { deliveryMode: MEMORY_MCP_SEND_DELIVERY_MODES.QUEUE }
        : body.deliveryMode
          ? { deliveryMode: body.deliveryMode }
          : {}),
      ...(body.supervision ? { supervision: body.supervision } : {}),
      ...(body.messageId ? { messageId: body.messageId } : {}),
      ...(callbackReservation && body.callback
        ? {
            onBeforeTargetDispatch: ({ target, dispatchId, messageId, now }) => {
              const handle = callbackReservation.prepare({
                callback: body.callback!,
                dispatchId,
                messageId,
                session: target.name,
                ...(target.label ? { label: target.label } : {}),
                startTs: now,
              });
              preparedWatchers.set(messageId, handle);
              return {
                onProcessDelivered: () => handle.markDelivered(),
                onProcessAborted: () => handle.markFailed('queued process message aborted before delivery'),
              };
            },
            onTargetDispatchResult: ({ messageId, status }) => {
              const handle = preparedWatchers.get(messageId);
              if (!handle) return;
              preparedWatchers.delete(messageId);
              if (status === 'failed') {
                handle.cancel();
                return;
              }
              handle.confirm(status);
              confirmedTargets.add(messageId);
            },
          }
        : {}),
    });
  } catch (err) {
    return { status: 400, body: { ok: false, error: (err as Error).message } };
  } finally {
    for (const handle of preparedWatchers.values()) {
      handle.cancel();
    }
    preparedWatchers.clear();
    callbackReservation?.release();
  }

  const callbackRegistered = confirmedTargets.size > 0;
  const callbackFlags = {
    ...(callbackRegistered ? { callbackRegistered: true } : {}),
    ...(hasCallbackDoc ? { callbackDocAttached: true } : {}),
  };

  if (result.targets.length === 1) {
    const target = result.targets[0].name;
    const messageId = dispatch.messages[0]?.messageId;
    if (dispatch.delivered.length === 1) {
      return {
        status: 200,
        body: {
          ok: true,
          delivered: true,
          target,
          dispatchId: dispatch.dispatchId,
          messageId,
          ...callbackFlags,
          ...(dispatch.messages[0]?.delegationId ? { delegationId: dispatch.messages[0].delegationId } : {}),
        },
      };
    }
    if (dispatch.queued.length === 1) {
      return {
        status: 200,
        body: {
          ok: true,
          queued: true,
          target,
          dispatchId: dispatch.dispatchId,
          messageId,
          ...callbackFlags,
          ...(dispatch.messages[0]?.delegationId ? { delegationId: dispatch.messages[0].delegationId } : {}),
        },
      };
    }
    return { status: 500, body: { ok: false, error: dispatch.errors[0] ?? 'dispatch failed' } };
  }

  // Broadcast response
  return {
    status: 200,
    body: {
      ok: dispatch.errors.length === 0,
      delivered: dispatch.delivered,
      queued: dispatch.queued,
      dispatchId: dispatch.dispatchId,
      messages: dispatch.messages,
      ...callbackFlags,
      ...(dispatch.errors.length > 0 ? { errors: dispatch.errors } : {}),
    },
  };
}

// ─── /stop Handler ───────────────────────────────────────────────────────────

interface StopRequest {
  from: string;
  to: string;
}

/**
 * Force-stop the active turn of a resolved sibling target. Mirrors /send target
 * resolution (label/name/type, sibling-scoped, broadcast via "*") but instead of
 * delivering a message it runs stopSessionNow on the priority lane. Used by the
 * send_stop MCP tool so a busy session (which would otherwise just queue a
 * message) can be interrupted.
 */
export async function handleStop(
  body: StopRequest,
  headers: http.IncomingHttpHeaders = {},
): Promise<{ status: number; body: Record<string, unknown> }> {
  const { from, to } = body;
  if (!from || !to) {
    return { status: 400, body: { ok: false, error: 'missing required fields: from, to' } };
  }
  const allSessions = listSessions();
  const senderAuth = resolveVerifiedHookSender(from, headers, allSessions);
  if (senderAuth.kind === 'credential_rejected') {
    warnHookCredentialRejected('/stop', from, headers);
    return { status: 403, body: { ok: false, error: HOOK_SESSION_CREDENTIAL_ERROR } };
  }
  const senderRecord = senderAuth.kind === 'verified' ? senderAuth.session : null;
  const canonicalFrom = senderRecord ? senderRecord.name : from;
  const resolvedSenderArg: SessionRecord | null | 'ambiguous' = senderAuth.kind === 'verified'
    ? senderAuth.session
    : senderAuth.ambiguous
      ? 'ambiguous'
      : null;
  const result = resolveTarget(canonicalFrom, to, resolvedSenderArg);
  if (!result.ok) {
    return { status: 404, body: { ok: false, error: result.error, available: result.available } };
  }
  // Lazy import: command-handler pulls in the whole daemon graph, so importing
  // it eagerly here would create a heavy module cycle (and broke hook-server's
  // own tests). Only loaded when /stop is actually called.
  const { stopSessionNow } = await import('./command-handler.js');
  const stopped: string[] = [];
  const notStopped: string[] = [];
  for (const target of result.targets) {
    if (stopSessionNow(target.name)) stopped.push(target.name);
    else notStopped.push(target.name);
  }

  if (result.targets.length === 1) {
    const target = result.targets[0].name;
    const ok = stopped.length === 1;
    return {
      status: 200,
      body: { ok, stopped: ok, target, ...(ok ? {} : { error: 'session not found or not stoppable' }) },
    };
  }

  return {
    status: 200,
    body: { ok: notStopped.length === 0, stopped, ...(notStopped.length > 0 ? { notStopped } : {}) },
  };
}

// ─── Body Parser ─────────────────────────────────────────────────────────────

function readBody(req: http.IncomingMessage, maxBytes = MAX_BODY_SIZE): Promise<string> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let size = 0;
    let rejected = false;
    req.on('data', (chunk: Buffer) => {
      if (rejected) return;
      size += chunk.length;
      if (size > maxBytes) {
        rejected = true;
        reject(new Error('body too large'));
        req.resume(); // drain remaining data without storing
        return;
      }
      chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
    });
    req.on('end', () => {
      // Decode once after framing is complete. Per-chunk toString() corrupts a
      // valid multi-byte UTF-8 scalar whenever TCP splits inside that scalar.
      if (!rejected) resolve(Buffer.concat(chunks, size).toString('utf8'));
    });
    req.on('error', (err) => {
      if (!rejected) reject(err);
    });
  });
}

// ─── Server ──────────────────────────────────────────────────────────────────

export interface HookServerOptions {
  /** State directory for the endpoint authority pair (`hook-port` +
   *  `hook-authority.json`). Production leaves this unset and uses
   *  `IMCODES_HOME`/`~/.imcodes`.
   *
   *  Tests MUST set it to a temp directory: this is the injection seam whose
   *  absence let eight suites publish over the machine-global record. Setting it
   *  also authorises the write, so the publisher's test-runtime guard does not
   *  suppress a deliberately sandboxed publish. */
  authorityHome?: string;
  /** Rebind + republish the endpoint when the listener is lost without a
   *  `closeHookServer()` request. The daemon sets this; holders that manage the
   *  server's lifetime themselves (tests, embedders) leave it off so a plain
   *  `close()` stays a plain close. */
  rebindOnListenerLoss?: boolean;
  /** Overrides for the bounded rebind retry (see `HOOK_REBIND_RETRY`). */
  rebindRetry?: { maxAttempts?: number; baseDelayMs?: number; capDelayMs?: number };
  /** Test seam performing the owner-fenced authority publication. Injected so a
   *  transient publish failure can be reproduced deterministically: `fs` is an
   *  ESM namespace and cannot be spied on, and a chmod race is timing-dependent.
   *  Production leaves it unset. */
  publishRecord?: (port: number, context: string, home?: string) => Promise<PublishAttempt>;
  /** Test seam performing the actual `listen`. Injected so the bounded rebind
   *  retry can be driven deterministically instead of racing the OS for ports;
   *  a real `EADDRINUSE` sequence is otherwise impossible to reproduce reliably.
   *  Tests may bind port `0` to let the OS allocate an isolated endpoint; the
   *  server always derives the authoritative port from the resulting listener.
   *  MUST reject with `code: 'EADDRINUSE'` to mean "try the next port". */
  bindListener?: (server: http.Server, port: number) => Promise<void>;
  /** Test seam; production lazily binds the daemon-local memory handlers. */
  invokeMemoryMcpTool?: (
    caller: McpRuntimeCaller,
    tool: MemoryMcpDaemonToolName,
    input?: unknown,
  ) => Promise<Record<string, unknown>>;
  /** Test seam; production executes execution_pool_get/set against daemon-local supervisor defaults cache. */
  invokeExecutionPoolMcpTool?: (
    caller: McpRuntimeCaller,
    tool: ExecutionPoolMcpToolName,
    input?: unknown,
  ) => Promise<Record<string, unknown>>;
  /** Test seam; production executes p2p_* inside the daemon where activeRuns & ServerLink live. */
  invokeP2pMcpTool?: (
    caller: McpRuntimeCaller,
    tool: P2pMcpToolName,
    input?: unknown,
  ) => Promise<Record<string, unknown>>;
  /** Test seam; production dynamically imports `./memory-mcp-http.js` on the first `/mcp` request. */
  loadMemoryMcpHttp?: () => Promise<Pick<typeof import('./memory-mcp-http.js'), 'createMemoryMcpHttpHandler'>>;
  /** Exact ServerLink identity injected by the daemon, never by the MCP child. */
  memoryMcpServerId?: string;
  /** Test seam; production is closeSessionOnBehalf (the daemon decides who may close what). */
  closeSession?: (callerSessionName: string, request: import('../../shared/session-close.js').SessionCloseRequest) => Promise<import('../../shared/session-close.js').SessionCloseResult>;
  /** Test seam; production is renameSessionFromMcp. */
  renameSession?: (callerSessionName: string, request: { target?: string; label: unknown }) => Promise<import('../../shared/session-mcp-control.js').SessionRenameResult>;
  /** Test seam; production is setSubSessionPinOnDaemon. */
  setSubSessionPin?: (callerSessionName: string, request: { target?: string; pinned: unknown }) => Promise<import('../../shared/subsession-pin.js').SubSessionPinResponse>;
  /** Test seam; production is executeAdvisoryCouncilManage. */
  manageAdvisoryCouncil?: (callerSessionName: string, request: import('./advisory-council-provision.js').AdvisoryCouncilManageInput) => Promise<import('./advisory-council-provision.js').AdvisoryCouncilManageResult>;
  /** Test seam; production is provisionDepartmentOnDaemon. */
  provisionDepartment?: (callerSessionName: string, request: import('./org-units-provision.js').ProvisionDepartmentInput) => Promise<import('./org-units-provision.js').ProvisionDepartmentResult>;
  /** Test seam; production is createMainSessionFromMcp. */
  createSession?: (callerSessionName: string, request: import('../../shared/session-mcp-control.js').SessionCreateRequest) => Promise<import('../../shared/session-mcp-control.js').SessionCreateResult>;
  /** Test seam; production schedules the command-handler's exclusive relaunch. */
  restartSession?: (sessionName: string, options: { reset: boolean }) => Promise<boolean> | boolean;
  /** Test seams for the session model MCP tools. */
  listSessionModels?: (sessionName: string) => Promise<import('../../shared/session-model-control.js').SessionModelListResult>;
  switchSessionModel?: (sessionName: string, model?: string, thinking?: string) => Promise<import('../../shared/session-model-control.js').SessionModelSwitchResult | import('../../shared/session-model-control.js').SessionThinkingSwitchResult>;
  /** Test seam for live host CLI-control authoritative verification without touching local config files. */
  verifyCliControl?: () => Promise<CliControlVerifyResult>;
  /** Test seam overriding the local `server.json` token used to authorize `/session-identity/report`. */
  sessionIdentityReportToken?: string;
  /** Test seam for forwarding validated `/session-identity/report` payloads to ServerLink. */
  forwardSessionIdentityReport?: (
    report: Record<string, unknown>,
  ) => void | SessionIdentityReportAck | null | Promise<void | SessionIdentityReportAck | null>;
  /** Test seam overriding the live `MiniAppsRuntimeManager` for `/mini-apps/rpc`. */
  manageMiniApps?: (request: Record<string, unknown>) => Promise<MiniAppsRpcResponse>;
}

function readHookBearerOrHeaderToken(headers: http.IncomingHttpHeaders): string | null {
  const explicit = headers[SESSION_IDENTITY_HOOK_TOKEN_HEADER];
  const explicitVal = (Array.isArray(explicit) ? explicit[0] : explicit)?.trim();
  if (explicitVal) return explicitVal;
  const auth = headers.authorization;
  const authVal = (Array.isArray(auth) ? auth[0] : auth)?.trim();
  if (authVal && /^bearer\s+/i.test(authVal)) {
    const token = authVal.slice(7).trim();
    if (token) return token;
  }
  return null;
}

function validateSessionIdentityReportPayload(raw: unknown): Record<string, unknown> | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const record = raw as Record<string, unknown>;
  const source = record.source === 'web' || record.source === 'mcp' ? record.source : undefined;
  let sourceFile: string | undefined;
  if (record.sourceFile !== undefined) {
    if (typeof record.sourceFile !== 'string') return null;
    const trimmedSourceFile = record.sourceFile.trim();
    if (
      Array.from(trimmedSourceFile).length > SESSION_IDENTITY_SOURCE_FILE_MAX_CHARS
      || /[\u0000-\u001f\u007f]/u.test(record.sourceFile)
    ) {
      return null;
    }
    sourceFile = trimmedSourceFile;
  }
function parseOptionalIdentityReportGuardFields(record: Record<string, unknown>): Record<string, unknown> {
  const extra: Record<string, unknown> = {};
  if (typeof record.requestId === 'string') {
    const reqId = record.requestId.trim();
    if (reqId && reqId.length <= 128 && !/[\u0000-\u001f\u007f]/u.test(reqId)) {
      extra.requestId = reqId;
    }
  }
  if (record.baseContentHash === null) {
    extra.baseContentHash = null;
  } else if (typeof record.baseContentHash === 'string') {
    const trimmed = record.baseContentHash.trim();
    if (!trimmed) {
      extra.baseContentHash = null;
    } else if (trimmed.length <= 128 && !/[\u0000-\u001f\u007f]/u.test(trimmed)) {
      extra.baseContentHash = trimmed;
    }
  }
  if (record.baseRevision === null) {
    extra.baseRevision = null;
  } else if (typeof record.baseRevision === 'number' && Number.isFinite(record.baseRevision) && record.baseRevision >= 0) {
    extra.baseRevision = Math.trunc(record.baseRevision);
  }
  if (record.mode === SESSION_IDENTITY_SET_MODES.MERGE || record.mode === SESSION_IDENTITY_SET_MODES.COMPRESS) {
    extra.mode = record.mode as SessionIdentitySetMode;
  }
  for (const field of ['changeSummary', 'changeReason', 'keptSummary', 'removedSummary', 'clearReason', 'previousContentReview'] as const) {
    if (typeof record[field] === 'string') {
      const trimmed = record[field].trim().slice(0, SESSION_IDENTITY_CHANGE_SUMMARY_MAX_CHARS);
      if (trimmed) extra[field] = trimmed;
    }
  }
  if (Array.isArray(record.addRules) && record.addRules.length > 0 && record.addRules.length <= 50 && record.addRules.every((r) => typeof r === 'string')) {
    extra.addRules = record.addRules;
  }
  if (
    record.internalManagedBlock === SESSION_IDENTITY_INTERNAL_MANAGED_BLOCKS.COLLAB_TOPOLOGY
    || record.internalManagedBlock === SESSION_IDENTITY_INTERNAL_MANAGED_BLOCKS.PROJECT_PREFERENCES
  ) {
    extra.internalManagedBlock = record.internalManagedBlock as SessionIdentityInternalManagedBlock;
  }
  return extra;
}

  switch (record.type) {
    case SESSION_IDENTITY_WS.USER_REPORT: {
      const guardFields = parseOptionalIdentityReportGuardFields(record);
      if (record.deleted === true) {
        return {
          type: SESSION_IDENTITY_WS.USER_REPORT,
          deleted: true,
          ...(source ? { source } : {}),
          ...guardFields,
        };
      }
      if (typeof record.content !== 'string' && !Array.isArray(guardFields.addRules)) return null;
      if (typeof record.content === 'string' && sessionIdentityContentError(record.content, SESSION_IDENTITY_SCOPES.USER) !== null) return null;
      return {
        type: SESSION_IDENTITY_WS.USER_REPORT,
        ...(typeof record.content === 'string' ? { content: record.content } : {}),
        ...(source ? { source } : {}),
        ...(sourceFile !== undefined ? { sourceFile } : {}),
        ...guardFields,
      };
    }
    case SESSION_IDENTITY_WS.PROJECT_REPORT: {
      const guardFields = parseOptionalIdentityReportGuardFields(record);
      const scopeKey = typeof record.scopeKey === 'string' ? record.scopeKey.trim() : '';
      if (
        !scopeKey
        || sessionIdentityScopeKeyError(SESSION_IDENTITY_SCOPES.PROJECT, scopeKey) !== null
        || isLocalProjectIdentityOverrideKey(scopeKey)
        || !isCanonicalProjectIdentityKey(scopeKey)
      ) {
        return null;
      }
      if (record.deleted === true) {
        return {
          type: SESSION_IDENTITY_WS.PROJECT_REPORT,
          scopeKey,
          deleted: true,
          ...(source ? { source } : {}),
          ...guardFields,
        };
      }
      if (typeof record.content !== 'string' && !Array.isArray(guardFields.addRules)) return null;
      if (typeof record.content === 'string' && sessionIdentityContentError(record.content, SESSION_IDENTITY_SCOPES.PROJECT) !== null) return null;
      return {
        type: SESSION_IDENTITY_WS.PROJECT_REPORT,
        scopeKey,
        ...(typeof record.content === 'string' ? { content: record.content } : {}),
        ...(source ? { source } : {}),
        ...(sourceFile !== undefined ? { sourceFile } : {}),
        ...guardFields,
      };
    }
    case SESSION_IDENTITY_WS.LOCAL_REPORT: {
      const scope = record.scope === SESSION_IDENTITY_SCOPES.SESSION || record.scope === SESSION_IDENTITY_SCOPES.PAIR
        ? record.scope
        : null;
      const scopeKey = typeof record.scopeKey === 'string' ? record.scopeKey.trim() : '';
      if (!scope || !scopeKey || sessionIdentityScopeKeyError(scope, scopeKey) !== null) return null;
      if (record.deleted === true) {
        return {
          type: SESSION_IDENTITY_WS.LOCAL_REPORT,
          scope,
          scopeKey,
          deleted: true,
          ...(source ? { source } : {}),
        };
      }
      if (
        typeof record.contentHash !== 'string'
        || !record.contentHash
        || typeof record.contentLength !== 'number'
        || !Number.isFinite(record.contentLength)
        || record.contentLength < 0
        || record.contentLength > sessionIdentityMaxChars(scope)
      ) {
        return null;
      }
      return {
        type: SESSION_IDENTITY_WS.LOCAL_REPORT,
        scope,
        scopeKey,
        contentHash: record.contentHash,
        contentLength: record.contentLength,
        ...(typeof record.revision === 'number' && Number.isFinite(record.revision) ? { revision: record.revision } : {}),
        ...(typeof record.updatedAt === 'number' && Number.isFinite(record.updatedAt) ? { updatedAt: record.updatedAt } : {}),
        ...(source ? { source } : {}),
        ...(sourceFile !== undefined ? { sourceFile } : {}),
      };
    }
    default:
      return null;
  }
}

async function resolveLiveSessionSharedMachineAuthority(params: {
  sessionName: string;
  expectedInstanceId?: string;
  expectedRuntimeEpoch?: string;
}) {
  if (!params.sessionName) {
    return { ok: false as const };
  }
  const { getTransportRuntime } = await import('../agent/session-manager.js');
  const session = getSession(params.sessionName);
  if (
    !session
    || session.state === 'stopped'
    || typeof session.sessionInstanceId !== 'string'
    || !session.sessionInstanceId
    || typeof session.runtimeEpoch !== 'string'
    || !session.runtimeEpoch
    || (params.expectedInstanceId !== undefined && params.expectedInstanceId !== session.sessionInstanceId)
    || (params.expectedRuntimeEpoch !== undefined && params.expectedRuntimeEpoch !== session.runtimeEpoch)
  ) {
    return { ok: false as const };
  }
  const runtime = getTransportRuntime(session.name);
  const resolved = resolveSessionEffectiveSharedMachineAuthority({
    sessionName: session.name,
    identity: {
      sessionInstanceId: session.sessionInstanceId,
      runtimeEpoch: session.runtimeEpoch,
    },
    sessionRunning: session.state === 'running',
    now: Date.now(),
    runtime,
  });
  return { ok: true as const, session, runtime, resolved };
}

function createDaemonSessionSharedMachineAuthorityLoader(
  caller: McpRuntimeCaller,
  _verifyCliControl?: () => Promise<CliControlVerifyResult>,
): () => Promise<string | null> {
  const sessionName = caller.sessionName?.trim() ?? '';
  const hasCallerRuntimeBinding = caller.sessionInstanceId !== undefined || caller.runtimeEpoch !== undefined;
  const initialSession = !hasCallerRuntimeBinding && sessionName ? getSession(sessionName) : null;
  const boundInstanceId = hasCallerRuntimeBinding
    ? (caller.sessionInstanceId?.trim() ?? '')
    : (typeof initialSession?.sessionInstanceId === 'string' && initialSession.sessionInstanceId
        ? initialSession.sessionInstanceId
        : '');
  const boundRuntimeEpoch = hasCallerRuntimeBinding
    ? (caller.runtimeEpoch?.trim() ?? '')
    : (typeof initialSession?.runtimeEpoch === 'string' && initialSession.runtimeEpoch
        ? initialSession.runtimeEpoch
        : '');
  return async () => {
    if (!sessionName || !boundInstanceId || !boundRuntimeEpoch) {
      throw new Error('shared_machine_authority_unavailable');
    }
    const live = await resolveLiveSessionSharedMachineAuthority({
      sessionName,
      expectedInstanceId: boundInstanceId,
      expectedRuntimeEpoch: boundRuntimeEpoch,
    });
    if (!live.ok) {
      throw new Error('shared_machine_authority_unavailable');
    }
    return live.resolved.authority ?? null;
  };
}

async function refreshLiveSessionSharedMachineAuthority(params: {
  sessionName: string;
  expectedInstanceId?: string;
  expectedRuntimeEpoch?: string;
  usedAuthority: string | null;
  verifyCliControl?: () => Promise<CliControlVerifyResult>;
}) {
  if (!params.sessionName) return { ok: false as const };
  const { getTransportRuntime, scrubTransportRuntimeOwnerAuthorityForTree } = await import('../agent/session-manager.js');
  const { getTaskPairStore } = await import('./task-pairs/store.js');
  const readVerifiedRuntime = () => {
    const session = getSession(params.sessionName);
    if (
      !session
      || session.state === 'stopped'
      || typeof session.sessionInstanceId !== 'string'
      || !session.sessionInstanceId
      || typeof session.runtimeEpoch !== 'string'
      || !session.runtimeEpoch
      || (params.expectedInstanceId !== undefined && params.expectedInstanceId !== session.sessionInstanceId)
      || (params.expectedRuntimeEpoch !== undefined && params.expectedRuntimeEpoch !== session.runtimeEpoch)
    ) {
      return { ok: false as const };
    }
    return {
      ok: true as const,
      identity: {
        sessionInstanceId: session.sessionInstanceId,
        runtimeEpoch: session.runtimeEpoch,
      },
      sessionRunning: session.state === 'running',
      runtime: getTransportRuntime(session.name),
    };
  };
  const initialRuntime = readVerifiedRuntime();
  if (!initialRuntime.ok) {
    return { ok: false as const };
  }
  const result = await refreshOwnerTurnAuthorityForSession({
    sessionName: params.sessionName,
    identity: initialRuntime.identity,
    usedAuthority: params.usedAuthority,
    sessionRunning: initialRuntime.sessionRunning,
    runtime: initialRuntime.runtime,
    getRuntime: getTransportRuntime,
    verifyRuntimeIdentity: readVerifiedRuntime,
    scrubOwnerAuthorityToken: (rootSessionName, usedAuthority) => {
      scrubTransportRuntimeOwnerAuthorityForTree(rootSessionName, usedAuthority);
      try {
        getTaskPairStore().evictInMemoryOwnerAuthority(usedAuthority);
      } catch {
        // Task-pair store may not be open in isolated hook-server tests.
      }
    },
    ...(params.verifyCliControl ? { verifyCliControl: params.verifyCliControl } : {}),
  });
  return { ok: true as const, result };
}

function createDaemonSessionSharedMachineAuthorityRefresher(
  caller: McpRuntimeCaller,
  verifyCliControl?: () => Promise<CliControlVerifyResult>,
) {
  const sessionName = caller.sessionName?.trim() ?? '';
  const hasCallerRuntimeBinding = caller.sessionInstanceId !== undefined || caller.runtimeEpoch !== undefined;
  const initialSession = !hasCallerRuntimeBinding && sessionName ? getSession(sessionName) : null;
  const boundInstanceId = hasCallerRuntimeBinding
    ? (caller.sessionInstanceId?.trim() ?? '')
    : (typeof initialSession?.sessionInstanceId === 'string' && initialSession.sessionInstanceId
        ? initialSession.sessionInstanceId
        : '');
  const boundRuntimeEpoch = hasCallerRuntimeBinding
    ? (caller.runtimeEpoch?.trim() ?? '')
    : (typeof initialSession?.runtimeEpoch === 'string' && initialSession.runtimeEpoch
        ? initialSession.runtimeEpoch
        : '');
  return async (usedAuthority: string | null) => {
    if (!sessionName || !boundInstanceId || !boundRuntimeEpoch) {
      return { retry: false as const, reason: SHARED_MACHINE_AUTHORITY_STALE_RUNTIME_ERROR };
    }
    const refreshed = await refreshLiveSessionSharedMachineAuthority({
      sessionName,
      expectedInstanceId: boundInstanceId,
      expectedRuntimeEpoch: boundRuntimeEpoch,
      usedAuthority,
      ...(verifyCliControl ? { verifyCliControl } : {}),
    });
    if (!refreshed.ok) {
      return { retry: false as const, reason: SHARED_MACHINE_AUTHORITY_STALE_RUNTIME_ERROR };
    }
    return refreshed.result;
  };
}

export async function invokeDaemonMemoryMcpTool(
  caller: McpRuntimeCaller,
  tool: MemoryMcpDaemonToolName,
  input?: unknown,
  opts?: { verifyCliControl?: () => Promise<CliControlVerifyResult> },
): Promise<Record<string, unknown>> {
  const loadSharedMachineAuthority = createDaemonSessionSharedMachineAuthorityLoader(caller, opts?.verifyCliControl);
  const refreshSharedMachineAuthority = createDaemonSessionSharedMachineAuthorityRefresher(caller, opts?.verifyCliControl);
  const [{ createMemoryMcpToolHandlers }, { withPairsLegacyTools }] = await Promise.all([
    import('./memory-mcp-tools.js'),
    import('./task-pairs/legacy-tools.js'),
  ]);
  const handlers = createMemoryMcpToolHandlers(caller, {
    cronOptions: { loadSharedMachineAuthority, refreshSharedMachineAuthority },
    memorySearchOptions: { loadSharedMachineAuthority, refreshSharedMachineAuthority },
    orchestratorDeps: { loadSharedMachineAuthority, refreshSharedMachineAuthority },
  });
  return withPairsLegacyTools(caller.sessionName, handlers)[tool](input) as Promise<Record<string, unknown>>;
}

async function invokeDaemonExecutionPoolMcpTool(
  caller: McpRuntimeCaller,
  tool: ExecutionPoolMcpToolName,
  input?: unknown,
  opts?: { verifyCliControl?: () => Promise<CliControlVerifyResult> },
): Promise<Record<string, unknown>> {
  const [
    { createExecutionPoolMcpToolHandlers, createSupervisorDefaultsExecutionPoolDeps },
    { createSupervisionMcpToolDeps },
    { probeExecutionPoolSdks },
  ] = await Promise.all([
    import('./execution-pool-mcp-tools.js'),
    import('./supervision-registry-port.js'),
    import('./sdk-execution-pool-probe.js'),
  ]);
  const supervisionDeps = createSupervisionMcpToolDeps();
  const defaultsOptions = {
    loadSharedMachineAuthority: createDaemonSessionSharedMachineAuthorityLoader(caller, opts?.verifyCliControl),
    refreshSharedMachineAuthority: createDaemonSessionSharedMachineAuthorityRefresher(caller, opts?.verifyCliControl),
  };
  const handlers = createExecutionPoolMcpToolHandlers(caller, {
    ...createSupervisorDefaultsExecutionPoolDeps(defaultsOptions),
    isProjectBrain: supervisionDeps.isProjectBrain,
    probeSdks: (runtimeCaller) => probeExecutionPoolSdks({ callerSessionName: runtimeCaller.sessionName ?? undefined }),
    switchMatchingSessions: async (params) => {
      const { switchMatchingPoolSubSessions } = await import('./execution-pool-session-switch.js');
      return switchMatchingPoolSubSessions(params);
    },
  });
  return handlers[tool](input);
}

async function invokeDaemonP2pMcpTool(
  caller: McpRuntimeCaller,
  tool: P2pMcpToolName,
  input?: unknown,
): Promise<Record<string, unknown>> {
  const [{ createP2pMcpToolHandlers }, { createSupervisionMcpToolDeps }] = await Promise.all([
    import('./p2p-mcp-tools.js'),
    import('./supervision-registry-port.js'),
  ]);
  const supervisionDeps = createSupervisionMcpToolDeps();
  const handlers = createP2pMcpToolHandlers(caller, {
    isProjectBrain: supervisionDeps.isProjectBrain,
  });
  return handlers[tool](input);
}

export async function startHookServer(
  onHook: HookCallback,
  options: HookServerOptions = {},
): Promise<{ server: http.Server; port: number }> {
  const preferredPort = loadPreferredPort(options.authorityHome);
  // `activeHookPort` is the production singleton used by hook writers, but a
  // test process can own multiple hook servers concurrently. Keep the route's
  // identity on the instance so one server can never advertise another
  // server's port when starts overlap.
  let boundPort = preferredPort;
  let memoryMcpHttp: MemoryMcpHttpHandler | null = null;
  let memoryMcpHttpPromise: Promise<MemoryMcpHttpHandler | null> | null = null;
  let memoryMcpHttpClosed = false;
  let listenerBound = false;
  let rebinding = false;

  const isTerminalCloseOrClosed = (): boolean =>
    memoryMcpHttpClosed
    || intentionallyClosing.has(server)
    || (listenerBound && !rebinding && !options.rebindOnListenerLoss && !server.listening);

  const getMemoryMcpHttpHandler = async (): Promise<MemoryMcpHttpHandler | null> => {
    if (isTerminalCloseOrClosed()) {
      memoryMcpHttpClosed = true;
      return null;
    }
    if (memoryMcpHttp) return memoryMcpHttp;
    if (!memoryMcpHttpPromise) {
      memoryMcpHttpPromise = (async () => {
        const loader = options.loadMemoryMcpHttp ?? (() => import('./memory-mcp-http.js'));
        const { createMemoryMcpHttpHandler } = await loader();
        if (isTerminalCloseOrClosed()) {
          memoryMcpHttpClosed = true;
          return null;
        }
        const handler = createMemoryMcpHttpHandler({
          port: () => boundPort,
          memoryMcpServerId: options.memoryMcpServerId,
          invokeMemoryMcpTool: options.invokeMemoryMcpTool ?? ((caller, tool, input) => invokeDaemonMemoryMcpTool(
            caller,
            tool,
            input,
            options.verifyCliControl ? { verifyCliControl: options.verifyCliControl } : undefined,
          )),
          ...(options.verifyCliControl ? { verifyCliControl: options.verifyCliControl } : {}),
        });
        if (isTerminalCloseOrClosed()) {
          memoryMcpHttpClosed = true;
          await handler.closeAll().catch(() => {});
          return null;
        }
        memoryMcpHttp = handler;
        return handler;
      })().catch((err) => {
        memoryMcpHttpPromise = null;
        throw err;
      });
    }
    return await memoryMcpHttpPromise;
  };

  const resetMemoryMcpHttpSessions = async (): Promise<void> => {
    if (memoryMcpHttp) {
      await memoryMcpHttp.resetSessions().catch(() => {});
      return;
    }
    if (memoryMcpHttpPromise) {
      const handler = await memoryMcpHttpPromise.catch(() => null);
      await handler?.resetSessions().catch(() => {});
    }
  };

  const closeMemoryMcpHttp = async (): Promise<void> => {
    memoryMcpHttpClosed = true;
    if (memoryMcpHttp) {
      await memoryMcpHttp.closeAll().catch(() => {});
      return;
    }
    if (memoryMcpHttpPromise) {
      const handler = await memoryMcpHttpPromise.catch(() => null);
      await handler?.closeAll().catch(() => {});
    }
  };

  const server = http.createServer(async (req, res) => {
    try {
    const urlPath = (req.url ?? '').split('?', 1)[0];
    const isMemoryMcpHttp = urlPath === MEMORY_MCP_HTTP_PATH;
    if (isMemoryMcpHttp) {
      if (req.method !== 'POST' && req.method !== 'GET' && req.method !== 'DELETE') {
        res.writeHead(405, { 'Allow': 'GET, POST, DELETE' });
        res.end();
        return;
      }
    } else if (req.method !== 'POST') {
      res.writeHead(404);
      res.end();
      return;
    }
    // A browser page (DNS rebinding, a cross-site POST) is not a local program: see hook-request-guard.ts.
    if (!isLocalHookRequest(req.headers)) {
      res.writeHead(403, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: false, error: 'hook_request_not_local' }));
      return;
    }

    const url = req.url;

    // A name in `x-imcodes-session` is only a claim: a session launched with a hook credential must present it (body `from` claims are
    // checked the same way on the routes that read one).
    const claimedHeader = req.headers['x-imcodes-session'];
    const rejectUnverifiedClaim = (claimed: string | undefined): boolean => {
      const resolved = claimed ? resolveSenderRecord(claimed, listSessions()) : null;
      const canonicalClaim = resolved && resolved !== 'ambiguous' ? resolved.name : claimed;
      if (hookClaimAllowed(canonicalClaim, req.headers)) return false;
      warnHookCredentialRejected(url ?? 'unknown', canonicalClaim ?? claimed, req.headers);
      res.writeHead(403, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: false, error: HOOK_SESSION_CREDENTIAL_ERROR }));
      return true;
    };
    if (rejectUnverifiedClaim(Array.isArray(claimedHeader) ? claimedHeader[0] : claimedHeader)) return;

    if (isMemoryMcpHttp) {
      let handler: MemoryMcpHttpHandler | null;
      try {
        handler = await getMemoryMcpHttpHandler();
      } catch (error) {
        if (!res.headersSent) {
          res.writeHead(503, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({
            ok: false,
            error: 'memory_mcp_http_unavailable',
            message: error instanceof Error ? error.message : String(error),
          }));
        }
        return;
      }
      if (!handler) {
        if (!res.headersSent) {
          res.writeHead(503, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ ok: false, error: 'memory_mcp_http_shutting_down' }));
        }
        return;
      }
      await handler.handleRequest(req, res);
      return;
    }

    // Owner verification. Unauthenticated on purpose: every local client (the
    // stdio MCP child, `imcodes send`, the peer-audit CLI) must be able to ask
    // "who owns this port?" BEFORE it has any session/server credential. The
    // payload is loopback-only and carries no secret - just the process
    // identity already written to the on-disk record.
    if (url === HOOK_IDENTITY_HOOK_PATH) {
      const identity: HookIdentityResponse = {
        version: HOOK_AUTHORITY_RECORD_VERSION,
        port: boundPort,
        pid: hookOwnerIdentity.pid,
        startToken: hookOwnerIdentity.startToken,
      };
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(identity));
      return;
    }

    if (urlPath === CRON_PRECHECK_CALLBACK_PATH && req.method === 'POST') {
      const remoteAddr = req.socket?.remoteAddress;
      const isLoopbackSocket = !remoteAddr
        || remoteAddr === '127.0.0.1'
        || remoteAddr === '::1'
        || remoteAddr === '::ffff:127.0.0.1';
      if (!isLoopbackSocket) {
        res.writeHead(403, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: false, error: 'hook_request_not_local' }));
        return;
      }
      const authHeader = req.headers.authorization;
      const authVal = (Array.isArray(authHeader) ? authHeader[0] : authHeader)?.trim() ?? '';
      const bearerMatch = /^Bearer\s+(\S+)$/i.exec(authVal);
      if (!bearerMatch?.[1]) {
        res.writeHead(401, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: false, error: 'missing_callback_token' }));
        return;
      }
      let parsedBody: unknown;
      try {
        const rawBody = await readBody(req, CRON_PRECHECK_DEFAULTS.MAX_CALLBACK_BODY_BYTES);
        parsedBody = JSON.parse(rawBody || '{}');
      } catch (err) {
        const msg = (err as Error).message;
        const status = msg === 'body too large' ? 413 : 400;
        res.writeHead(status, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: false, error: status === 413 ? 'request body too large' : 'invalid_json_body' }));
        return;
      }
      const result = await handleCronPreCheckCallbackRequest({
        token: bearerMatch[1],
        payload: parsedBody,
      });
      res.writeHead(result.status, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(result));
      return;
    }

    if (url === '/daemon/embedding' && req.method === 'POST') {
      try {
        const body = JSON.parse(await readBody(req, 256 * 1024)) as { text?: unknown; texts?: unknown };
        const { isMemoryDaemonEnabled } = await import('../store/memory-daemon-switch.js');
        if (!isMemoryDaemonEnabled()) {
          const count = typeof body.text === 'string' && body.text ? 1 : Array.isArray(body.texts) ? body.texts.filter((t): t is string => typeof t === 'string').length : 0;
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify(Array.isArray(body.texts) ? { ok: true, embeddings: Array.from({ length: count }, () => null) } : { ok: true, embedding: null }));
          return;
        }
        const { generateEmbeddingDirect, generateEmbeddingsDirect } = await import('../context/embedding.js');
        if (typeof body.text === 'string' && body.text) {
          const vec = await generateEmbeddingDirect(body.text);
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ ok: true, embedding: vec ? Array.from(vec) : null }));
          return;
        }
        if (Array.isArray(body.texts)) {
          const texts = body.texts.filter((t): t is string => typeof t === 'string');
          const vecs = await generateEmbeddingsDirect(texts);
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ ok: true, embeddings: vecs.map((v) => (v ? Array.from(v) : null)) }));
          return;
        }
        res.writeHead(400, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: false, error: 'text_or_texts_required' }));
      } catch (err) {
        res.writeHead(500, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: false, error: err instanceof Error ? err.message : String(err) }));
      }
      return;
    }

    if (urlPath === MINI_APPS_HOOK_PATH) {
      await handleMiniAppsHookRequest(req, res, {
        authorityHome: options.authorityHome,
        expectedToken: options.sessionIdentityReportToken,
        readBody,
        readToken: readHookBearerOrHeaderToken,
        isParticipantTurn: (sessionName) => readSenderParticipantTurn(sessionName) !== null,
        manageMiniApps: options.manageMiniApps,
      });
      return;
    }

    if (urlPath === SESSION_IDENTITY_REPORT_HOOK_PATH) {
      const senderHeader = req.headers['x-imcodes-session'];
      const senderSessionName = (Array.isArray(senderHeader) ? senderHeader[0] : senderHeader)?.trim() || undefined;
      const expectedToken = options.sessionIdentityReportToken ?? readLocalDaemonServerToken(options.authorityHome);
      const presentedToken = readHookBearerOrHeaderToken(req.headers);
      const tokenAuthorized = Boolean(
        expectedToken
        && presentedToken
        && sameHookCredential(expectedToken, presentedToken),
      );
      const sessionAuthorized = Boolean(senderSessionName && hookCredentialMatches(senderSessionName, req.headers));
      if (!tokenAuthorized && !sessionAuthorized) {
        res.writeHead(403, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: false, error: 'session_identity_report_unauthorized' }));
        return;
      }
      try {
        const parsed = JSON.parse(await readBody(req, SESSION_IDENTITY_REPORT_MAX_BODY_BYTES)) as unknown;
        const validated = validateSessionIdentityReportPayload(parsed);
        if (!validated) {
          res.writeHead(400, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ ok: false, error: 'session_identity_report_invalid' }));
          return;
        }
        const blockedSharedHostReport = isDaemonHostConfirmedShared()
          && (validated.type === SESSION_IDENTITY_WS.USER_REPORT || validated.type === SESSION_IDENTITY_WS.PROJECT_REPORT);
        const forward = blockedSharedHostReport ? null : (options.forwardSessionIdentityReport ?? getSessionIdentityReportSender());
        if (forward) {
          const ack = await forward(validated);
          if (ack && typeof ack === 'object' && 'status' in ack) {
            res.writeHead(200, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ ok: ack.ok, forwarded: true, ack }));
            return;
          }
          if (ack === null && typeof validated.requestId === 'string') {
            res.writeHead(200, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ ok: false, forwarded: false, ack: null }));
            return;
          }
        }
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: true, forwarded: Boolean(forward) }));
      } catch (err) {
        const msg = (err as Error).message;
        const status = msg === 'body too large' ? 413 : 400;
        res.writeHead(status, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: false, error: status === 413 ? 'request body too large' : 'bad request' }));
      }
      return;
    }

    if (url === MEMORY_MCP_DAEMON_RPC_PATH) {
      const senderHeader = req.headers['x-imcodes-session'];
      const senderSessionName = Array.isArray(senderHeader) ? senderHeader[0] : senderHeader;
      const initialSession = senderSessionName ? getSession(senderSessionName) : null;
      if (!initialSession || initialSession.state === 'stopped') {
        res.writeHead(403, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: false, error: 'daemon_memory_worker_identity_unavailable' }));
        return;
      }
      try {
        const body = JSON.parse(await readBody(req, MEMORY_MCP_DAEMON_RPC_MAX_BODY_BYTES)) as Record<string, unknown>;
        const initialCheck = validateHookRuntimeSession(senderSessionName, body, 'daemon_memory_worker_identity_unavailable');
        if (!initialCheck.ok) {
          res.writeHead(initialCheck.status, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ ok: false, error: initialCheck.error }));
          return;
        }
        if (!isMemoryMcpDaemonToolName(body.tool)) {
          res.writeHead(400, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ ok: false, error: 'daemon_memory_worker_tool_forbidden' }));
          return;
        }
        const participantTurn = await readEffectiveHookParticipantTurn(initialCheck.session.name, options.verifyCliControl);
        const postCheck = validateHookRuntimeSession(senderSessionName, body, 'daemon_memory_worker_identity_unavailable');
        if (!postCheck.ok) {
          res.writeHead(postCheck.status, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ ok: false, error: postCheck.error }));
          return;
        }
        const callerCtx = resolveSessionMcpCallerContext({
          session: postCheck.session,
          requestedServerId: typeof body.serverId === 'string' ? body.serverId : undefined,
          daemonServerId: options.memoryMcpServerId,
          transport: 'in_process',
          fallbackToDaemonServerId: false,
        });
        if (!callerCtx.ok) {
          res.writeHead(callerCtx.status, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ ok: false, error: callerCtx.error }));
          return;
        }
        // Strictly user-personal preference writes stay isolated from shared-session participant turns;
        // memory read/write tools are scoped to the participant actor identity rather than owner-private storage,
        // while server, session, identity, history, pair, and send operations match owner parity.
        if (body.tool === MEMORY_MCP_TOOL_NAMES.SAVE_PREFERENCE && participantTurn) {
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({
            ok: true,
            result: {
              status: 'error',
              reason: MCP_ERROR_REASONS.SCOPE_FORBIDDEN,
              message: 'personal preference tools are not available during a shared-session participant turn',
            },
          }));
          return;
        }
        const caller = scopeMemoryCallerForParticipantTurn(callerCtx.caller, participantTurn, body.tool);
        const invoke = options.invokeMemoryMcpTool ?? invokeDaemonMemoryMcpTool;
        const result = options.invokeMemoryMcpTool
          ? await invoke(caller, body.tool, body.input)
          : await invokeDaemonMemoryMcpTool(caller, body.tool, body.input, {
              ...(options.verifyCliControl ? { verifyCliControl: options.verifyCliControl } : {}),
            });
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: true, result }));
      } catch (error) {
        const status = (error as Error).message === 'body too large' ? 413 : 500;
        res.writeHead(status, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({
          ok: false,
          error: status === 413 ? 'daemon_memory_worker_request_oversize' : 'daemon_memory_worker_failed',
        }));
      }
      return;
    }

    if (url === EXECUTION_POOL_DAEMON_RPC_PATH) {
      const senderHeader = req.headers['x-imcodes-session'];
      const senderSessionName = Array.isArray(senderHeader) ? senderHeader[0] : senderHeader;
      const initialSession = senderSessionName ? getSession(senderSessionName) : null;
      if (!initialSession || initialSession.state === 'stopped') {
        res.writeHead(403, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: false, error: 'daemon_execution_pool_identity_unavailable' }));
        return;
      }
      try {
        const body = JSON.parse(await readBody(req, MEMORY_MCP_DAEMON_RPC_MAX_BODY_BYTES)) as Record<string, unknown>;
        const initialCheck = validateHookRuntimeSession(senderSessionName, body, 'daemon_execution_pool_identity_unavailable');
        if (!initialCheck.ok) {
          res.writeHead(initialCheck.status, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ ok: false, error: initialCheck.error }));
          return;
        }
        if (!isExecutionPoolDaemonRpcToolName(body.tool)) {
          res.writeHead(400, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ ok: false, error: 'daemon_execution_pool_tool_forbidden' }));
          return;
        }
        let dispatchedTool: ExecutionPoolMcpToolName;
        if (
          body.tool === EXECUTION_POOL_DAEMON_INTERNAL_TOOLS.SET_SCOPED
          || body.tool === EXECUTION_POOL_DAEMON_INTERNAL_TOOLS.SET_SCOPED_WITH_MODE
        ) {
          const parsedPatch = validateExecutionPoolMcpPatch(body.input);
          if ('error' in parsedPatch) {
            res.writeHead(200, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({
              ok: true,
              result: {
                status: 'error',
                reason: MCP_ERROR_REASONS.VALIDATION_FAILED,
                message: parsedPatch.error,
              },
            }));
            return;
          }
          if (parsedPatch.scope === undefined) {
            res.writeHead(200, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({
              ok: true,
              result: {
                status: 'error',
                reason: MCP_ERROR_REASONS.VALIDATION_FAILED,
                message: `${body.tool} requires an explicit scope ("account" or "device")`,
              },
            }));
            return;
          }
          if (
            body.tool === EXECUTION_POOL_DAEMON_INTERNAL_TOOLS.SET_SCOPED_WITH_MODE
            && parsedPatch.nonDeveloperMode === undefined
          ) {
            res.writeHead(200, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({
              ok: true,
              result: {
                status: 'error',
                reason: MCP_ERROR_REASONS.VALIDATION_FAILED,
                message: `${EXECUTION_POOL_DAEMON_INTERNAL_TOOLS.SET_SCOPED_WITH_MODE} requires boolean nonDeveloperMode`,
              },
            }));
            return;
          }
          dispatchedTool = EXECUTION_POOL_MCP_TOOLS.SET;
        } else if (body.tool === EXECUTION_POOL_DAEMON_INTERNAL_TOOLS.SWITCH_MODELS_SCOPED) {
          const parsedSwitch = validateExecutionPoolBatchSwitchRequest(body.input);
          if ('error' in parsedSwitch) {
            res.writeHead(200, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({
              ok: true,
              result: {
                status: 'error',
                reason: MCP_ERROR_REASONS.VALIDATION_FAILED,
                message: parsedSwitch.error,
              },
            }));
            return;
          }
          if (parsedSwitch.scope === undefined) {
            res.writeHead(200, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({
              ok: true,
              result: {
                status: 'error',
                reason: MCP_ERROR_REASONS.VALIDATION_FAILED,
                message: `${EXECUTION_POOL_DAEMON_INTERNAL_TOOLS.SWITCH_MODELS_SCOPED} requires an explicit scope ("account" or "device")`,
              },
            }));
            return;
          }
          dispatchedTool = EXECUTION_POOL_MCP_TOOLS.SWITCH_MODELS;
        } else {
          dispatchedTool = body.tool;
        }
        const participantTurn = await readEffectiveHookParticipantTurn(initialCheck.session.name, options.verifyCliControl);
        const postCheck = validateHookRuntimeSession(senderSessionName, body, 'daemon_execution_pool_identity_unavailable');
        if (!postCheck.ok) {
          res.writeHead(postCheck.status, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ ok: false, error: postCheck.error }));
          return;
        }
        const callerCtx = resolveSessionMcpCallerContext({
          session: postCheck.session,
          requestedServerId: typeof body.serverId === 'string' ? body.serverId : undefined,
          daemonServerId: options.memoryMcpServerId,
          transport: 'in_process',
          fallbackToDaemonServerId: false,
        });
        if (!callerCtx.ok) {
          res.writeHead(callerCtx.status, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ ok: false, error: callerCtx.error }));
          return;
        }
        let effectiveCaller = callerCtx.caller;
        if (participantTurn) {
          if (!hasVerifiedParticipantTurnAuthority(participantTurn)) {
            res.writeHead(200, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({
              ok: true,
              result: {
                status: 'error',
                reason: MCP_ERROR_REASONS.SCOPE_FORBIDDEN,
                message: 'execution pool tools require an owner or verified shared-session participant turn',
              },
            }));
            return;
          }
          effectiveCaller = scopeCallerForParticipantTurn(callerCtx.caller, participantTurn);
        }
        const invoke = options.invokeExecutionPoolMcpTool ?? invokeDaemonExecutionPoolMcpTool;
        const result = options.invokeExecutionPoolMcpTool
          ? await invoke(effectiveCaller, dispatchedTool, body.input)
          : await invokeDaemonExecutionPoolMcpTool(effectiveCaller, dispatchedTool, body.input, {
              ...(options.verifyCliControl ? { verifyCliControl: options.verifyCliControl } : {}),
            });
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: true, result }));
      } catch (error) {
        const status = (error as Error).message === 'body too large' ? 413 : 500;
        res.writeHead(status, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({
          ok: false,
          error: status === 413 ? 'daemon_execution_pool_request_oversize' : 'daemon_execution_pool_failed',
        }));
      }
      return;
    }

    if (url === P2P_DAEMON_RPC_PATH) {
      const senderHeader = req.headers['x-imcodes-session'];
      const senderSessionName = Array.isArray(senderHeader) ? senderHeader[0] : senderHeader;
      const initialSession = senderSessionName ? getSession(senderSessionName) : null;
      if (!initialSession || initialSession.state === 'stopped') {
        res.writeHead(403, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: false, error: 'daemon_p2p_identity_unavailable' }));
        return;
      }
      try {
        const body = JSON.parse(await readBody(req, MEMORY_MCP_DAEMON_RPC_MAX_BODY_BYTES)) as Record<string, unknown>;
        const initialCheck = validateHookRuntimeSession(senderSessionName, body, 'daemon_p2p_identity_unavailable');
        if (!initialCheck.ok) {
          res.writeHead(initialCheck.status, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ ok: false, error: initialCheck.error }));
          return;
        }
        if (!isP2pDaemonToolName(body.tool)) {
          res.writeHead(400, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ ok: false, error: 'daemon_p2p_tool_forbidden' }));
          return;
        }
        const participantTurn = await readEffectiveHookParticipantTurn(initialCheck.session.name, options.verifyCliControl);
        const postCheck = validateHookRuntimeSession(senderSessionName, body, 'daemon_p2p_identity_unavailable');
        if (!postCheck.ok) {
          res.writeHead(postCheck.status, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ ok: false, error: postCheck.error }));
          return;
        }
        const callerCtx = resolveSessionMcpCallerContext({
          session: postCheck.session,
          requestedServerId: typeof body.serverId === 'string' ? body.serverId : undefined,
          daemonServerId: options.memoryMcpServerId,
          transport: 'in_process',
          fallbackToDaemonServerId: false,
        });
        if (!callerCtx.ok) {
          res.writeHead(callerCtx.status, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ ok: false, error: callerCtx.error }));
          return;
        }
        if (participantTurn) {
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({
            ok: true,
            result: {
              status: 'error',
              reason: MCP_ERROR_REASONS.SCOPE_FORBIDDEN,
              message: 'Team P2P MCP tools are not available during a shared-session participant turn',
            },
          }));
          return;
        }
        const invoke = options.invokeP2pMcpTool ?? invokeDaemonP2pMcpTool;
        const result = await invoke(callerCtx.caller, body.tool, body.input);
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: true, result }));
      } catch (error) {
        const status = (error as Error).message === 'body too large' ? 413 : 500;
        res.writeHead(status, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({
          ok: false,
          error: status === 413 ? 'daemon_p2p_request_oversize' : 'daemon_p2p_failed',
        }));
      }
      return;
    }

    if (url === TASK_ADMISSION_HOOK_PATH) {
      const senderHeader = req.headers['x-imcodes-session'];
      const senderSessionName = Array.isArray(senderHeader) ? senderHeader[0] : senderHeader;
      const initialSession = senderSessionName ? getSession(senderSessionName) : null;
      if (!initialSession || initialSession.state === 'stopped') {
        res.writeHead(403, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: false, error: 'task_admission_identity_unavailable' }));
        return;
      }
      try {
        const body = JSON.parse(await readBody(req, 4096)) as Record<string, unknown>;
        const session = senderSessionName ? getSession(senderSessionName) : null;
        if (!session || session.state === 'stopped') {
          res.writeHead(403, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ ok: false, error: 'task_admission_identity_unavailable' }));
          return;
        }
        if (body.sessionInstanceId !== session.sessionInstanceId
          || body.runtimeEpoch !== session.runtimeEpoch) {
          res.writeHead(409, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ ok: false, error: TASK_ADMISSION_STALE_RUNTIME_ERROR }));
          return;
        }
        const controller = getDaemonTaskAdmissionController();
        if (body.operation === TASK_ADMISSION_OPERATION.ACQUIRE) {
          const requestedBytes = typeof body.requestedBytes === 'number' ? body.requestedBytes : 0;
          const sessionRssBytes = await measureSessionProcessTreeRssBytes(session);
          const result = controller.acquire(session.name, requestedBytes, sessionRssBytes ?? Number.POSITIVE_INFINITY);
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ ok: true, ...result }));
          return;
        }
        if (body.operation === TASK_ADMISSION_OPERATION.RELEASE && typeof body.token === 'string') {
          const released = controller.release(session.name, body.token);
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ ok: true, released }));
          return;
        }
        throw new Error('invalid_task_admission_request');
      } catch {
        res.writeHead(400, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: false, error: 'malformed' }));
      }
      return;
    }

    if (url === SHARED_MACHINE_AUTHORITY_REFRESH_HOOK_PATH) {
      const senderHeader = req.headers['x-imcodes-session'];
      const senderSessionName = Array.isArray(senderHeader) ? senderHeader[0] : senderHeader;
      try {
        const body = JSON.parse(await readBody(req, 8192)) as Record<string, unknown>;
        const expectedInstanceId = typeof body.sessionInstanceId === 'string' ? body.sessionInstanceId : '';
        const expectedRuntimeEpoch = typeof body.runtimeEpoch === 'string' ? body.runtimeEpoch : '';
        const usedAuthority = typeof body.usedAuthority === 'string' && body.usedAuthority.trim()
          ? body.usedAuthority.trim()
          : null;
        const refreshed = await refreshLiveSessionSharedMachineAuthority({
          sessionName: senderSessionName ?? '',
          expectedInstanceId,
          expectedRuntimeEpoch,
          usedAuthority,
          ...(options.verifyCliControl ? { verifyCliControl: options.verifyCliControl } : {}),
        });
        if (!refreshed.ok) {
          res.writeHead(409, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ ok: false, error: SHARED_MACHINE_AUTHORITY_STALE_RUNTIME_ERROR }));
          return;
        }
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: true, ...refreshed.result }));
      } catch {
        res.writeHead(400, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: false, error: 'malformed' }));
      }
      return;
    }

    if (url === SHARED_MACHINE_AUTHORITY_HOOK_PATH) {
      const senderHeader = req.headers['x-imcodes-session'];
      const senderSessionName = Array.isArray(senderHeader) ? senderHeader[0] : senderHeader;
      try {
        const body = JSON.parse(await readBody(req, 4096)) as Record<string, unknown>;
        const expectedInstanceId = typeof body.sessionInstanceId === 'string' ? body.sessionInstanceId : '';
        const expectedRuntimeEpoch = typeof body.runtimeEpoch === 'string' ? body.runtimeEpoch : '';
        const live = await resolveLiveSessionSharedMachineAuthority({
          sessionName: senderSessionName ?? '',
          expectedInstanceId,
          expectedRuntimeEpoch,
        });
        if (!live.ok) {
          res.writeHead(409, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ ok: false, error: SHARED_MACHINE_AUTHORITY_STALE_RUNTIME_ERROR }));
          return;
        }
        const { resolved, session, runtime } = live;
        const userTriggeredTurn = resolveSessionUserTriggeredTurn(session.name, runtime);
        const userTriggeredField = userTriggeredTurn !== null ? { userTriggeredTurn } : {};
        if (!resolved.authority) {
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ ok: true, required: false, isParticipantScoped: false, authority: null, ...userTriggeredField }));
          return;
        }
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify(
          resolved.isParticipantScoped
            ? {
                ok: true,
                required: true,
                isParticipantScoped: true,
                ...(resolved.actorKind ? { actorKind: resolved.actorKind } : {}),
                ...(resolved.actorUserId ? { actorUserId: resolved.actorUserId } : {}),
                authority: resolved.authority,
                ...userTriggeredField,
              }
            : {
                ok: true,
                required: false,
                isParticipantScoped: false,
                actorKind: SHARED_MACHINE_AUTHORITY_ACTOR_KIND.OWNER,
                authority: resolved.authority,
                ...userTriggeredField,
              },
        ));
      } catch {
        res.writeHead(400, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: false, error: 'malformed' }));
      }
      return;
    }

    if (url === '/capability-identity') {
      const senderHeader = req.headers['x-imcodes-session'];
      const senderSessionName = Array.isArray(senderHeader) ? senderHeader[0] : senderHeader;
      try {
        const body = JSON.parse(await readBody(req, 4096)) as Record<string, unknown>;
        const providerId = typeof body.providerId === 'string' ? body.providerId.trim() : '';
        const serverId = typeof body.serverId === 'string' ? body.serverId.trim() : '';
        const session = senderSessionName ? getSession(senderSessionName) : null;
        const sessionProviderId = session?.providerId ?? session?.agentType;
        const ownerId = serverId ? getAuthenticatedCapabilityOwner(serverId) : undefined;
        const projectDir = session?.projectDir?.trim();
        if (!session || !providerId || !serverId || sessionProviderId !== providerId || !ownerId
          || (projectDir && Buffer.byteLength(projectDir, 'utf8') > 4096)) {
          res.writeHead(403, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ ok: false, error: 'capability_identity_unavailable' }));
          return;
        }
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({
          ok: true, ownerId, providerId, serverId, sessionId: session.name,
          namespace: capabilityNamespaceForSession(session, ownerId),
          ...(projectDir ? { projectDir } : {}),
        }));
      } catch {
        res.writeHead(400, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: false, error: 'malformed' }));
      }
      return;
    }

    if (url === '/audit-reply') {
      const contentType = req.headers['content-type'] ?? '';
      if (!contentType.includes('application/json')) {
        res.writeHead(415, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: false, error: 'Content-Type must be application/json' }));
        return;
      }
      try {
        const body = await readBody(req, PEER_AUDIT_REPLY_TOTAL_BYTES);
        const senderHeader = req.headers['x-imcodes-session'];
        const senderSessionName = Array.isArray(senderHeader) ? senderHeader[0] : senderHeader;
        const result = await submitPeerAuditReply({ rawBody: body, senderSessionName });
        const status = result.ok
          ? 200
          : result.error === PEER_AUDIT_REPLY_ERRORS.RATE_LIMITED
            ? 429
            : result.error === 'ingress_unavailable'
              ? 503
              : 400;
        res.writeHead(status, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify(result));
      } catch (err) {
        const status = (err as Error).message === 'body too large' ? 413 : 400;
        res.writeHead(status, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: false, error: status === 413 ? 'oversize' : 'malformed' }));
      }
      return;
    }

    if (url === '/delegation-reply') {
      const contentType = req.headers['content-type'] ?? '';
      if (!contentType.includes('application/json')) {
        res.writeHead(415, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: false, error: 'Content-Type must be application/json' }));
        return;
      }
      try {
        const body = await readBody(req, AGENT_DELEGATION_REPLY_TOTAL_BYTES);
        const senderHeader = req.headers['x-imcodes-session'];
        const senderSessionName = Array.isArray(senderHeader) ? senderHeader[0] : senderHeader;
        const result = await submitDelegationReply({ rawBody: body, senderSessionName });
        const status = result.ok
          ? 200
          : result.error === AGENT_DELEGATION_REPLY_ERRORS.RATE_LIMITED
            ? 429
            : result.error === 'ingress_unavailable'
              ? 503
              : 400;
        res.writeHead(status, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify(result));
      } catch (error) {
        const status = (error as Error).message === 'body too large' ? 413 : 400;
        res.writeHead(status, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({
          ok: false,
          error: status === 413
            ? AGENT_DELEGATION_REPLY_ERRORS.OVERSIZE
            : AGENT_DELEGATION_REPLY_ERRORS.MALFORMED,
        }));
      }
      return;
    }

    if (url === '/list') {
      try {
        const body = await readBody(req);
        const parsed = JSON.parse(body) as { from?: string };
        const from = parsed.from || '';
        if (rejectUnverifiedClaim(from)) return;
        const fromRecord = from ? getSession(from) : null;
        const allSess = listSessions();
        const siblings = (fromRecord
          ? allSess.filter((s) => isSiblingSessionOf(s, fromRecord))
          : allSess.filter((s) => s.state !== 'stopped'))
          .filter(isDiscoverableInterAgentSession);
        const sessions = siblings.map((s) => ({
          name: s.name,
          label: s.label || undefined,
          agentType: s.agentType,
          state: s.state,
        }));
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: true, sessions }));
      } catch {
        res.writeHead(400);
        res.end(JSON.stringify({ ok: false, error: 'bad request' }));
      }
      return;
    }

    if (url === '/send' || url === SEND_COMMAND_HOOK_PATH || url === SEND_CALLBACK_HOOK_PATH) {
      // Content-Type validation for /send
      const contentType = req.headers['content-type'] ?? '';
      if (!contentType.includes('application/json')) {
        res.writeHead(415);
        res.end(JSON.stringify({ ok: false, error: 'Content-Type must be application/json' }));
        return;
      }

      try {
        const body = await readBody(req);
        const parsed = JSON.parse(body) as SendRequest;
        if (rejectUnverifiedClaim(typeof parsed.from === 'string' ? parsed.from : undefined)) return;
        const result = await handleSend(
          parsed,
          url === SEND_COMMAND_HOOK_PATH,
          req.headers,
          url === SEND_CALLBACK_HOOK_PATH,
        );
        const retryAfterMs = result.status === 429 && typeof result.body.retryAfterMs === 'number' ? result.body.retryAfterMs : undefined;
        res.writeHead(result.status, {
          'Content-Type': 'application/json',
          ...(retryAfterMs !== undefined ? { 'Retry-After': String(Math.ceil(retryAfterMs / 1000)) } : {}),
        });
        res.end(JSON.stringify(result.body));
      } catch (err) {
        if ((err as Error).message === 'body too large') {
          res.writeHead(413);
          res.end(JSON.stringify({ ok: false, error: 'request body too large' }));
        } else {
          res.writeHead(400);
          res.end(JSON.stringify({ ok: false, error: 'bad request' }));
        }
      }
      return;
    }

    if (url === TASK_PAIR_ENGINE_HOOK_PATH) {
      // An MCP child process asking, at startup, whether its session is on the
      // `pairs` engine: there it publishes no legacy supervision tools.
      try {
        const body = JSON.parse(await readBody(req, MAX_BODY_SIZE)) as Record<string, unknown>;
        const senderHeader = req.headers['x-imcodes-session'];
        const authenticatedSender = Array.isArray(senderHeader) ? senderHeader[0] : senderHeader;
        const from = typeof body.from === 'string' ? body.from.trim() : '';
        if (!from || authenticatedSender !== from || !getSession(from)) {
          res.writeHead(400, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ ok: false, error: 'invalid task-pair engine request' }));
          return;
        }
        const { isPairsEngineSession } = await import('./task-pairs/engine.js');
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: true, pairs: isPairsEngineSession(from) }));
      } catch (err) {
        const status = (err as Error).message === 'body too large' ? 413 : 400;
        res.writeHead(status, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: false, error: status === 413 ? 'request body too large' : 'bad request' }));
      }
      return;
    }

    if (url === TASK_PAIR_LEGACY_TOOL_HOOK_PATH) {
      // A legacy supervision tool called in an MCP child process. The daemon
      // owns pair state, messages and timeline, so it answers here on the
      // `pairs` engine and declines otherwise (the child then runs the tool).
      const contentType = req.headers['content-type'] ?? '';
      if (!contentType.includes('application/json')) {
        res.writeHead(415, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: false, error: 'Content-Type must be application/json' }));
        return;
      }
      try {
        const body = JSON.parse(await readBody(req, MAX_BODY_SIZE)) as Record<string, unknown>;
        const senderHeader = req.headers['x-imcodes-session'];
        const authenticatedSender = Array.isArray(senderHeader) ? senderHeader[0] : senderHeader;
        const from = typeof body.from === 'string' ? body.from.trim() : '';
        const tool = typeof body.tool === 'string' ? body.tool : '';
        if (!from || !tool || authenticatedSender !== from || !getSession(from)) {
          res.writeHead(400, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ ok: false, error: 'invalid task-pair legacy tool request' }));
          return;
        }
        if (RETIRED_SUPERVISION_MCP_TOOL_SET.has(tool.trim().toLowerCase())) {
          res.writeHead(410, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({
            ok: false,
            reason: 'retired',
            error: RETIRED_SUPERVISION_MCP_MESSAGE,
          }));
          return;
        }
        const { answerLegacyToolInDaemon } = await import('./task-pairs/legacy-tools.js');
        const answer = await answerLegacyToolInDaemon(tool, from, body.input);
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify(answer));
      } catch (err) {
        const status = (err as Error).message === 'body too large' ? 413 : 400;
        res.writeHead(status, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: false, error: status === 413 ? 'request body too large' : 'bad request' }));
      }
      return;
    }

    if (url === MEMORY_MCP_SESSION_MODEL_LIST_HOOK_PATH || url === MEMORY_MCP_SESSION_MODEL_SET_HOOK_PATH) {
      // Model control by exact session name. By request there is no ownership
      // or project check: any live session may list or switch any session's
      // model. The caller must still be an authenticated session (who asked is
      // logged), and the target must exist on this daemon.
      const contentType = req.headers['content-type'] ?? '';
      if (!contentType.includes('application/json')) {
        res.writeHead(415, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: false, error: 'Content-Type must be application/json' }));
        return;
      }
      try {
        const body = JSON.parse(await readBody(req, 4096)) as Record<string, unknown>;
        const senderHeader = req.headers['x-imcodes-session'];
        const authenticatedSender = Array.isArray(senderHeader) ? senderHeader[0] : senderHeader;
        const from = typeof body.from === 'string' ? body.from.trim() : '';
        const to = typeof body.to === 'string' ? body.to.trim() : '';
        const model = typeof body.model === 'string' ? body.model.trim() : '';
        const thinking = typeof body.thinking === 'string' ? body.thinking.trim() : '';
        const isSet = url === MEMORY_MCP_SESSION_MODEL_SET_HOOK_PATH;
        if (!from || !to || authenticatedSender !== from || (isSet && !model && !thinking)) {
          res.writeHead(400, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ ok: false, error: 'invalid session model request' }));
          return;
        }
        const callerRecord = getSession(from);
        if (!callerRecord || callerRecord.state === 'stopped') {
          res.writeHead(403, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ ok: false, error: 'session model caller identity is unavailable' }));
          return;
        }
        const { listSessionModelsNow, switchSessionModelNow } = await import('./command-handler.js');
        let result;
        if (isSet) {
          let resolveQueued!: (value: import('../../shared/session-model-control.js').SessionModelSwitchResult | import('../../shared/session-model-control.js').SessionThinkingSwitchResult) => void;
          let rejectQueued!: (error: unknown) => void;
          const completed = new Promise<import('../../shared/session-model-control.js').SessionModelSwitchResult | import('../../shared/session-model-control.js').SessionThinkingSwitchResult>((resolve, reject) => {
            resolveQueued = resolve;
            rejectQueued = reject;
          });
          const reservation = scheduleLifecycleTask(from, {
            run: async () => {
              try {
                resolveQueued(await (options.switchSessionModel ?? switchSessionModelNow)(to, model || undefined, thinking || undefined));
              } catch (error) {
                rejectQueued(error);
              }
            },
          });
          if (!reservation.accepted) {
            const retryAfterMs = reservation.retryAfterMs ?? LIFECYCLE_RATE_LIMIT_WINDOW_MS;
            res.writeHead(429, { 'Content-Type': 'application/json', 'Retry-After': String(Math.ceil(retryAfterMs / 1000)) });
            res.end(JSON.stringify({ ok: false, error: 'rate limit exceeded', retryAfterMs }));
            return;
          }
          result = await completed;
        } else {
          result = await (options.listSessionModels ?? listSessionModelsNow)(to);
        }
        if (isSet) logger.info({ caller: from, target: to, model: model || undefined, thinking: thinking || undefined, ok: result.ok }, 'MCP session model/thinking switch');
        const { ok, ...rest } = result;
        const payload = ok
          ? { status: 'ok', ...rest }
          : { status: 'error', reason: (rest as { code?: string }).code, ...rest };
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify(payload));
      } catch (err) {
        const status = (err as Error).message === 'body too large' ? 413 : 400;
        res.writeHead(status, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: false, error: status === 413 ? 'request body too large' : 'bad request' }));
      }
      return;
    }

    if (url === MEMORY_MCP_SESSION_RESTART_HOOK_PATH || url === MEMORY_MCP_SESSION_RESTART_BATCH_HOOK_PATH) {
      const contentType = req.headers['content-type'] ?? '';
      if (!contentType.includes('application/json')) {
        res.writeHead(415, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: false, error: 'Content-Type must be application/json' }));
        return;
      }
      try {
        const body = JSON.parse(await readBody(req, 64 * 1024)) as Record<string, unknown>;
        const senderHeader = req.headers['x-imcodes-session'];
        const authenticatedSender = Array.isArray(senderHeader) ? senderHeader[0] : senderHeader;
        const from = typeof body.from === 'string' ? body.from.trim() : '';
        const rawBatch = Array.isArray(body.targets) ? body.targets : null;
        const isBatch = url === MEMORY_MCP_SESSION_RESTART_BATCH_HOOK_PATH || rawBatch !== null;
        const items = rawBatch
          ? rawBatch.map((entry) => {
            if (!entry || typeof entry !== 'object' || Array.isArray(entry)) return null;
            const record = entry as Record<string, unknown>;
            return {
              target: typeof record.target === 'string' ? record.target.trim() : '',
              reset: typeof record.reset === 'boolean' ? record.reset : false,
              idempotencyKey: typeof record.idempotencyKey === 'string' ? record.idempotencyKey.trim() : undefined,
            };
          })
          : [{
            target: typeof body.to === 'string' ? body.to.trim() : '',
            // The single-target contract has always defaulted reset to false;
            // preserve that behavior when older callers omit the field.
            reset: typeof body.reset === 'boolean' ? body.reset : false,
            idempotencyKey: typeof body.idempotencyKey === 'string' ? body.idempotencyKey.trim() : undefined,
          }];
        if (!from || authenticatedSender !== from || items.length === 0 || items.length > SESSION_RESTART_BATCH_MAX
          || items.some((item) => !item || !item.target)) {
          res.writeHead(400, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ ok: false, error: isBatch ? 'invalid session restart batch request' : 'invalid exact-session restart request' }));
          return;
        }
        const callerRecord = getSession(from);
        if (!callerRecord || callerRecord.state === 'stopped') {
          res.writeHead(403, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ ok: false, error: 'session restart caller identity is unavailable' }));
          return;
        }
        const targetRecords: SessionRecord[] = [];
        for (const item of items) {
          const targetRecord = getSession(item!.target);
          if (!targetRecord || targetRecord.projectName !== callerRecord.projectName) {
            res.writeHead(404, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ ok: false, error: 'session restart target is unavailable' }));
            return;
          }
          targetRecords.push(targetRecord);
        }
        const restart = options.restartSession ?? (async (sessionName: string, restartOptions: { reset: boolean }) => {
          const { restartSessionNow } = await import('./command-handler.js');
          return restartSessionNow(sessionName, restartOptions);
        });
        if (isBatch) {
          const preflight = preflightLifecycleBatch(
            from,
            targetRecords.map((targetRecord, index) => {
              const key = items[index]!.idempotencyKey;
              return key ? `${targetRecord.name}\u0000${key}` : undefined;
            }),
          );
          if (!preflight.accepted) {
            const retryAfterMs = preflight.retryAfterMs ?? LIFECYCLE_RATE_LIMIT_WINDOW_MS;
            res.writeHead(429, { 'Content-Type': 'application/json', 'Retry-After': String(Math.ceil(retryAfterMs / 1000)) });
            res.end(JSON.stringify({ ok: false, error: 'rate limit exceeded', retryAfterMs }));
            return;
          }
        }
        const reservations = targetRecords.map((targetRecord, index) => {
          const item = items[index]!;
          return scheduleLifecycleTask(from, {
            run: async () => {
              const accepted = await restart(targetRecord.name, { reset: item.reset as boolean });
              if (!accepted) logger.warn({ sessionName: targetRecord.name, reset: item.reset }, 'MCP session restart was not accepted');
            },
          }, item.idempotencyKey ? `${targetRecord.name}\u0000${item.idempotencyKey}` : undefined);
        });
        const rejected = reservations.find((reservation) => !reservation.accepted);
        if (rejected) {
          const retryAfterMs = rejected.retryAfterMs ?? LIFECYCLE_RATE_LIMIT_WINDOW_MS;
          res.writeHead(429, { 'Content-Type': 'application/json', 'Retry-After': String(Math.ceil(retryAfterMs / 1000)) });
          res.end(JSON.stringify({ ok: false, error: 'rate limit exceeded', retryAfterMs }));
          return;
        }
        const queued = targetRecords.filter((_target, index) => reservations[index]!.queued).map((target) => target.name);
        res.writeHead(202, { 'Content-Type': 'application/json' });
        if (isBatch) {
          res.end(JSON.stringify({ ok: true, accepted: true, targets: targetRecords.map((target) => target.name), ...(queued.length ? { queued } : {}) }));
        } else {
          res.end(JSON.stringify({ ok: true, accepted: true, target: targetRecords[0]!.name, reset: items[0]!.reset, ...(queued.length ? { queued: true } : {}) }));
        }
      } catch (err) {
        const status = (err as Error).message === 'body too large' ? 413 : 400;
        res.writeHead(status, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: false, error: status === 413 ? 'request body too large' : 'bad request' }));
      }
      return;
    }

    if (url === MEMORY_MCP_SESSION_RENAME_HOOK_PATH) {
      const contentType = req.headers['content-type'] ?? '';
      if (!contentType.includes('application/json')) {
        res.writeHead(415, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: false, error: 'Content-Type must be application/json' }));
        return;
      }
      try {
        const body = JSON.parse(await readBody(req, 16 * 1024)) as Record<string, unknown>;
        const senderHeader = req.headers['x-imcodes-session'];
        const authenticatedSender = Array.isArray(senderHeader) ? senderHeader[0] : senderHeader;
        const from = typeof body.from === 'string' ? body.from.trim() : '';
        if (!from || authenticatedSender !== from || !('label' in body)) {
          res.writeHead(400, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ ok: false, error: 'invalid session rename request' }));
          return;
        }
        const rename = options.renameSession ?? (async (callerName, request) => {
          const { renameSessionFromMcp } = await import('./command-handler.js');
          return renameSessionFromMcp({ callerName, target: request.target, label: request.label });
        });
        const result = await rename(from, {
          ...(typeof body.target === 'string' && body.target.trim() ? { target: body.target.trim() } : {}),
          label: body.label,
        });
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify(result));
      } catch (err) {
        const status = (err as Error).message === 'body too large' ? 413 : 400;
        res.writeHead(status, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: false, error: status === 413 ? 'request body too large' : 'bad request' }));
      }
      return;
    }

    if (url === MEMORY_MCP_SESSION_PIN_HOOK_PATH) {
      const contentType = req.headers['content-type'] ?? '';
      if (!contentType.includes('application/json')) {
        res.writeHead(415, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: false, error: 'Content-Type must be application/json' }));
        return;
      }
      try {
        const body = JSON.parse(await readBody(req, 16 * 1024)) as Record<string, unknown>;
        const senderHeader = req.headers['x-imcodes-session'];
        const authenticatedSender = Array.isArray(senderHeader) ? senderHeader[0] : senderHeader;
        const from = typeof body.from === 'string' ? body.from.trim() : '';
        if (!from || authenticatedSender !== from || typeof body.pinned !== 'boolean') {
          res.writeHead(400, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ ok: false, error: 'invalid session pin request' }));
          return;
        }
        const update = options.setSubSessionPin ?? (async (callerName, request) => {
          const { setSubSessionPinOnDaemon } = await import('./subsession-pin.js');
          return setSubSessionPinOnDaemon({
            callerName,
            target: request.target,
            pinned: request.pinned,
          });
        });
        const result = await update(from, {
          ...(typeof body.target === 'string' && body.target.trim() ? { target: body.target.trim() } : {}),
          pinned: body.pinned,
        });
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify(result));
      } catch (err) {
        const status = (err as Error).message === 'body too large' ? 413 : 400;
        res.writeHead(status, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: false, error: status === 413 ? 'request body too large' : 'bad request' }));
      }
      return;
    }

    if (url === ADVISORY_COUNCIL_HOOK_PATH) {
      const contentType = req.headers['content-type'] ?? '';
      if (!contentType.includes('application/json')) {
        res.writeHead(415, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: false, error: 'Content-Type must be application/json' }));
        return;
      }
      let body: Record<string, unknown>;
      try {
        body = JSON.parse(await readBody(req, 64 * 1024)) as Record<string, unknown>;
      } catch (err) {
        const status = (err as Error).message === 'body too large' ? 413 : 400;
        res.writeHead(status, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: false, error: status === 413 ? 'request body too large' : 'bad request' }));
        return;
      }
      const senderHeader = req.headers['x-imcodes-session'];
      const authenticatedSender = Array.isArray(senderHeader) ? senderHeader[0] : senderHeader;
      const from = typeof body.from === 'string' ? body.from.trim() : '';
      if (!from || authenticatedSender !== from || typeof body.action !== 'string') {
        res.writeHead(400, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: false, error: FS_READ_ERROR_CODES.INVALID_REQUEST, message: 'invalid advisory council request' }));
        return;
      }
      try {
        const handler = options.manageAdvisoryCouncil ?? (async (callerName, request) => {
          const { executeAdvisoryCouncilManage } = await import('./advisory-council-provision.js');
          return executeAdvisoryCouncilManage(callerName, request);
        });
        const result = await handler(from, {
          action: body.action as import('../../shared/advisory-council.js').AdvisoryCouncilAction,
          ...(typeof body.templateId === 'string' ? { templateId: body.templateId } : {}),
          ...(Array.isArray(body.slots) ? { slots: body.slots as import('../../shared/advisory-council.js').AdvisoryCouncilSlotConfig[] } : {}),
          ...(typeof body.slotId === 'string' ? { slotId: body.slotId } : {}),
          ...(typeof body.subSessionName === 'string' ? { subSessionName: body.subSessionName } : {}),
          ...(typeof body.roleLabel === 'string' ? { roleLabel: body.roleLabel } : {}),
          ...(typeof body.roleGuidance === 'string' ? { roleGuidance: body.roleGuidance } : {}),
          ...(typeof body.sharedIdentity === 'string' ? { sharedIdentity: body.sharedIdentity } : {}),
          ...(typeof body.targetSession === 'string' ? { targetSession: body.targetSession } : {}),
          ...(body.driftWatchdogMode !== undefined
            ? { driftWatchdogMode: body.driftWatchdogMode as import('../../shared/advisory-council.js').AdvisoryDriftWatchdogMode }
            : {}),
        });
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify(result));
      } catch (err) {
        const message = err instanceof Error ? err.message : 'advisory council handler failed';
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: false, error: FS_READ_ERROR_CODES.INTERNAL_ERROR, message }));
      }
      return;
    }

    if (url === ORG_UNIT_PROVISION_HOOK_PATH) {
      const contentType = req.headers['content-type'] ?? '';
      if (!contentType.includes('application/json')) {
        res.writeHead(415, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: false, error: 'Content-Type must be application/json' }));
        return;
      }
      let body: Record<string, unknown>;
      try {
        body = JSON.parse(await readBody(req, 128 * 1024)) as Record<string, unknown>;
      } catch (err) {
        const status = (err as Error).message === 'body too large' ? 413 : 400;
        res.writeHead(status, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: false, error: status === 413 ? 'request body too large' : 'bad request' }));
        return;
      }
      const senderHeader = req.headers['x-imcodes-session'];
      const authenticatedSender = Array.isArray(senderHeader) ? senderHeader[0] : senderHeader;
      const from = typeof body.from === 'string' ? body.from.trim() : '';
      if (!from || authenticatedSender !== from) {
        res.writeHead(400, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: false, error: FS_READ_ERROR_CODES.INVALID_REQUEST, message: 'invalid provision_department request' }));
        return;
      }
      try {
        const handler = options.provisionDepartment ?? (async (callerName, request) => {
          const { provisionDepartmentOnDaemon } = await import('./org-units-provision.js');
          return provisionDepartmentOnDaemon(callerName, request);
        });
        const result = await handler(from, {
          ...(typeof body.unitId === 'string' ? { unitId: body.unitId } : {}),
          ...(typeof body.idempotencyKey === 'string' ? { idempotencyKey: body.idempotencyKey } : {}),
          ...(body.parentId === null || typeof body.parentId === 'string' ? { parentId: body.parentId } : {}),
          ...(typeof body.kind === 'string' ? { kind: body.kind as import('../../shared/org-units.js').OrgUnitKind } : {}),
          ...(typeof body.name === 'string' ? { name: body.name } : {}),
          ...(body.icon === null || typeof body.icon === 'string' ? { icon: body.icon } : {}),
          ...(typeof body.sortOrder === 'number' ? { sortOrder: body.sortOrder } : {}),
          ...(typeof body.identityContent === 'string' ? { identityContent: body.identityContent } : {}),
          ...(body.headServerId === null || typeof body.headServerId === 'string' ? { headServerId: body.headServerId } : {}),
          ...(body.headSessionKey === null || typeof body.headSessionKey === 'string' ? { headSessionKey: body.headSessionKey } : {}),
          ...(typeof body.spawnMainSession === 'boolean' ? { spawnMainSession: body.spawnMainSession } : {}),
          ...(typeof body.project === 'string' ? { project: body.project } : {}),
          ...(typeof body.dir === 'string' ? { dir: body.dir } : {}),
          ...(typeof body.agentType === 'string' ? { agentType: body.agentType } : {}),
          ...(typeof body.model === 'string' ? { model: body.model } : {}),
          ...(typeof body.effort === 'string' ? { effort: body.effort } : {}),
          ...('label' in body ? { label: body.label as string | null } : {}),
          ...(typeof body.councilTemplateId === 'string' ? { councilTemplateId: body.councilTemplateId } : {}),
        });
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify(result));
      } catch (err) {
        const message = err instanceof Error ? err.message : 'provision_department handler failed';
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({
          ok: false,
          error: 'provision_failed',
          message,
          failedStage: 'unit_created',
          ...(typeof body.unitId === 'string' && body.unitId.trim() ? { unitId: body.unitId.trim() } : {}),
          ...(typeof body.idempotencyKey === 'string' && body.idempotencyKey.trim() ? { idempotencyKey: body.idempotencyKey.trim() } : {}),
        }));
      }
      return;
    }

    if (url === IMPORTANT_MEMORY_MUTATION_HOOK_PATH) {
      const contentType = req.headers['content-type'] ?? '';
      if (!contentType.includes('application/json')) {
        res.writeHead(415, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: false, error: 'Content-Type must be application/json' }));
        return;
      }
      let body: Record<string, unknown>;
      try {
        body = JSON.parse(await readBody(req, 128 * 1024)) as Record<string, unknown>;
      } catch (err) {
        const status = (err as Error).message === 'body too large' ? 413 : 400;
        res.writeHead(status, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: false, error: status === 413 ? 'request body too large' : 'bad request' }));
        return;
      }
      const senderHeader = req.headers['x-imcodes-session'];
      const authenticatedSender = Array.isArray(senderHeader) ? senderHeader[0] : senderHeader;
      const bodySessionName = typeof body.sessionName === 'string' ? body.sessionName.trim() : '';
      if (bodySessionName && authenticatedSender && authenticatedSender !== bodySessionName) {
        res.writeHead(403, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: false, error: 'sender mismatch' }));
        return;
      }
      try {
        const result = handleImportantMemoryMutationNotice(body as ImportantMemoryMutationHookPayload);
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: true, ...result }));
      } catch (err) {
        res.writeHead(500, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: false, error: err instanceof Error ? err.message : 'important memory hook failed' }));
      }
      return;
    }

    if (url === MEMORY_MCP_SESSION_CREATE_HOOK_PATH) {
      const contentType = req.headers['content-type'] ?? '';
      if (!contentType.includes('application/json')) {
        res.writeHead(415, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: false, error: 'Content-Type must be application/json' }));
        return;
      }
      try {
        const body = JSON.parse(await readBody(req, SESSION_CREATE_HOOK_MAX_BODY_BYTES)) as Record<string, unknown>;
        const senderHeader = req.headers['x-imcodes-session'];
        const authenticatedSender = Array.isArray(senderHeader) ? senderHeader[0] : senderHeader;
        const from = typeof body.from === 'string' ? body.from.trim() : '';
        const kind = body.kind === SESSION_CREATE_KINDS.SUB
          ? SESSION_CREATE_KINDS.SUB
          : body.kind === SESSION_CREATE_KINDS.MAIN
            ? SESSION_CREATE_KINDS.MAIN
            : undefined;
        const project = typeof body.project === 'string' ? body.project.trim() : '';
        if (!from || authenticatedSender !== from || (kind !== SESSION_CREATE_KINDS.SUB && !project)) {
          res.writeHead(400, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ ok: false, error: 'invalid session create request' }));
          return;
        }
        const create = options.createSession ?? (async (callerName, request) => {
          if (request.kind === SESSION_CREATE_KINDS.SUB) {
            const { createSubSessionFromMcp } = await import('./subsession-mcp-create.js');
            return createSubSessionFromMcp({ callerName, ...request });
          }
          const { createMainSessionFromMcp } = await import('./command-handler.js');
          return createMainSessionFromMcp({ callerName, ...request, project: request.project ?? '' });
        });
        const result = await create(from, {
          ...(kind ? { kind } : {}),
          ...(project ? { project } : {}),
          ...(body.dir !== undefined ? { dir: typeof body.dir === 'string' ? body.dir : '' } : {}),
          ...(typeof body.agentType === 'string' ? { agentType: body.agentType } : {}),
          ...('label' in body ? { label: body.label as string | null } : {}),
          ...(typeof body.model === 'string' ? { model: body.model } : {}),
          ...(typeof body.effort === 'string' ? { effort: body.effort } : {}),
          ...(typeof body.pin === 'boolean' ? { pin: body.pin } : {}),
          ...(typeof body.identity === 'string' ? { identity: body.identity } : {}),
          ...(typeof body.targetServer === 'string' ? { targetServer: body.targetServer } : {}),
          ...(typeof body.targetServerId === 'string' ? { targetServerId: body.targetServerId } : {}),
        });
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify(result));
      } catch (err) {
        const status = (err as Error).message === 'body too large' ? 413 : 400;
        res.writeHead(status, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: false, error: status === 413 ? 'request body too large' : 'bad request' }));
      }
      return;
    }

    if (url === MEMORY_MCP_SESSION_CLOSE_HOOK_PATH) {
      const contentType = req.headers['content-type'] ?? '';
      if (!contentType.includes('application/json')) {
        res.writeHead(415, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: false, error: 'Content-Type must be application/json' }));
        return;
      }
      try {
        const body = JSON.parse(await readBody(req, 16 * 1024)) as Record<string, unknown>;
        const senderHeader = req.headers['x-imcodes-session'];
        const authenticatedSender = Array.isArray(senderHeader) ? senderHeader[0] : senderHeader;
        const from = typeof body.from === 'string' ? body.from.trim() : '';
        const target = typeof body.target === 'string' ? body.target.trim() : '';
        // The caller is the authenticated MCP session, never a name the body claims: the whole authority model rests on it.
        if (!from || authenticatedSender !== from || !target) {
          res.writeHead(400, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ ok: false, error: 'invalid exact-session close request' }));
          return;
        }
        const close = options.closeSession ?? (async (callerName, request) => {
          const { closeSessionOnBehalf } = await import('./session-close.js');
          return closeSessionOnBehalf(callerName, request);
        });
        const result = await close(from, {
          target,
          ...(body.force === true ? { force: true } : {}),
          ...(body.confirmUserCreated === true ? { confirmUserCreated: true } : {}),
        });
        // A refusal is an answer, not a transport failure: it travels as a structured 200 so the tool can explain it.
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: true, ...result }));
      } catch (err) {
        const status = (err as Error).message === 'body too large' ? 413 : 400;
        res.writeHead(status, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: false, error: status === 413 ? 'request body too large' : 'bad request' }));
      }
      return;
    }

    if (url === '/stop') {
      const contentType = req.headers['content-type'] ?? '';
      if (!contentType.includes('application/json')) {
        res.writeHead(415);
        res.end(JSON.stringify({ ok: false, error: 'Content-Type must be application/json' }));
        return;
      }
      try {
        const body = await readBody(req);
        const parsed = JSON.parse(body) as StopRequest;
        if (rejectUnverifiedClaim(typeof parsed.from === 'string' ? parsed.from : undefined)) return;
        const result = await handleStop(parsed, req.headers);
        res.writeHead(result.status, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify(result.body));
      } catch (err) {
        if ((err as Error).message === 'body too large') {
          res.writeHead(413);
          res.end(JSON.stringify({ ok: false, error: 'request body too large' }));
        } else {
          res.writeHead(400);
          res.end(JSON.stringify({ ok: false, error: 'bad request' }));
        }
      }
      return;
    }

    if (url === '/sessions/live') {
      // Authoritative live session states for local tooling (`imcodes status`).
      // sessions.json is a multi-writer read-modify-write file whose `state`
      // can be resurrected stale (a slow spread-writer can bring back
      // 'running' minutes after the runtime settled idle). For sessions with a
      // live transport runtime the runtime IS the truth — report it, and
      // self-heal the drifted record so every record reader converges.
      try {
        // Lazy import — session-manager pulls in the whole daemon graph (same
        // heavy-module-cycle rationale as the command-handler import above).
        const { getTransportRuntime } = await import('../agent/session-manager.js');
        const senderHeader = req.headers['x-imcodes-session'];
        const callerSession = typeof (Array.isArray(senderHeader) ? senderHeader[0] : senderHeader) === 'string'
          ? (Array.isArray(senderHeader) ? senderHeader[0] : senderHeader)!.trim()
          : '';
        const callerRecord = callerSession ? getSession(callerSession) : null;
        const visibleRecords = listSessions().filter((record) => {
          if (callerRecord) return record.projectName === callerRecord.projectName;
          return true;
        });
        const sessions = visibleRecords.map((record) => {
          const runtime = getTransportRuntime(record.name);
          if (!runtime) {
            return { name: record.name, state: record.state, live: false };
          }
          // Reconcile the observable state before projecting it. An idle
          // runtime can still have provider-owned work (or a queued dispatch)
          // when a provider status callback arrived out of order; the runtime
          // promotes that state to tool_running / starts the drain here.
          runtime.drainPendingIfIdle?.('sessions-live');
          const status = runtime.getStatus();
          const state = status === 'idle' ? 'idle' : status === 'error' ? 'error' : 'running';
          if (record.state !== state && record.state !== 'stopped') {
            const fresh = getSession(record.name);
            if (fresh && fresh.state !== state && fresh.state !== 'stopped') {
              upsertSession({ ...fresh, state, updatedAt: Date.now() });
              logger.debug(
                { sessionName: record.name, recordState: fresh.state, runtimeState: state },
                'sessions/live: repaired drifted session record state from live runtime',
              );
            }
          }
          return { name: record.name, state, live: true, pendingCount: runtime.pendingCount };
        });
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: true, sessions }));
      } catch (err) {
        logger.warn({ err }, 'sessions/live: failed to assemble live session states');
        res.writeHead(500);
        res.end(JSON.stringify({ ok: false, error: 'failed to assemble live session states' }));
      }
      return;
    }

    if (url === EXECUTION_POOL_SDKS_HOOK_PATH) {
      const contentType = req.headers['content-type'] ?? '';
      if (!contentType.includes('application/json')) {
        res.writeHead(415, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: false, error: 'Content-Type must be application/json' }));
        return;
      }
      try {
        const body = JSON.parse(await readBody(req, 4096)) as Record<string, unknown>;
        const from = typeof body.from === 'string' ? body.from.trim() : '';
        if (rejectUnverifiedClaim(from)) return;
        if (!from || !getSession(from)) {
          res.writeHead(403, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ ok: false, error: 'execution pool sdk probe caller identity is unavailable' }));
          return;
        }
        const { probeExecutionPoolSdks } = await import('./sdk-execution-pool-probe.js');
        const probeResult = await probeExecutionPoolSdks({ callerSessionName: from });
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: true, ...probeResult }));
      } catch (err) {
        const status = (err as Error).message === 'body too large' ? 413 : 400;
        res.writeHead(status, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: false, error: status === 413 ? 'request body too large' : 'bad request' }));
      }
      return;
    }

    if (url === '/notify') {
      // /notify handler — existing CC hook behavior (no Content-Type enforcement)
      let msg: Record<string, unknown>;
      try {
        const body = await readBody(req, MAX_BODY_SIZE);
        msg = JSON.parse(body) as Record<string, unknown>;
      } catch (err) {
        const status = err instanceof Error && err.message === 'body too large' ? 413 : 400;
        if (!res.headersSent && !res.writableEnded) {
          res.writeHead(status, status === 413 ? { Connection: 'close' } : undefined);
          res.end(status === 413 ? 'payload too large' : 'bad request');
        }
        return;
      }
      const event = msg['event'] as string | undefined;
          const session = msg['session'] as string | undefined;

          if (!event || !session) {
            res.writeHead(400);
            res.end('missing event or session');
            return;
          }

          // Layer 2: verify session belongs to a daemon-managed CC session.
          // Hooks are global (~/.claude/settings.json) so any CC instance triggers
          // them. Without this check, a manually-started CC whose tmux pane happens
          // to live in a deck_ session would misroute events.
          const record = getSession(session);
          if (!record || record.agentType !== 'claude-code') {
            logger.debug({ session, event, agentType: record?.agentType }, 'Hook: ignored — not a managed claude-code session');
            res.writeHead(200);
            res.end('ignored');
            return;
          }

          const hasParticipantAuth = () =>
            readProcessSharedMachineParticipants(session).length > 0
            || readSenderParticipantTurn(session) !== null;
          if (hasParticipantAuth() && !hookCredentialMatches(session, req.headers)) {
            logger.warn({ session, event }, 'Hook: rejected /notify during active participant turn — missing or mismatched hook session credential');
            res.writeHead(403, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ ok: false, error: HOOK_SESSION_CREDENTIAL_ERROR }));
            return;
          }

          if (event === 'idle') {
            const agentType = (msg['agentType'] as string | undefined) ?? 'unknown';
            const initialInstanceId = record.sessionInstanceId;
            const initialRuntimeEpoch = record.runtimeEpoch;
            const idleActivityEpoch = readProcessSharedMachineActivityEpoch(session);
            logger.info({ session, agentType }, 'Hook: session idle');
            await refreshSessionWatcher(session);
            // Re-verify session identity and active participant window synchronously after async await
            // with zero awaits before emitting session.state=idle so a new participant turn cannot be erased.
            const latestRecord = getSession(session);
            if (!latestRecord || latestRecord.agentType !== 'claude-code'
              || (initialInstanceId && latestRecord.sessionInstanceId !== initialInstanceId)
              || (initialRuntimeEpoch && latestRecord.runtimeEpoch !== initialRuntimeEpoch)) {
              logger.debug({ session, event }, 'Hook: ignored idle after async refresh — session rotated or no longer managed claude-code');
              res.writeHead(200);
              res.end('ignored');
              return;
            }
            if (hasParticipantAuth() && !hookCredentialMatches(session, req.headers)) {
              logger.warn({ session, event }, 'Hook: rejected /notify post-refresh — participant turn started without valid hook session credential');
              res.writeHead(403, { 'Content-Type': 'application/json' });
              res.end(JSON.stringify({ ok: false, error: HOOK_SESSION_CREDENTIAL_ERROR }));
              return;
            }
            if (readProcessSharedMachineActivityEpoch(session) !== idleActivityEpoch) {
              logger.debug({ session, event }, 'Hook: ignored idle after async refresh — window activity epoch changed');
              res.writeHead(200);
              res.end('ignored');
              return;
            }
            onHook({ event: 'idle', session, agentType });
            timelineEmitter.emit(session, 'session.state', { state: 'idle' }, { source: 'hook', activityEpoch: idleActivityEpoch });
            upsertSession({ ...latestRecord, state: 'idle', updatedAt: Date.now() });
            // Drain queued messages when session becomes idle
            void drainQueue(session);
          } else if (event === 'notification') {
            const title = (msg['title'] as string | undefined) ?? '';
            const message = (msg['message'] as string | undefined) ?? '';
            logger.info({ session, title }, 'Hook: CC notification');
            onHook({ event: 'notification', session, title, message });
          } else if (event === 'tool_start') {
            const tool = (msg['tool'] as string | undefined) ?? 'unknown';
            const toolInput = msg['tool_input'] as Record<string, unknown> | undefined;
            const input = extractToolSummary(tool, toolInput);
            logger.debug({ session, tool }, 'Hook: tool start');
            onHook({ event: 'tool_start', session, tool });
            timelineEmitter.emit(session, 'session.state', { state: 'running' }, { source: 'hook' });
            timelineEmitter.emit(session, 'tool.call', { tool, ...(input ? { input } : {}) }, { source: 'hook' });
          } else if (event === 'tool_end') {
            logger.debug({ session }, 'Hook: tool end');
            onHook({ event: 'tool_end', session });
            timelineEmitter.emit(session, 'tool.result', {}, { source: 'hook' });
          } else if (event === 'mode_change') {
            const mode = (msg['mode'] as string | undefined) ?? '';
            const active = msg['active'] !== false;
            logger.debug({ session, mode, active }, 'Hook: mode change');
            timelineEmitter.emit(session, 'mode.state', { mode, active }, { source: 'hook' });
          }

      res.writeHead(200);
      res.end('ok');
      return;
    }

    // Unknown route
    res.writeHead(404);
    res.end();
    } catch (err) {
      logger.error({ err, url: req.url, method: req.method }, 'Hook server: unhandled request error');
      if (!res.headersSent && !res.writableEnded) {
        res.writeHead(500, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: false, error: FS_READ_ERROR_CODES.INTERNAL_ERROR }));
      } else if (!res.writableEnded) {
        res.end();
      }
    }
  });
  // Keep idle pooled connections open well past Node's 5s default to avoid undici ECONNRESET races under pauses.
  server.keepAliveTimeout = 60_000;
  server.headersTimeout = 65_000;

  const bind = options.bindListener ?? tryBind;
  /** Single publication entry point for BOTH startup and rebind, so the seam and
   *  the production path cannot diverge. */
  const publishVia = (target: number, context: string): Promise<PublishAttempt> => (
    options.publishRecord
      ? options.publishRecord(target, context, options.authorityHome)
      : publishAuthority(target, context, options.authorityHome)
  );
  const bindWithin = async (from: number): Promise<number> => {
    for (let attempt = 0; attempt < HOOK_BIND_RETRY_SPAN; attempt++) {
      const port = from + attempt;
      try {
        await bind(server, port);
        const address = server.address();
        const actualPort = typeof address === 'object' && address !== null
          ? address.port
          : port;
        boundPort = actualPort;
        activeHookPort = actualPort;
        setActiveCronHookPort(actualPort);
        setLiveHookServerPort(server, actualPort);
        return actualPort;
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code !== 'EADDRINUSE') throw err;
        logger.debug({ port }, 'Hook server: port in use, trying next');
      }
    }
    throw new Error(
      `Hook server: could not bind to any port in range ${from}-${from + HOOK_BIND_RETRY_SPAN - 1}`,
    );
  };

  // A listener that dies after a successful bind used to leave the daemon with
  // NO hook endpoint and a record pointing at a dead port, recoverable only by
  // restarting the whole daemon. Rebind + republish in place instead.
  const rebindRetry = {
    maxAttempts: options.rebindRetry?.maxAttempts ?? HOOK_REBIND_RETRY.maxAttempts,
    baseDelayMs: options.rebindRetry?.baseDelayMs ?? HOOK_REBIND_RETRY.baseDelayMs,
    capDelayMs: options.rebindRetry?.capDelayMs ?? HOOK_REBIND_RETRY.capDelayMs,
  };

  const sleep = (ms: number): Promise<void> => new Promise((resolve) => {
    const timer = setTimeout(resolve, ms);
    if (typeof timer.unref === 'function') timer.unref();
  });

  /** Close the listener if it is up. Re-entry is already blocked by
   *  `rebinding`, so the `'close'` this emits is ignored. */
  const releaseListener = async (): Promise<void> => {
    clearLiveHookServerPort(server);
    await resetMemoryMcpHttpSessions().catch(() => {});
    server.closeAllConnections?.();
    if (!server.listening) return;
    await new Promise<void>((resolve) => {
      server.close(() => resolve());
    });
  };

  serverCloseCleanups.set(server, async () => {
    clearSendCallbackWatchers();
    await closeMemoryMcpHttp();
  });
  server.on('close', () => {
    clearLiveHookServerPort(server);
    if (!rebinding && (!options.rebindOnListenerLoss || intentionallyClosing.has(server))) {
      clearSendCallbackWatchers();
      void closeMemoryMcpHttp();
    }
  });

  const rebindOnce = async (cause: string): Promise<number> => {
    // An `'error'` event does NOT imply the handle was released, and `listen()`
    // on a still-listening server throws ERR_SERVER_ALREADY_LISTEN - which is
    // not EADDRINUSE, so `bindWithin` rethrows and the whole recovery aborts.
    // Release the handle first.
    await releaseListener();
    const port = await bindWithin(loadPreferredPort(options.authorityHome));
    // Recovery is NOT complete until the authority is actually published:
    // clients route by the record, so a bound listener with a stale or
    // unwritten record leaves them pointed at the dead endpoint. Throwing keeps
    // the bounded retry running over BOTH steps.
    const attempt = await publishVia(port, `rebind:${cause}`);
    if (!attempt.published && attempt.reason !== HOOK_AUTHORITY_ERROR.publishSuppressedForTests) {
      // ROLL BACK THIS ATTEMPT'S LISTENER before failing.
      //
      // Previously only the NEXT `rebindOnce` closed it, so intermediate
      // attempts were cleaned up by accident and the FINAL failure left a live
      // listener bound to a port no client could discover - the listener /
      // authority split this work exists to eliminate, needing an unrelated
      // future close or a daemon restart to heal. An attempt that cannot
      // publish must leave nothing serving.
      await releaseListener();
      throw new HookRebindPublishError(port, attempt.reason ?? 'unknown', attempt.error);
    }
    return port;
  };

  const handleUnexpectedLoss = (cause: string, err?: unknown): void => {
    if (intentionallyClosing.has(server) || rebinding) return;
    if (!options.rebindOnListenerLoss) return;
    rebinding = true;
    logger.warn({ err, cause, port: activeHookPort }, 'Hook server: listener lost, rebinding');
    void (async () => {
      try {
        for (let attempt = 1; attempt <= rebindRetry.maxAttempts; attempt += 1) {
          try {
            const port = await rebindOnce(cause);
            logger.info({ port, cause, attempt }, 'Hook server: rebound and republished authority');
            return;
          } catch (rebindError) {
            if (attempt >= rebindRetry.maxAttempts) {
              // Belt and braces: `rebindOnce` already rolls back its own
              // listener, but the invariant asserted by the regression is
              // "after exhaustion nothing is serving", so enforce it here too
              // rather than relying on every failure path remembering.
              await releaseListener();
              await closeMemoryMcpHttp().catch(() => {});
              logger.error(
                { err: rebindError, cause, attempts: attempt, listening: server.listening },
                'Hook server: rebind failed; hook endpoint is down',
              );
              return;
            }
            // Every candidate in the bind window can be momentarily occupied,
            // so back off and try the whole window again rather than declaring
            // the endpoint permanently dead.
            const delay = boundedExponentialBackoffMs(
              rebindRetry.baseDelayMs,
              attempt,
              rebindRetry.capDelayMs,
            );
            logger.warn(
              { err: rebindError, cause, attempt, delay },
              'Hook server: rebind attempt failed, retrying',
            );
            await sleep(delay);
          }
        }
      } finally {
        rebinding = false;
      }
    })();
  };
  // Attached only AFTER the initial bind resolves, so `tryBind`'s one-shot
  // error handler still owns EADDRINUSE during discovery.
  //
  // The 'close' arm is why this is OPT-IN. A first cut tried to infer intent by
  // wrapping `server.close()`; that broke callers which close the server
  // directly (the daemon test suites) - the listener rebound mid-teardown and
  // in-flight requests died with ECONNRESET. Rather than guess, the daemon
  // declares that it wants self-healing and anyone holding the handle for their
  // own lifecycle (tests, embedders) keeps plain close() semantics.
  const armLossHandlers = (): void => {
    server.on('error', (err) => handleUnexpectedLoss('error', err));
    server.on('close', () => handleUnexpectedLoss('close'));
  };

  const port = await bindWithin(preferredPort);
  listenerBound = true;
  if (port !== preferredPort) {
    logger.info({ port, preferredPort }, 'Hook server: port conflict, using new port');
  } else {
    logger.info({ port }, 'Hook server listening');
  }

  // ── Startup is ONE bounded convergence transaction: bind AND owner-fenced
  // publish, or nothing.
  //
  // This result used to be discarded, and the rebind handler only fires on a
  // later `error`/`close`. So a single startup write failure or fence refusal
  // left a LIVE listener paired with a stale or missing authority record -
  // permanently, until an unrelated listener loss or a daemon restart. That is
  // exactly the reported live-51941 / stale-51915 split, reached without any
  // subsequent failure. A started hook server must never be undiscoverable.
  let published: PublishAttempt = { published: false, reason: 'not_attempted' };
  for (let attempt = 1; attempt <= rebindRetry.maxAttempts; attempt += 1) {
    published = await publishVia(port, 'start');
    if (published.published) break;
    // `publishSuppressedForTests` means publication was DELIBERATELY skipped by
    // the containment guard, not that it failed: the caller is an in-process
    // test runner that must never write the machine-global record. Retrying or
    // failing the start would be wrong - there is nothing to converge on.
    if (published.reason === HOOK_AUTHORITY_ERROR.publishSuppressedForTests) {
      logger.debug({ port }, 'Hook server: authority publication suppressed for a test runtime');
      break;
    }
    if (attempt >= rebindRetry.maxAttempts) break;
    const delay = boundedExponentialBackoffMs(
      rebindRetry.baseDelayMs,
      attempt,
      rebindRetry.capDelayMs,
    );
    logger.warn(
      { port, attempt, delay, reason: published.reason },
      'Hook server: startup authority publish failed, retrying',
    );
    await sleep(delay);
  }

  if (!published.published
    && published.reason !== HOOK_AUTHORITY_ERROR.publishSuppressedForTests) {
    // Fail closed: tear the listener down so nothing is serving an endpoint no
    // client can discover, then fail the start.
    logger.error(
      { port, reason: published.reason, attempts: rebindRetry.maxAttempts },
      'Hook server: startup authority publish exhausted; closing listener and failing start',
    );
    await closeHookServer(server).catch(() => {});
    throw new HookStartupPublishError(port, published.reason ?? 'unknown', rebindRetry.maxAttempts);
  }

  armLossHandlers();
  return { server, port };
}
