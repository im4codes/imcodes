import {
  ASK_ANSWER_COMMAND,
  ASK_ANSWER_RESOLVED_MSG,
  ASK_ANSWER_RESOLVED_SNAPSHOT_MSG,
  ASK_ANSWER_RESOLVED_SYNC_MSG,
  ASK_CANCEL_COMMAND,
} from '../../../shared/ask-answer.js';
import { TASK_PAIR_DECISION_MSG } from '../../../shared/task-pair-decision.js';
import { TASK_PAIR_SCHEDULING_FIELD } from '../../../shared/task-pair-suspension.js';
import { TASK_PAIR_TITLE_ACCESS_FIELD } from '../../../shared/task-pair-title-access.js';
import type { Database } from '../db/client.js';
import { resolveEffectiveShareCoverage } from '../db/tab-sharing.js';
import { companionTicketClaims, parseCompanionTicketClaims } from '../security/companion-ws.js';
import { evaluateP2pSendTargetScope } from '../share/p2p-send-scope.js';
import { DAEMON_COMMAND_TYPES } from '../../../shared/daemon-command-types.js';
import { TRANSPORT_SESSION_AGENT_TYPES } from '../../../shared/agent-types.js';
import { SHARED_MACHINE_AUTHORITY_FIELD, SHARE_PROCESS_INPUT_COMMANDS } from '../../../shared/shared-machine-authority.js';
import { TRANSPORT_MSG } from '../../../shared/transport-events.js';
import { FS_TRANSPORT_MSG } from '../../../shared/fs-transport-messages.js';
import { P2P_MSG } from '../../../shared/p2p-messages.js';
import { P2P_CONFIG_MSG } from '../../../shared/p2p-config-events.js';
import { isP2pSavedConfig, sanitizeP2pSavedConfig } from '../../../shared/p2p-modes.js';
import { collectRoutedSessionNames } from '../../../shared/p2p-routing-fields.js';
import { isIncognitoSession } from '../../../shared/session-incognito-types.js';
import {
  SHARE_BROWSER_COMMANDS,
  isSharedServerParticipant,
  rawSubSessionIdFromDisplayName,
  getShareScopedCommandPolicy,
  shareCancelDispatchDenial,
  shareTargetKey,
  type EffectiveCoverage,
  type ShareAuthorizationSnapshot,
  type ShareDenialReason,
  type ShareScopedTicketClaims,
  type SharedActorEnvelope,
  type ShareTarget,
} from '../../../shared/tab-sharing.js';
import { REPO_MSG } from '../../../shared/repo-types.js';
import { FS_SESSION_ROOT_PATH } from '../../../src/shared/transport/fs.js';
import { TIMELINE_MESSAGES } from '../../../shared/timeline-protocol.js';
import { TASK_PAIR_TIMELINE_EVENT } from '../../../shared/task-pair.js';
import { LIVE_CONTROL_VOICE_SUMMARY_COMMAND } from '../../../shared/live-control-voice-summary.js';
import { SESSION_CONTROL_RPC_MSG } from '../../../shared/session-mcp-control.js';
import {
  DIRECT_FILE_TRANSFER_DIRECTION,
  DIRECT_FILE_TRANSFER_MSG,
} from '../../../shared/direct-file-transfer.js';
import { decodeSessionIdentityDirectHandle } from '../../../shared/session-identity.js';
import { SESSION_IDENTITY_WS } from '../../../shared/session-identity-ws.js';
import { TRANSPORT_QUEUE_COMMANDS } from '../../../shared/transport-queue-types.js';
import { CC_PRESET_MSG } from '../../../shared/cc-presets.js';
import { SUPERVISION_TASK_CONSOLE_MSG } from '../../../shared/supervision-task-console.js';
import { SESSION_GROUP_CLONE_MSG, mainSessionNameForProjectSlug } from '../../../shared/session-group-clone.js';
import { sanitizeProjectName } from '../../../shared/sanitize-project-name.js';
import {
  projectSharedSessionSupervisionMode,
  SUPERVISION_MODE_PROJECTION_KEY,
} from '../../../shared/supervision-config.js';
import { isEmbeddingStatus } from '../../../shared/embedding-status.js';
import { DAEMON_STATS_MSG, DAEMON_STATS_NUMERIC_KEYS } from '../../../shared/daemon-stats.js';
import { isDirectConnectivityRuntimeStatus } from '../../../shared/direct-file-transfer.js';
import { sanitizeProviderQuotaMeta } from '../../../shared/provider-quota.js';
import { isTransportEffortLevel } from '../../../shared/effort-levels.js';
import { EXECUTION_CLONE_KIND } from '../../../shared/execution-clone.js';

export { shareTargetKey };
export type { EffectiveCoverage, ShareTarget };

export type ShareReason = Extract<
  ShareDenialReason,
  | 'share-role-denied'
  | 'share-direct-surface-denied'
  | 'share-rate-limited'
  | 'share-revoked'
  | 'share-expired'
  | 'share-target-unavailable'
  | 'share-role-changed'
  | 'share-ticket-invalid'
  | 'share-cancel-unsupported'
  | 'share-dispatch-changed'
  | 'share-comment-invalid'
>;

export type ShareScopedSocketState = {
  userId: string;
  actorDisplayName: string;
  ticketId: string;
  target: ShareTarget;
  /** Original ticket target; target may be widened while a server grant is active. */
  requestedTarget?: ShareTarget;
  snapshot: ShareAuthorizationSnapshot;
  connectedAt: number;
  coveredSessionNames?: readonly string[];
  coveredProjectDirs?: readonly string[];
  /** When coverage was last re-resolved from the DB; bounds snapshot staleness. */
  coverageCheckedAt?: number;
  /** The bridge's share-change epoch when `snapshot` was read; an older value means a grant changed since. */
  coverageEpoch?: number;
};

export type ShareCoverageResolver = (input: {
  db: Database;
  serverId: string;
  userId: string;
  target: ShareTarget;
  now: number;
}) => Promise<EffectiveCoverage | null>;

export type ShareCommandDecision =
  | { allowed: true; requiresDaemon?: boolean; stampedMessage?: Record<string, unknown> }
  | { allowed: false; reason: ShareReason; closeSocket?: boolean };

type ShareCommandPolicy =
  | { kind: 'allow-covered-read'; requireTarget: boolean; requireCanonicalSessionName?: boolean }
  | { kind: 'allow-main-covered-read' }
  | { kind: 'participant-covered-action' }
  | { kind: 'participant-bound-action' }
  | { kind: 'participant-discussion-start' }
  | { kind: 'participant-send' }
  | { kind: 'participant-model-switch' }
  | { kind: 'participant-model-list' }
  | { kind: 'participant-preset-list' }
  | { kind: 'participant-p2p-config-save' }
  | { kind: 'participant-cancel' }
  /** Owner-equivalent only for a whole-server participant, never a tab share. */
  | { kind: 'server-participant-action' }
  /** An inert lease contains no file authority and is deliberately role-neutral. */
  | { kind: 'direct-file-lease' }
  /** Direction selects FILE_WRITE (upload) or FILE_READ (preview download). */
  | { kind: 'direct-file-operation' }
  /** Router-owned, exact bound-operation follow-up (cancel/status). */
  | { kind: 'direct-file-bound-operation' }
  | { kind: 'deny'; reason: ShareReason };

export type ShareBridgeCommandInventoryEntry = {
  bridgeCommand: string;
  sharedCommand: string;
  policy: ShareCommandPolicy;
};

export const SHARE_WS_TICKET_TYPE = 'share-ws-ticket';

export const SHARE_REASONS = {
  ROLE_DENIED: 'share-role-denied',
  DIRECT_SURFACE_DENIED: 'share-direct-surface-denied',
  RATE_LIMITED: 'share-rate-limited',
  REVOKED: 'share-revoked',
  EXPIRED: 'share-expired',
  TARGET_UNAVAILABLE: 'share-target-unavailable',
  ROLE_CHANGED: 'share-role-changed',
  TICKET_INVALID: 'share-ticket-invalid',
  CANCEL_UNSUPPORTED: 'share-cancel-unsupported',
  DISPATCH_CHANGED: 'share-dispatch-changed',
  COMMENT_INVALID: 'share-comment-invalid',
} as const satisfies Record<string, ShareReason>;

export type ShareSubSessionRecordLookup = {
  /** True when live bridge state or persistent DB already knows a sub-session with this ID/name. */
  exists: boolean;
  /** Authoritative parentSession from live runtime state or DB (null when absent/unconfirmable). */
  parentSession: string | null;
  /** True when this sub-session is already tracked as incognito on the server. */
  incognito?: boolean;
  /** True when DB lookup failed so ownership could not be verified. */
  lookupFailed?: boolean;
};

export type ShareLifecycleTargetContext = {
  subSessionRecord?: ShareSubSessionRecordLookup;
  parentIncognito?: boolean;
  targetIncognito?: boolean;
};

export const SHARE_LIFECYCLE_ACTOR_COMMANDS: ReadonlySet<string> = new Set([
  'session.start',
  'session.restart',
  'subsession.start',
  'subsession.restart',
]);

const SHARE_MODEL_CATALOG_AGENT_TYPES: ReadonlySet<string> = new Set(TRANSPORT_SESSION_AGENT_TYPES);

const SHARE_PRESET_MODEL_CATALOG_AGENT_TYPES = new Set([
  'claude-code-sdk',
  'qwen',
]);

function denyFromShared(sharedCommand: string): ShareCommandPolicy {
  const policy = getShareScopedCommandPolicy(sharedCommand);
  if (policy.disposition !== 'deny' || !policy.reason) {
    throw new Error(`Share WS command ${sharedCommand} must be denied by shared policy`);
  }
  return { kind: 'deny', reason: policy.reason as ShareReason };
}

export const SHARE_WS_COMMAND_POLICY_INVENTORY: readonly ShareBridgeCommandInventoryEntry[] = [
  { bridgeCommand: 'terminal.subscribe', sharedCommand: SHARE_BROWSER_COMMANDS.TERMINAL_OUTPUT, policy: { kind: 'allow-covered-read', requireTarget: true } },
  { bridgeCommand: 'terminal.unsubscribe', sharedCommand: SHARE_BROWSER_COMMANDS.TERMINAL_OUTPUT, policy: { kind: 'allow-covered-read', requireTarget: true } },
  { bridgeCommand: 'terminal.snapshot_request', sharedCommand: SHARE_BROWSER_COMMANDS.TERMINAL_SNAPSHOT, policy: { kind: 'allow-covered-read', requireTarget: true } },
  { bridgeCommand: TRANSPORT_MSG.CHAT_SUBSCRIBE, sharedCommand: SHARE_BROWSER_COMMANDS.CHAT_HISTORY, policy: { kind: 'allow-covered-read', requireTarget: true } },
  { bridgeCommand: TRANSPORT_MSG.CHAT_UNSUBSCRIBE, sharedCommand: SHARE_BROWSER_COMMANDS.CHAT_HISTORY, policy: { kind: 'allow-covered-read', requireTarget: true } },
  { bridgeCommand: TRANSPORT_MSG.CHAT_HISTORY, sharedCommand: SHARE_BROWSER_COMMANDS.CHAT_HISTORY, policy: { kind: 'allow-covered-read', requireTarget: true } },
  { bridgeCommand: TIMELINE_MESSAGES.SUBSCRIBE, sharedCommand: SHARE_BROWSER_COMMANDS.CHAT_HISTORY, policy: { kind: 'allow-covered-read', requireTarget: true, requireCanonicalSessionName: true } },
  { bridgeCommand: TIMELINE_MESSAGES.UNSUBSCRIBE, sharedCommand: SHARE_BROWSER_COMMANDS.CHAT_HISTORY, policy: { kind: 'allow-covered-read', requireTarget: true, requireCanonicalSessionName: true } },
  { bridgeCommand: TIMELINE_MESSAGES.HISTORY_REQUEST, sharedCommand: SHARE_BROWSER_COMMANDS.CHAT_HISTORY, policy: { kind: 'allow-covered-read', requireTarget: true } },
  { bridgeCommand: TIMELINE_MESSAGES.REPLAY_REQUEST, sharedCommand: SHARE_BROWSER_COMMANDS.CHAT_HISTORY, policy: { kind: 'allow-covered-read', requireTarget: true } },
  { bridgeCommand: TIMELINE_MESSAGES.PAGE_REQUEST, sharedCommand: SHARE_BROWSER_COMMANDS.CHAT_HISTORY, policy: { kind: 'allow-covered-read', requireTarget: true } },
  { bridgeCommand: TIMELINE_MESSAGES.DETAIL_REQUEST, sharedCommand: SHARE_BROWSER_COMMANDS.CHAT_HISTORY, policy: { kind: 'allow-covered-read', requireTarget: true } },
  { bridgeCommand: 'discussion.start', sharedCommand: SHARE_BROWSER_COMMANDS.DISCUSSION_START, policy: { kind: 'participant-discussion-start' } },
  { bridgeCommand: 'session.send', sharedCommand: SHARE_BROWSER_COMMANDS.SESSION_SEND, policy: { kind: 'participant-send' } },
  { bridgeCommand: ASK_ANSWER_COMMAND, sharedCommand: SHARE_BROWSER_COMMANDS.SESSION_SEND, policy: { kind: 'deny', reason: SHARE_REASONS.DIRECT_SURFACE_DENIED } },
  { bridgeCommand: ASK_CANCEL_COMMAND, sharedCommand: SHARE_BROWSER_COMMANDS.SESSION_SEND, policy: { kind: 'deny', reason: SHARE_REASONS.DIRECT_SURFACE_DENIED } },
  { bridgeCommand: LIVE_CONTROL_VOICE_SUMMARY_COMMAND, sharedCommand: SHARE_BROWSER_COMMANDS.SESSION_SEND, policy: { kind: 'deny', reason: SHARE_REASONS.DIRECT_SURFACE_DENIED } },
  { bridgeCommand: SESSION_GROUP_CLONE_MSG.START, sharedCommand: SHARE_BROWSER_COMMANDS.SESSION_GROUP_CLONE, policy: { kind: 'server-participant-action' } },
  { bridgeCommand: SESSION_GROUP_CLONE_MSG.CANCEL, sharedCommand: SHARE_BROWSER_COMMANDS.SESSION_GROUP_CLONE, policy: { kind: 'server-participant-action' } },
  { bridgeCommand: 'subsession.set_model', sharedCommand: SHARE_BROWSER_COMMANDS.SESSION_MODEL_SWITCH, policy: { kind: 'participant-model-switch' } },
  { bridgeCommand: TRANSPORT_MSG.LIST_MODELS, sharedCommand: SHARE_BROWSER_COMMANDS.SESSION_MODEL_LIST, policy: { kind: 'participant-model-list' } },
  { bridgeCommand: CC_PRESET_MSG.LIST, sharedCommand: SHARE_BROWSER_COMMANDS.SESSION_PRESET_LIST, policy: { kind: 'participant-preset-list' } },
  { bridgeCommand: SUPERVISION_TASK_CONSOLE_MSG.SUBSCRIBE, sharedCommand: SHARE_BROWSER_COMMANDS.SUPERVISION_TASK_CONSOLE_READ, policy: { kind: 'allow-main-covered-read' } },
  { bridgeCommand: SUPERVISION_TASK_CONSOLE_MSG.UNSUBSCRIBE, sharedCommand: SHARE_BROWSER_COMMANDS.SUPERVISION_TASK_CONSOLE_READ, policy: { kind: 'allow-main-covered-read' } },
  { bridgeCommand: SUPERVISION_TASK_CONSOLE_MSG.ACK, sharedCommand: SHARE_BROWSER_COMMANDS.SUPERVISION_TASK_CONSOLE_READ, policy: { kind: 'allow-main-covered-read' } },
  { bridgeCommand: TASK_PAIR_DECISION_MSG.HISTORY, sharedCommand: SHARE_BROWSER_COMMANDS.SUPERVISION_TASK_CONSOLE_READ, policy: { kind: 'allow-main-covered-read' } },
  { bridgeCommand: TASK_PAIR_DECISION_MSG.FEEDBACK, sharedCommand: SHARE_BROWSER_COMMANDS.SESSION_SEND, policy: { kind: 'participant-covered-action' } },
  { bridgeCommand: SUPERVISION_TASK_CONSOLE_MSG.BRIEF_REQUEST, sharedCommand: SHARE_BROWSER_COMMANDS.SUPERVISION_TASK_CONSOLE_READ, policy: { kind: 'allow-main-covered-read' } },
  { bridgeCommand: DAEMON_COMMAND_TYPES.SESSION_CANCEL, sharedCommand: SHARE_BROWSER_COMMANDS.SESSION_CANCEL, policy: { kind: 'participant-cancel' } },
  { bridgeCommand: SESSION_IDENTITY_WS.RESOLVE_QUERY, sharedCommand: SHARE_BROWSER_COMMANDS.SESSION_IDENTITY_REFRESH, policy: { kind: 'participant-covered-action' } },
  { bridgeCommand: DAEMON_COMMAND_TYPES.SESSION_IDENTITY_REFRESH, sharedCommand: SHARE_BROWSER_COMMANDS.SESSION_IDENTITY_REFRESH, policy: { kind: 'participant-covered-action' } },
  { bridgeCommand: 'get_sessions', sharedCommand: SHARE_BROWSER_COMMANDS.SESSION_LIST, policy: { kind: 'allow-covered-read', requireTarget: false } },
  { bridgeCommand: ASK_ANSWER_RESOLVED_SYNC_MSG, sharedCommand: SHARE_BROWSER_COMMANDS.SESSION_LIST, policy: { kind: 'allow-covered-read', requireTarget: false } },
  { bridgeCommand: 'discussion.comment', sharedCommand: SHARE_BROWSER_COMMANDS.DISCUSSION_COMMENT, policy: { kind: 'allow-covered-read', requireTarget: false } },
  { bridgeCommand: 'fs.ls', sharedCommand: SHARE_BROWSER_COMMANDS.FILE_BROWSE, policy: { kind: 'allow-covered-read', requireTarget: true } },
  { bridgeCommand: 'fs.read', sharedCommand: SHARE_BROWSER_COMMANDS.FILE_READ, policy: { kind: 'allow-covered-read', requireTarget: true } },
  { bridgeCommand: 'file.search', sharedCommand: SHARE_BROWSER_COMMANDS.FILE_SEARCH, policy: { kind: 'allow-covered-read', requireTarget: true } },
  { bridgeCommand: 'fs.git_status', sharedCommand: SHARE_BROWSER_COMMANDS.REPO_STATUS, policy: { kind: 'allow-covered-read', requireTarget: true } },
  { bridgeCommand: 'fs.git_diff', sharedCommand: SHARE_BROWSER_COMMANDS.REPO_DIFF, policy: { kind: 'allow-covered-read', requireTarget: true } },
  { bridgeCommand: 'fs.mkdir', sharedCommand: SHARE_BROWSER_COMMANDS.FILE_WRITE, policy: { kind: 'participant-covered-action' } },
  { bridgeCommand: 'fs.write', sharedCommand: SHARE_BROWSER_COMMANDS.FILE_WRITE, policy: { kind: 'participant-covered-action' } },
  { bridgeCommand: FS_TRANSPORT_MSG.RENAME, sharedCommand: SHARE_BROWSER_COMMANDS.FILE_EDIT, policy: { kind: 'participant-covered-action' } },
  { bridgeCommand: FS_TRANSPORT_MSG.DELETE, sharedCommand: SHARE_BROWSER_COMMANDS.FILE_DELETE, policy: { kind: 'participant-covered-action' } },
  // A v2 lease is deliberately inert: it contains no session, preview handle,
  // upload metadata, or file authority.  Do not accidentally turn prewarm or
  // rebind into FILE_READ/FILE_WRITE authorization here.
  { bridgeCommand: DIRECT_FILE_TRANSFER_MSG.LEASE_INIT, sharedCommand: SHARE_BROWSER_COMMANDS.FILE_READ, policy: { kind: 'direct-file-lease' } },
  { bridgeCommand: DIRECT_FILE_TRANSFER_MSG.LEASE_REBIND, sharedCommand: SHARE_BROWSER_COMMANDS.FILE_READ, policy: { kind: 'direct-file-lease' } },
  { bridgeCommand: DIRECT_FILE_TRANSFER_MSG.LEASE_OFFER, sharedCommand: SHARE_BROWSER_COMMANDS.FILE_READ, policy: { kind: 'direct-file-lease' } },
  { bridgeCommand: DIRECT_FILE_TRANSFER_MSG.LEASE_ICE, sharedCommand: SHARE_BROWSER_COMMANDS.FILE_READ, policy: { kind: 'direct-file-lease' } },
  // This entry names FILE_READ for inventory coverage; evaluation below maps
  // upload to FILE_WRITE and preview download to FILE_READ from the validated
  // direction field before the frame reaches the direct-file router.
  { bridgeCommand: DIRECT_FILE_TRANSFER_MSG.OPERATION_INIT, sharedCommand: SHARE_BROWSER_COMMANDS.FILE_READ, policy: { kind: 'direct-file-operation' } },
  // These frames carry no operation selector beyond router-owned exact
  // bindings.  The router rechecks user/tab/lease/attempt before forwarding.
  { bridgeCommand: DIRECT_FILE_TRANSFER_MSG.CANCEL, sharedCommand: SHARE_BROWSER_COMMANDS.FILE_READ, policy: { kind: 'direct-file-bound-operation' } },
  { bridgeCommand: DIRECT_FILE_TRANSFER_MSG.STATUS_QUERY, sharedCommand: SHARE_BROWSER_COMMANDS.FILE_READ, policy: { kind: 'direct-file-bound-operation' } },

  { bridgeCommand: 'session.start', sharedCommand: SHARE_BROWSER_COMMANDS.SESSION_START, policy: { kind: 'participant-covered-action' } },
  { bridgeCommand: 'session.stop', sharedCommand: SHARE_BROWSER_COMMANDS.SESSION_STOP, policy: denyFromShared(SHARE_BROWSER_COMMANDS.SESSION_STOP) },
  { bridgeCommand: 'session.restart', sharedCommand: SHARE_BROWSER_COMMANDS.SESSION_RESTART, policy: { kind: 'participant-covered-action' } },
  { bridgeCommand: 'session.input', sharedCommand: SHARE_BROWSER_COMMANDS.TERMINAL_INPUT, policy: { kind: 'participant-covered-action' } },
  { bridgeCommand: 'session.resize', sharedCommand: SHARE_BROWSER_COMMANDS.TERMINAL_RESIZE, policy: { kind: 'participant-covered-action' } },
  { bridgeCommand: 'session.edit_queued_message', sharedCommand: SHARE_BROWSER_COMMANDS.QUEUE_EDIT, policy: { kind: 'participant-covered-action' } },
  { bridgeCommand: 'session.undo_queued_message', sharedCommand: SHARE_BROWSER_COMMANDS.QUEUE_UNDO, policy: { kind: 'participant-covered-action' } },
  { bridgeCommand: TRANSPORT_QUEUE_COMMANDS.APPEND_MESSAGES, sharedCommand: SHARE_BROWSER_COMMANDS.QUEUE_APPEND, policy: { kind: 'participant-covered-action' } },
  { bridgeCommand: 'subsession.start', sharedCommand: SHARE_BROWSER_COMMANDS.SUBSESSION_START, policy: { kind: 'participant-covered-action' } },
  { bridgeCommand: 'subsession.stop', sharedCommand: SHARE_BROWSER_COMMANDS.SUBSESSION_STOP, policy: denyFromShared(SHARE_BROWSER_COMMANDS.SUBSESSION_STOP) },
  { bridgeCommand: 'subsession.restart', sharedCommand: SHARE_BROWSER_COMMANDS.SUBSESSION_RESTART, policy: { kind: 'participant-covered-action' } },
  { bridgeCommand: P2P_CONFIG_MSG.SAVE, sharedCommand: SHARE_BROWSER_COMMANDS.P2P_CONFIG_SAVE, policy: { kind: 'participant-p2p-config-save' } },
  { bridgeCommand: TRANSPORT_MSG.APPROVAL_RESPONSE, sharedCommand: SHARE_BROWSER_COMMANDS.CHAT_APPROVAL_RESPONSE, policy: { kind: 'participant-covered-action' } },
  { bridgeCommand: TRANSPORT_MSG.PROVIDER_STATUS, sharedCommand: SHARE_BROWSER_COMMANDS.PROVIDER_STATUS, policy: denyFromShared(SHARE_BROWSER_COMMANDS.PROVIDER_STATUS) },
  { bridgeCommand: TRANSPORT_MSG.LIST_SESSIONS, sharedCommand: SHARE_BROWSER_COMMANDS.PROVIDER_LIST, policy: denyFromShared(SHARE_BROWSER_COMMANDS.PROVIDER_LIST) },
  { bridgeCommand: 'provider.sync_sessions', sharedCommand: SHARE_BROWSER_COMMANDS.PROVIDER_LIST, policy: denyFromShared(SHARE_BROWSER_COMMANDS.PROVIDER_LIST) },
  { bridgeCommand: 'fs.edit', sharedCommand: SHARE_BROWSER_COMMANDS.FILE_EDIT, policy: { kind: 'participant-covered-action' } },
  { bridgeCommand: 'fs.patch', sharedCommand: SHARE_BROWSER_COMMANDS.FILE_PATCH, policy: { kind: 'participant-covered-action' } },
  { bridgeCommand: REPO_MSG.DETECT, sharedCommand: SHARE_BROWSER_COMMANDS.REPO_STATUS, policy: { kind: 'allow-covered-read', requireTarget: true } },
  { bridgeCommand: REPO_MSG.LIST_BRANCHES, sharedCommand: SHARE_BROWSER_COMMANDS.REPO_SEARCH, policy: { kind: 'allow-covered-read', requireTarget: true } },
  { bridgeCommand: REPO_MSG.CHECKOUT_BRANCH, sharedCommand: SHARE_BROWSER_COMMANDS.REPO_BRANCH, policy: { kind: 'participant-covered-action' } },
  { bridgeCommand: REPO_MSG.LIST_COMMITS, sharedCommand: SHARE_BROWSER_COMMANDS.REPO_SEARCH, policy: { kind: 'allow-covered-read', requireTarget: true } },
  { bridgeCommand: REPO_MSG.LIST_ISSUES, sharedCommand: SHARE_BROWSER_COMMANDS.REPO_SEARCH, policy: { kind: 'allow-covered-read', requireTarget: true } },
  { bridgeCommand: REPO_MSG.LIST_PRS, sharedCommand: SHARE_BROWSER_COMMANDS.REPO_SEARCH, policy: { kind: 'allow-covered-read', requireTarget: true } },
  { bridgeCommand: REPO_MSG.LIST_ACTIONS, sharedCommand: SHARE_BROWSER_COMMANDS.REPO_SEARCH, policy: { kind: 'allow-covered-read', requireTarget: true } },
  { bridgeCommand: REPO_MSG.ACTION_DETAIL, sharedCommand: SHARE_BROWSER_COMMANDS.REPO_SEARCH, policy: { kind: 'allow-covered-read', requireTarget: true } },
  { bridgeCommand: REPO_MSG.COMMIT_DETAIL, sharedCommand: SHARE_BROWSER_COMMANDS.REPO_SEARCH, policy: { kind: 'allow-covered-read', requireTarget: true } },
  { bridgeCommand: REPO_MSG.PR_DETAIL, sharedCommand: SHARE_BROWSER_COMMANDS.REPO_SEARCH, policy: { kind: 'allow-covered-read', requireTarget: true } },
  { bridgeCommand: REPO_MSG.ISSUE_DETAIL, sharedCommand: SHARE_BROWSER_COMMANDS.REPO_SEARCH, policy: { kind: 'allow-covered-read', requireTarget: true } },
  { bridgeCommand: 'memory.skill.query', sharedCommand: SHARE_BROWSER_COMMANDS.MEMORY_QUERY, policy: { kind: 'participant-covered-action' } },
];

function assertShareCommandInventoryEntry(entry: ShareBridgeCommandInventoryEntry): void {
  if (entry.policy.kind === 'server-participant-action') {
    const sharedPolicy = getShareScopedCommandPolicy(entry.sharedCommand);
    if (sharedPolicy.disposition !== 'deny') {
      throw new Error(`Whole-server-only command ${entry.sharedCommand} must remain denied to tab shares`);
    }
    return;
  }
  if (entry.policy.kind === 'deny') return;
  const sharedPolicy = getShareScopedCommandPolicy(entry.sharedCommand);
  if (sharedPolicy.disposition !== 'allow') {
    throw new Error(`Share WS command ${entry.sharedCommand} must be allowed by shared policy`);
  }
  if (entry.policy.kind === 'allow-covered-read') {
    if (entry.policy.requireTarget !== (sharedPolicy.scope === 'concrete-tab')) {
      throw new Error(`Share WS command ${entry.bridgeCommand} target requirement does not match shared policy`);
    }
    return;
  }
  if (entry.policy.kind === 'allow-main-covered-read') {
    if (sharedPolicy.scope !== 'concrete-tab' || sharedPolicy.minRole !== undefined) {
      throw new Error(`Task console read ${entry.bridgeCommand} must be a viewer-readable concrete-tab policy`);
    }
    return;
  }
  if (entry.policy.kind === 'direct-file-lease' || entry.policy.kind === 'direct-file-bound-operation') {
    if (sharedPolicy.minRole !== undefined) {
      throw new Error(`Inert/bound direct-file frame ${entry.bridgeCommand} must not grant participant-only file access`);
    }
    return;
  }
  if (entry.policy.kind === 'direct-file-operation') {
    if (sharedPolicy.minRole !== undefined) {
      throw new Error('Direct preview download must retain viewer FILE_READ policy');
    }
    const writePolicy = getShareScopedCommandPolicy(SHARE_BROWSER_COMMANDS.FILE_WRITE);
    if (writePolicy.disposition !== 'allow' || writePolicy.minRole !== 'participant') {
      throw new Error('Direct upload must be covered by participant FILE_WRITE policy');
    }
    return;
  }
  if (sharedPolicy.minRole !== 'participant') {
    throw new Error(`Share WS command ${entry.sharedCommand} must require participant role`);
  }
}

export const SHARE_SCOPED_COMMAND_POLICY = new Map<string, ShareCommandPolicy>(
  SHARE_WS_COMMAND_POLICY_INVENTORY.map((entry) => {
    assertShareCommandInventoryEntry(entry);
    return [entry.bridgeCommand, entry.policy];
  }),
);

type DaemonMessagePolicy = {
  target: (msg: Record<string, unknown>) => ShareTarget | null;
  redact?: (msg: Record<string, unknown>, state: ShareScopedSocketState) => Record<string, unknown> | null;
  /**
   * Set only when `redact` narrows a server-scoped message to what the
   * receiving socket actually covers.
   *
   * A `kind: 'server'` target names no session, so the per-session coverage
   * check cannot run on it. Without this flag such a message is delivered only
   * to a socket whose own share is server-scoped. `session_list` opts in
   * because `redactSessionList` drops the rows a narrower share does not cover;
   * `discussion.*` and `p2p.run.*` must not, because they carry content from
   * sessions the receiving socket may have no share for at all.
   */
  scopesServerTargetInRedact?: true;
  /**
   * Task-console authority is visible only through the exact MAIN tab share of
   * the coordinator or a whole-server share (which covers it); a sub-session
   * share never receives it.
   */
  mainOrServerShareOnly?: true;
};

export const SHARE_SCOPED_DAEMON_MESSAGE_POLICY = new Map<string, DaemonMessagePolicy>([
  [DAEMON_STATS_MSG, {
    target: serverFieldTarget,
    redact: redactDaemonStatsForParticipant,
    // Stats contain no session transcript and are rebuilt from a strict
    // allowlist below, so a concrete tab participant may see the same status
    // bar as the owner without gaining whole-server session visibility.
    scopesServerTargetInRedact: true,
  }],
  ['terminal.diff', { target: terminalDiffTarget }],
  ['terminal_update', { target: terminalUpdateTarget }],
  ['terminal.raw_replay', { target: sessionNameFieldTarget }],
  ['terminal.stream_reset', { target: sessionFieldTarget }],
  ['session.event', { target: sessionFieldTarget }],
  ['session_event', { target: sessionFieldTarget }],
  ['session.idle', { target: sessionFieldTarget }],
  ['session.notification', { target: sessionFieldTarget }],
  ['session.tool', { target: sessionFieldTarget }],
  ['command.ack', { target: sessionFieldTarget, redact: redactActiveDispatchForViewers }],
  ['command.failed', { target: sessionFieldTarget }],
  [ASK_ANSWER_RESOLVED_MSG, { target: sessionNameFieldTarget }],
  [ASK_ANSWER_RESOLVED_SNAPSHOT_MSG, {
    target: serverFieldTarget,
    redact: redactAskAnswerResolvedSnapshot,
    scopesServerTargetInRedact: true,
  }],
  ['subsession.response', { target: sessionNameFieldTarget }],
  ['subsession.created', { target: serverFieldTarget, redact: redactSubsessionCreated, scopesServerTargetInRedact: true }],
  ['subsession.removed', { target: serverFieldTarget, redact: redactSubsessionRemoved, scopesServerTargetInRedact: true }],
  [SESSION_CONTROL_RPC_MSG.SUBSESSION_LABEL_UPDATED, { target: sessionNameFieldTarget }],
  ['timeline.event', {
    target: timelineEventTarget,
    redact: redactTimelineEventPairInfo,
  }],
  // Covered participants have the same Pair view as owners. Only viewers retain the restricted projection.
  [SUPERVISION_TASK_CONSOLE_MSG.SNAPSHOT, { target: supervisionTaskConsoleTarget, mainOrServerShareOnly: true, redact: redactPairInfoDeep }],
  [SUPERVISION_TASK_CONSOLE_MSG.DELTA, { target: supervisionTaskConsoleTarget, mainOrServerShareOnly: true, redact: redactPairInfoDeep }],
  [SUPERVISION_TASK_CONSOLE_MSG.RESYNC_REQUIRED, { target: supervisionTaskConsoleTarget, mainOrServerShareOnly: true }],
  [SUPERVISION_TASK_CONSOLE_MSG.UNAVAILABLE, { target: supervisionTaskConsoleTarget, mainOrServerShareOnly: true }],
  [SUPERVISION_TASK_CONSOLE_MSG.PAIR_DELTA, { target: supervisionTaskConsoleTarget, mainOrServerShareOnly: true, redact: redactPairInfoDeep }],
  [TASK_PAIR_DECISION_MSG.RESPONSE, { target: supervisionTaskConsoleTarget, mainOrServerShareOnly: true, redact: redactPairInfoDeep }],
  [SUPERVISION_TASK_CONSOLE_MSG.BRIEF_RESPONSE, { target: supervisionTaskConsoleTarget, mainOrServerShareOnly: true, redact: redactBriefResponse }],
  [TRANSPORT_MSG.CHAT_HISTORY, {
    target: sessionIdFieldTarget,
    redact: redactTransportHistory,
  }],
  [TRANSPORT_MSG.MODELS_RESPONSE, {
    target: sessionNameFieldTarget,
    redact: redactParticipantModelCatalog,
  }],
  [CC_PRESET_MSG.LIST_RESPONSE, {
    target: sessionNameFieldTarget,
    redact: redactParticipantPresetCatalog,
  }],
  ['chat.delta', { target: sessionIdFieldTarget }],
  ['chat.complete', { target: sessionIdFieldTarget }],
  ['chat.error', { target: sessionIdFieldTarget }],
  ['chat.status', { target: sessionIdFieldTarget, redact: redactActiveDispatchForViewers }],
  ['chat.tool', { target: sessionIdFieldTarget }],
  ['chat.approval', { target: sessionIdFieldTarget }],
  ['discussion.started', { target: sharedActorTarget }],
  ['discussion.update', { target: sharedActorTarget }],
  ['discussion.done', { target: sharedActorTarget }],
  ['discussion.error', { target: sharedActorTarget }],
  ['discussion.list', { target: sharedActorTarget }],
  [P2P_MSG.RUN_STARTED, { target: p2pRunStartedTarget }],
  [P2P_MSG.RUN_UPDATE, { target: p2pRunScopedTarget }],
  [P2P_MSG.RUN_COMPLETE, { target: p2pRunScopedTarget }],
  [P2P_MSG.RUN_ERROR, { target: p2pRunScopedTarget }],
  ['session_list', {
    target: serverFieldTarget,
    redact: redactSessionList,
    // `redactSessionList` drops the rows a narrower share does not cover, so a
    // tab-scoped socket can safely receive this server-targeted message.
    scopesServerTargetInRedact: true,
  }],
  [REPO_MSG.DETECTED, {
    target: serverFieldTarget,
    redact: redactRepoDaemonMessage,
    scopesServerTargetInRedact: true,
  }],
  [REPO_MSG.DETECT_RESPONSE, {
    target: serverFieldTarget,
    redact: redactRepoDaemonMessage,
    scopesServerTargetInRedact: true,
  }],
  [REPO_MSG.BRANCHES_RESPONSE, {
    target: serverFieldTarget,
    redact: redactRepoDaemonMessage,
    scopesServerTargetInRedact: true,
  }],
  [REPO_MSG.CHECKOUT_BRANCH_RESPONSE, {
    target: serverFieldTarget,
    redact: redactRepoDaemonMessage,
    scopesServerTargetInRedact: true,
  }],
  [REPO_MSG.COMMITS_RESPONSE, {
    target: serverFieldTarget,
    redact: redactRepoDaemonMessage,
    scopesServerTargetInRedact: true,
  }],
  [REPO_MSG.ISSUES_RESPONSE, {
    target: serverFieldTarget,
    redact: redactRepoDaemonMessage,
    scopesServerTargetInRedact: true,
  }],
  [REPO_MSG.PRS_RESPONSE, {
    target: serverFieldTarget,
    redact: redactRepoDaemonMessage,
    scopesServerTargetInRedact: true,
  }],
  [REPO_MSG.ACTIONS_RESPONSE, {
    target: serverFieldTarget,
    redact: redactRepoDaemonMessage,
    scopesServerTargetInRedact: true,
  }],
  [REPO_MSG.ACTION_DETAIL_RESPONSE, {
    target: serverFieldTarget,
    redact: redactRepoDaemonMessage,
    scopesServerTargetInRedact: true,
  }],
  [REPO_MSG.COMMIT_DETAIL_RESPONSE, {
    target: serverFieldTarget,
    redact: redactRepoDaemonMessage,
    scopesServerTargetInRedact: true,
  }],
  [REPO_MSG.PR_DETAIL_RESPONSE, {
    target: serverFieldTarget,
    redact: redactRepoDaemonMessage,
    scopesServerTargetInRedact: true,
  }],
  [REPO_MSG.ISSUE_DETAIL_RESPONSE, {
    target: serverFieldTarget,
    redact: redactRepoDaemonMessage,
    scopesServerTargetInRedact: true,
  }],
  [REPO_MSG.ERROR, {
    target: serverFieldTarget,
    redact: redactRepoDaemonMessage,
    scopesServerTargetInRedact: true,
  }],
]);

export function normalizeShareTarget(input: unknown, expectedServerId?: string): ShareTarget | null {
  if (!input || typeof input !== 'object' || Array.isArray(input)) return null;
  const record = input as Record<string, unknown>;
  const kind = record.kind;
  const serverId = typeof record.serverId === 'string' ? record.serverId : '';
  if (!serverId || (expectedServerId && serverId !== expectedServerId)) return null;
  if (kind === 'server') return { kind, serverId };
  if (kind === 'main' && typeof record.sessionName === 'string' && record.sessionName.trim()) {
    return { kind, serverId, sessionName: record.sessionName.trim() };
  }
  if (kind === 'subsession') {
    const rawSubSessionId = typeof record.subSessionId === 'string' ? record.subSessionId.trim() : '';
    const sessionName = typeof record.sessionName === 'string' ? record.sessionName.trim() : '';
    if (rawSubSessionId && sessionName) return null;
    if (rawSubSessionId && !rawSubSessionId.startsWith('deck_sub_')) {
      return { kind, serverId, subSessionId: rawSubSessionId };
    }
    const fromSessionName = parseSubSessionName(sessionName);
    if (fromSessionName) return { kind, serverId, subSessionId: fromSessionName };
  }
  return null;
}

export function sessionNameToShareTarget(serverId: string, sessionName: string): ShareTarget {
  const subSessionId = parseSubSessionName(sessionName);
  return subSessionId
    ? { kind: 'subsession', serverId, subSessionId }
    : { kind: 'main', serverId, sessionName };
}

export function shareTargetCoversSession(target: ShareTarget, sessionName: string): boolean {
  if (target.kind === 'server') return true;
  if (target.kind === 'main') return target.sessionName === sessionName;
  return parseSubSessionName(sessionName) === target.subSessionId;
}

export function shareStateCoversSession(state: ShareScopedSocketState, sessionName: string): boolean {
  return shareTargetCoversSession(state.target, sessionName)
    || !!state.coveredSessionNames?.includes(sessionName);
}

export function shareTargetCoversProjectDir(target: ShareTarget, projectDir: string): boolean {
  if (target.kind === 'server') return true;
  return false;
}

export function shareStateCoversProjectDir(state: ShareScopedSocketState, projectDir: string): boolean {
  if (state.target.kind === 'server') return true;
  if (!projectDir) return false;
  if (projectDir === FS_SESSION_ROOT_PATH) return true;
  return !!state.coveredProjectDirs?.includes(projectDir);
}

/** A share actor may use identity-over-the-lease only as a participant whose share covers the session (HTTP identity route parity). */
export function shareStateMayUseIdentity(state: ShareScopedSocketState, sessionName: string): boolean {
  return state.snapshot.effectiveRole === 'participant' && shareStateCoversSession(state, sessionName);
}

export function isConcreteShareTarget(target: ShareTarget): boolean {
  return target.kind === 'main' || target.kind === 'subsession';
}

export function buildSharedActorEnvelope(
  state: ShareScopedSocketState,
  actionId: string,
  now: number,
): SharedActorEnvelope {
  return {
    actorUserId: state.userId,
    actorDisplayName: state.actorDisplayName,
    snapshot: state.snapshot,
    primaryShareId: state.snapshot.primaryShareId,
    effectiveActorRole: state.snapshot.effectiveRole,
    actionId,
    origin: isSharedServerParticipant(
      state.target,
      state.snapshot.effectiveRole,
      state.snapshot.serverParticipantAuthority,
    ) ? 'shared-server' : 'shared-tab',
    authorizedAt: state.snapshot.authorizedAt,
    queuedAt: now,
  };
}

const SHARE_FS_COMMANDS: ReadonlySet<string> = new Set([
  'fs.ls',
  'fs.read',
  'file.search',
  'fs.git_status',
  'fs.git_diff',
  'fs.mkdir',
  'fs.write',
  FS_TRANSPORT_MSG.RENAME,
  FS_TRANSPORT_MSG.DELETE,
  'fs.edit',
  'fs.patch',
]);

function stampNonServerShareFsMessage(
  msg: Record<string, unknown>,
  state: ShareScopedSocketState,
  sessionName: string,
  now: number,
): Record<string, unknown> {
  const {
    allowedRoot: _clientAllowedRoot,
    sharedActor: _clientActor,
    [SHARED_MACHINE_AUTHORITY_FIELD]: _clientAuthority,
    ...rest
  } = msg;
  const actionId = typeof msg.requestId === 'string' && msg.requestId.trim()
    ? msg.requestId.trim()
    : `share-fs-${now}`;
  return {
    ...rest,
    sessionName,
    sharedActor: buildSharedActorEnvelope(state, actionId, now),
  };
}

function stripClientShareAuthorityFields(msg: Record<string, unknown>): Record<string, unknown> {
  const {
    sharedActor: _clientActor,
    [SHARED_MACHINE_AUTHORITY_FIELD]: _clientAuthority,
    ...rest
  } = msg;
  void _clientActor;
  void _clientAuthority;
  return rest;
}

function parseOptionalCanonicalField(
  msg: Record<string, unknown>,
  key: string,
): { ok: true; value: string | null } | { ok: false } {
  const raw = msg[key];
  if (raw === undefined || raw === null) return { ok: true, value: null };
  if (typeof raw !== 'string') return { ok: false };
  const trimmed = raw.trim();
  if (!trimmed) return { ok: raw.length === 0, value: null };
  if (trimmed !== raw) return { ok: false };
  return { ok: true, value: raw };
}

function hasConflictingSessionAliases(
  msg: Record<string, unknown>,
  options?: { includeParentSession?: boolean },
): boolean {
  const keys = options?.includeParentSession === false
    ? (['sessionName', 'session', 'sessionId'] as const)
    : (['sessionName', 'session', 'sessionId', 'parentSession'] as const);
  let canonical: string | null = null;
  for (const key of keys) {
    const parsed = parseOptionalCanonicalField(msg, key);
    if (!parsed.ok) return true;
    if (parsed.value !== null) {
      if (canonical === null) {
        canonical = parsed.value;
      } else if (canonical !== parsed.value) {
        return true;
      }
    }
  }
  return false;
}

function lifecycleActionId(msg: Record<string, unknown>, now: number): string {
  if (typeof msg.actionId === 'string' && msg.actionId.trim()) return msg.actionId.trim();
  if (typeof msg.commandId === 'string' && msg.commandId.trim()) return msg.commandId.trim();
  return `share-action-${now}`;
}

function stripLifecycleRoutingFields(msg: Record<string, unknown>): Record<string, unknown> {
  const base = stripClientShareAuthorityFields(msg);
  delete base.sessionName;
  delete base.session;
  delete base.sessionId;
  delete base.parentSession;
  delete base.project;
  delete base.id;
  return base;
}

function evaluateShareLifecycleCommand(
  input: {
    msg: Record<string, unknown>;
    state: ShareScopedSocketState;
    now: number;
    lifecycleContext?: ShareLifecycleTargetContext;
  },
  serverParticipant: boolean,
): ShareCommandDecision {
  const type = typeof input.msg.type === 'string' ? input.msg.type : '';
  const deny = (): ShareCommandDecision => ({ allowed: false, reason: SHARE_REASONS.DIRECT_SURFACE_DENIED });
  const stamped = (fields: Record<string, unknown>): ShareCommandDecision => {
    const base = stripLifecycleRoutingFields(input.msg);
    return {
      allowed: true,
      stampedMessage: {
        ...base,
        ...fields,
        sharedActor: buildSharedActorEnvelope(input.state, lifecycleActionId(input.msg, input.now), input.now),
      },
    };
  };

  if (type === 'session.start') {
    const project = parseOptionalCanonicalField(input.msg, 'project');
    const sessionName = parseOptionalCanonicalField(input.msg, 'sessionName');
    const session = parseOptionalCanonicalField(input.msg, 'session');
    const sessionId = parseOptionalCanonicalField(input.msg, 'sessionId');
    const parentSession = parseOptionalCanonicalField(input.msg, 'parentSession');
    if (!project.ok || !project.value || !sessionName.ok || !session.ok || !sessionId.ok || !parentSession.ok) {
      return deny();
    }
    if (input.lifecycleContext?.targetIncognito) return deny();
    const canonicalSession = mainSessionNameForProjectSlug(sanitizeProjectName(project.value));
    for (const alias of [sessionName.value, session.value, sessionId.value, parentSession.value]) {
      if (alias !== null && alias !== canonicalSession) return deny();
    }
    if (!shareStateCoversSession(input.state, canonicalSession)) return deny();
    return stamped({ project: project.value });
  }

  if (type === 'session.restart') {
    const sessionName = parseOptionalCanonicalField(input.msg, 'sessionName');
    const project = parseOptionalCanonicalField(input.msg, 'project');
    const session = parseOptionalCanonicalField(input.msg, 'session');
    const sessionId = parseOptionalCanonicalField(input.msg, 'sessionId');
    const parentSession = parseOptionalCanonicalField(input.msg, 'parentSession');
    if (!sessionName.ok || !project.ok || !session.ok || !sessionId.ok || !parentSession.ok) {
      return deny();
    }
    const subRecord = input.lifecycleContext?.subSessionRecord;
    if (subRecord?.lookupFailed || subRecord?.incognito || input.lifecycleContext?.targetIncognito) return deny();

    if (sessionName.value !== null) {
      const targetSession = sessionName.value;
      if (session.value !== null && session.value !== targetSession) return deny();
      if (sessionId.value !== null && sessionId.value !== targetSession) return deny();
      if (project.value !== null) {
        const slug = sanitizeProjectName(project.value);
        if (targetSession !== mainSessionNameForProjectSlug(slug) && !targetSession.startsWith(`deck_${slug}_`)) {
          return deny();
        }
      }
      if (parentSession.value !== null) {
        if (parseSubSessionName(targetSession)) {
          if (!subRecord?.exists || !subRecord.parentSession || parentSession.value !== subRecord.parentSession) {
            return deny();
          }
        } else if (parentSession.value !== targetSession) {
          return deny();
        }
      }
      if (!shareStateCoversSession(input.state, targetSession)) return deny();
      return stamped({ sessionName: targetSession });
    }

    // Whole-project restart (`cmd.project` without `cmd.sessionName`) remains whole-server-participant only.
    if (!serverParticipant || !project.value) return deny();
    if (session.value !== null || sessionId.value !== null || parentSession.value !== null) return deny();
    return stamped({ project: project.value });
  }

  if (type === 'subsession.restart') {
    const sessionName = parseOptionalCanonicalField(input.msg, 'sessionName');
    const rawId = parseOptionalCanonicalField(input.msg, 'id');
    const session = parseOptionalCanonicalField(input.msg, 'session');
    const sessionId = parseOptionalCanonicalField(input.msg, 'sessionId');
    const parentSession = parseOptionalCanonicalField(input.msg, 'parentSession');
    if (!sessionName.ok || !sessionName.value || !rawId.ok || !session.ok || !sessionId.ok || !parentSession.ok) {
      return deny();
    }
    const targetSession = sessionName.value;
    if (rawId.value !== null && (rawId.value.startsWith('deck_sub_') || `deck_sub_${rawId.value}` !== targetSession)) {
      return deny();
    }
    if (session.value !== null && session.value !== targetSession) return deny();
    if (sessionId.value !== null && sessionId.value !== targetSession) return deny();

    const subRecord = input.lifecycleContext?.subSessionRecord;
    if (subRecord?.lookupFailed || subRecord?.incognito || input.lifecycleContext?.targetIncognito) return deny();

    if (parseSubSessionName(targetSession)) {
      if (subRecord?.exists) {
        if (!subRecord.parentSession) {
          if (parentSession.value !== null || (!serverParticipant && !shareTargetCoversSession(input.state.target, targetSession))) {
            return deny();
          }
        } else {
          if (parentSession.value !== null && parentSession.value !== subRecord.parentSession) return deny();
          if (!serverParticipant && !shareTargetCoversSession(input.state.target, targetSession)
            && !shareStateCoversSession(input.state, subRecord.parentSession)) {
            return deny();
          }
        }
      } else if (parentSession.value !== null && !shareStateCoversSession(input.state, parentSession.value)) {
        return deny();
      }
    } else if (parentSession.value !== null && parentSession.value !== targetSession) {
      return deny();
    }

    if (!shareStateCoversSession(input.state, targetSession)) return deny();
    return stamped({ sessionName: targetSession });
  }

  if (type === 'subsession.start') {
    const rawId = parseOptionalCanonicalField(input.msg, 'id');
    const sessionName = parseOptionalCanonicalField(input.msg, 'sessionName');
    const session = parseOptionalCanonicalField(input.msg, 'session');
    const sessionId = parseOptionalCanonicalField(input.msg, 'sessionId');
    const parentSession = parseOptionalCanonicalField(input.msg, 'parentSession');
    if (!rawId.ok || !rawId.value || rawId.value.startsWith('deck_sub_') || !sessionName.ok || !session.ok || !sessionId.ok || !parentSession.ok) {
      return deny();
    }
    const canonicalSession = `deck_sub_${rawId.value}`;
    if (sessionName.value !== null && sessionName.value !== canonicalSession) return deny();
    if (session.value !== null && session.value !== canonicalSession) return deny();
    if (sessionId.value !== null && sessionId.value !== canonicalSession) return deny();

    const subRecord = input.lifecycleContext?.subSessionRecord;
    if (!subRecord || subRecord.lookupFailed || subRecord.incognito || input.lifecycleContext?.parentIncognito) {
      return deny();
    }

    if (subRecord.exists) {
      // Existing sub-session: require confirmed parent ownership, consistency with any supplied parentSession,
      // and share coverage on BOTH the real sub-session target and its authoritative parent.
      if (!subRecord.parentSession) return deny();
      if (parentSession.value !== null && parentSession.value !== subRecord.parentSession) return deny();
      if (!shareStateCoversSession(input.state, canonicalSession)) return deny();
      if (!shareStateCoversSession(input.state, subRecord.parentSession)) return deny();
      return stamped({ id: rawId.value, parentSession: subRecord.parentSession });
    }

    // New sub-session: authorize against a valid, covered parentSession (preserving incognito creation semantics).
    if (!parentSession.value || !shareStateCoversSession(input.state, parentSession.value)) {
      return deny();
    }
    return stamped({ id: rawId.value, parentSession: parentSession.value });
  }

  return deny();
}

export function evaluateShareCommand(input: {
  msg: Record<string, unknown>;
  state: ShareScopedSocketState;
  now: number;
  runtimeType: 'process' | 'transport' | 'unknown';
  activeDispatchId: string | null;
  lifecycleContext?: ShareLifecycleTargetContext;
}): ShareCommandDecision {
  const type = typeof input.msg.type === 'string' ? input.msg.type : '';
  const policy = SHARE_SCOPED_COMMAND_POLICY.get(type);
  if (!policy) return { allowed: false, reason: SHARE_REASONS.DIRECT_SURFACE_DENIED };
  // A whole-server participant is an owner-equivalent delegated operator for
  // every *registered* daemon command. Unknown commands still fail closed,
  // while tab-share participants continue through the narrower policy below.
  // Sharing/grant management is HTTP-only and is intentionally never present
  // in this bridge inventory.
  const serverParticipant = isSharedServerParticipant(
    input.state.target,
    input.state.snapshot.effectiveRole,
    input.state.snapshot.serverParticipantAuthority,
  );
  if (policy.kind === 'server-participant-action') {
    if (!serverParticipant) {
      return { allowed: false, reason: SHARE_REASONS.DIRECT_SURFACE_DENIED };
    }
    const actionId = typeof input.msg.idempotencyKey === 'string' && input.msg.idempotencyKey.trim()
      ? input.msg.idempotencyKey.trim()
      : typeof input.msg.commandId === 'string' && input.msg.commandId.trim()
        ? input.msg.commandId.trim()
        : `share-action-${input.now}`;
    return {
      allowed: true,
      stampedMessage: {
        ...stripClientShareAuthorityFields(input.msg),
        sharedActor: buildSharedActorEnvelope(input.state, actionId, input.now),
      },
    };
  }
  if (policy.kind === 'deny') {
    if (!serverParticipant) return { allowed: false, reason: policy.reason };
    const actionId = typeof input.msg.actionId === 'string' && input.msg.actionId.trim()
      ? input.msg.actionId.trim()
      : typeof input.msg.commandId === 'string' && input.msg.commandId.trim()
        ? input.msg.commandId.trim()
        : `share-action-${input.now}`;
    return {
      allowed: true,
      stampedMessage: {
        ...stripClientShareAuthorityFields(input.msg),
        sharedActor: buildSharedActorEnvelope(input.state, actionId, input.now),
      },
    };
  }

  if (policy.kind === 'allow-covered-read' && policy.requireCanonicalSessionName) {
    const rawSessionName = input.msg.sessionName;
    const canonicalSessionName = typeof rawSessionName === 'string'
      && rawSessionName.trim().length > 0
      && rawSessionName.trim() === rawSessionName
      ? rawSessionName
      : null;
    if (!canonicalSessionName || hasConflictingSessionAliases(input.msg)) {
      return { allowed: false, reason: SHARE_REASONS.DIRECT_SURFACE_DENIED };
    }
    return shareStateCoversSession(input.state, canonicalSessionName)
      ? { allowed: true }
      : { allowed: false, reason: SHARE_REASONS.DIRECT_SURFACE_DENIED };
  }

  // Lifecycle commands validate parentSession separately (a sub-session's
  // parentSession legitimately differs from its own sessionName/id).
  if (!SHARE_LIFECYCLE_ACTOR_COMMANDS.has(type) && hasConflictingSessionAliases(input.msg)) {
    return { allowed: false, reason: SHARE_REASONS.DIRECT_SURFACE_DENIED };
  }

  const sessionName = commandSessionName(input.msg);
  // A whole-server participant covers every session on the server, including
  // ones that do not exist yet. Commands that carry no session at all -- the
  // new-session dialog's directory picker (fs.ls), its preset and model lists,
  // creating a folder there -- are therefore covered for them exactly as for
  // the owner. Tab-share participants and viewers still need a covered target.
  const targetlessCoveredForServerParticipant = serverParticipant && !sessionName;
  const targetlessCoveredForServer = input.state.target.kind === 'server' && !sessionName;
  if (policy.kind === 'allow-covered-read') {
    if (!sessionName) {
      return policy.requireTarget && !targetlessCoveredForServer
        ? { allowed: false, reason: SHARE_REASONS.DIRECT_SURFACE_DENIED }
        : { allowed: true };
    }
    if (!shareStateCoversSession(input.state, sessionName)) {
      return { allowed: false, reason: SHARE_REASONS.DIRECT_SURFACE_DENIED };
    }
    if (input.state.target.kind !== 'server' && SHARE_FS_COMMANDS.has(type)) {
      return {
        allowed: true,
        stampedMessage: stampNonServerShareFsMessage(input.msg, input.state, sessionName, input.now),
      };
    }
    return { allowed: true };
  }
  if (policy.kind === 'allow-main-covered-read') {
    // A whole-server share (viewer or participant) covers every session, the
    // project Brain included, so reading its task console discloses nothing
    // beyond what the share already grants. Tab shares need the exact main tab.
    if (input.state.target.kind === 'server' && sessionName) return { allowed: true };
    return input.state.target.kind === 'main'
      && !!sessionName
      && input.state.target.sessionName === sessionName
      ? { allowed: true }
      : { allowed: false, reason: SHARE_REASONS.DIRECT_SURFACE_DENIED };
  }

  if (policy.kind === 'direct-file-lease') {
    // The lease is intentionally capability-free.  A viewer may prewarm it,
    // but it never grants access to an upload or preview source.
    return { allowed: true };
  }

  if (policy.kind === 'direct-file-bound-operation') {
    // Cancel/status do not carry a session name; the direct-file router binds
    // them to the authenticated socket's previously authorized exact attempt.
    // Allowing them here does not create a file authority or disclose a path.
    return { allowed: true };
  }

  if (policy.kind === 'direct-file-operation') {
    const direction = input.msg.direction;
    if (direction !== DIRECT_FILE_TRANSFER_DIRECTION.UPLOAD && direction !== DIRECT_FILE_TRANSFER_DIRECTION.DOWNLOAD) {
      return { allowed: false, reason: SHARE_REASONS.DIRECT_SURFACE_DENIED };
    }
    // Identity-over-the-lease (shared/session-identity.ts) mirrors the HTTP
    // identity routes (server/src/routes/session-mgmt.ts,
    // resolveSupervisorDefaultsOwner): the owner/members, or a share
    // PARTICIPANT covering the named session -- never a viewer, for read or
    // write alike. Session coverage below only authorizes a SESSION's files;
    // it says nothing about which project/session identity the handle names,
    // so the router additionally pins the handle's scope key to the canonical
    // key of the covered session (authorizeIdentityOperation hook in
    // direct-file-transfer-router.ts) -- this check only removes viewers.
    const identityHandleField = direction === DIRECT_FILE_TRANSFER_DIRECTION.UPLOAD
      ? input.msg.filename
      : input.msg.previewHandle;
    if (typeof identityHandleField === 'string'
      && decodeSessionIdentityDirectHandle(identityHandleField)
      && input.state.snapshot.effectiveRole !== 'participant') {
      return { allowed: false, reason: SHARE_REASONS.ROLE_DENIED };
    }
    if (!targetlessCoveredForServerParticipant
      && (!sessionName || !shareStateCoversSession(input.state, sessionName))) {
      return { allowed: false, reason: SHARE_REASONS.DIRECT_SURFACE_DENIED };
    }
    // Preview download is FILE_READ: viewers with covered scope may use it.
    // Upload is FILE_WRITE and therefore remains participant-only.
    if (direction === DIRECT_FILE_TRANSFER_DIRECTION.UPLOAD && input.state.snapshot.effectiveRole !== 'participant') {
      return { allowed: false, reason: SHARE_REASONS.ROLE_DENIED };
    }
    return { allowed: true };
  }

  if (input.state.snapshot.effectiveRole !== 'participant') {
    return { allowed: false, reason: SHARE_REASONS.ROLE_DENIED };
  }

  if (policy.kind === 'participant-bound-action') {
    // Follow-up direct-transfer frames are authorized by the router's opaque
    // request capability. Re-checking the participant role here ensures a
    // role downgrade/revocation stops an in-flight shared upload immediately.
    return { allowed: true };
  }

  if (policy.kind === 'participant-covered-action') {
    if (SHARE_LIFECYCLE_ACTOR_COMMANDS.has(type)) {
      return evaluateShareLifecycleCommand(input, serverParticipant);
    }
    if (!(targetlessCoveredForServerParticipant || (sessionName && shareStateCoversSession(input.state, sessionName)))) {
      return { allowed: false, reason: SHARE_REASONS.DIRECT_SURFACE_DENIED };
    }
    if (SHARE_PROCESS_INPUT_COMMANDS.has(type)) {
      // Raw keystrokes drive a process session's agent exactly like a message
      // does, so they carry the same server-stamped actor (the daemon binds the
      // participant context from it) and never a client-supplied one.
      return {
        allowed: true,
        stampedMessage: {
          ...stripClientShareAuthorityFields(input.msg),
          sharedActor: buildSharedActorEnvelope(input.state, `share-input-${input.state.userId}`, input.now),
        },
      };
    }
    if (input.state.target.kind !== 'server' && SHARE_FS_COMMANDS.has(type)) {
      return {
        allowed: true,
        stampedMessage: stampNonServerShareFsMessage(input.msg, input.state, sessionName!, input.now),
      };
    }
    return { allowed: true };
  }

  if (policy.kind === 'participant-model-switch') {
    if (!sessionName || !shareStateCoversSession(input.state, sessionName)) {
      return { allowed: false, reason: SHARE_REASONS.DIRECT_SURFACE_DENIED };
    }
    const model = typeof input.msg.model === 'string' ? input.msg.model.trim() : '';
    if (!model || model.length > 256) {
      return { allowed: false, reason: SHARE_REASONS.DIRECT_SURFACE_DENIED };
    }
    const { cwd: _untrustedCwd, ...safeMessage } = input.msg;
    return {
      allowed: true,
      stampedMessage: { ...safeMessage, model },
    };
  }

  if (policy.kind === 'participant-model-list') {
    if (!targetlessCoveredForServerParticipant
      && (!sessionName || !shareStateCoversSession(input.state, sessionName))) {
      return { allowed: false, reason: SHARE_REASONS.DIRECT_SURFACE_DENIED };
    }
    const agentType = typeof input.msg.agentType === 'string' ? input.msg.agentType.trim() : '';
    const requestId = typeof input.msg.requestId === 'string' ? input.msg.requestId.trim() : '';
    if (!SHARE_MODEL_CATALOG_AGENT_TYPES.has(agentType) || !requestId || requestId.length > 256) {
      return { allowed: false, reason: SHARE_REASONS.DIRECT_SURFACE_DENIED };
    }
    const ccPreset = typeof input.msg.ccPreset === 'string' ? input.msg.ccPreset.trim() : '';
    if (ccPreset && (!SHARE_PRESET_MODEL_CATALOG_AGENT_TYPES.has(agentType) || ccPreset.length > 256)) {
      return { allowed: false, reason: SHARE_REASONS.DIRECT_SURFACE_DENIED };
    }
    return {
      allowed: true,
      stampedMessage: {
        type: TRANSPORT_MSG.LIST_MODELS,
        ...(sessionName ? { sessionName } : {}),
        agentType,
        requestId,
        ...(ccPreset ? { ccPreset } : {}),
        ...(input.msg.force === true ? { force: true } : {}),
      },
    };
  }

  if (policy.kind === 'participant-preset-list') {
    const requestId = typeof input.msg.requestId === 'string' ? input.msg.requestId.trim() : '';
    if (targetlessCoveredForServerParticipant) {
      // The owner's own sessionless form (new-session dialog): the account's
      // preset list, optionally correlated by requestId.
      if (requestId.length > 256) return { allowed: false, reason: SHARE_REASONS.DIRECT_SURFACE_DENIED };
      return {
        allowed: true,
        stampedMessage: { type: CC_PRESET_MSG.LIST, ...(requestId ? { requestId } : {}) },
      };
    }
    if (!sessionName || !shareStateCoversSession(input.state, sessionName)) {
      return { allowed: false, reason: SHARE_REASONS.DIRECT_SURFACE_DENIED };
    }
    if (!requestId || requestId.length > 256) {
      return { allowed: false, reason: SHARE_REASONS.DIRECT_SURFACE_DENIED };
    }
    return {
      allowed: true,
      stampedMessage: {
        type: CC_PRESET_MSG.LIST,
        sessionName,
        requestId,
      },
    };
  }

  if (policy.kind === 'participant-p2p-config-save') {
    const scopeSession = typeof input.msg.scopeSession === 'string' ? input.msg.scopeSession.trim() : '';
    const requestId = typeof input.msg.requestId === 'string' ? input.msg.requestId.trim() : '';
    if (!scopeSession || !shareStateCoversSession(input.state, scopeSession) || !requestId || requestId.length > 256) {
      return { allowed: false, reason: SHARE_REASONS.DIRECT_SURFACE_DENIED };
    }
    if (!isP2pSavedConfig(input.msg.config)) {
      return { allowed: false, reason: SHARE_REASONS.DIRECT_SURFACE_DENIED };
    }
    const config = sanitizeP2pSavedConfig(input.msg.config, { scopeSession });
    const routedSessions = collectRoutedSessionNames(config);
    if (
      Object.keys(config.sessions).some((name) => !shareStateCoversSession(input.state, name))
      || [...routedSessions].some((name) => !shareStateCoversSession(input.state, name))
    ) {
      return { allowed: false, reason: SHARE_REASONS.DIRECT_SURFACE_DENIED };
    }
    return {
      allowed: true,
      stampedMessage: {
        type: P2P_CONFIG_MSG.SAVE,
        requestId,
        scopeSession,
        config,
      },
    };
  }

  if (policy.kind === 'participant-discussion-start') {
    if (hasUnscopedDiscussionParticipant(input.msg)) {
      return { allowed: false, reason: SHARE_REASONS.DIRECT_SURFACE_DENIED };
    }
    const referencedSessions = commandReferencedSessionNames(input.msg);
    if (referencedSessions.some((name) => !shareStateCoversSession(input.state, name))) {
      return { allowed: false, reason: SHARE_REASONS.DIRECT_SURFACE_DENIED };
    }
    const actionId = typeof input.msg.requestId === 'string' && input.msg.requestId.trim()
      ? input.msg.requestId.trim()
      : typeof input.msg.commandId === 'string' && input.msg.commandId.trim()
        ? input.msg.commandId.trim()
        : `share-action-${input.now}`;
    return {
      allowed: true,
      stampedMessage: {
        ...input.msg,
        sharedActor: buildSharedActorEnvelope(input.state, actionId, input.now),
        shareScope: {
          target: input.state.target,
          historyCutoffAt: input.state.snapshot.historyCutoffAt,
          primaryShareId: input.state.snapshot.primaryShareId,
          coveringShareIds: input.state.snapshot.coveringShareIds,
        },
      },
    };
  }

  if (!sessionName || !shareStateCoversSession(input.state, sessionName)) {
    return { allowed: false, reason: SHARE_REASONS.DIRECT_SURFACE_DENIED };
  }

  if (policy.kind === 'participant-send') {
    const p2pScopeReason = evaluateP2pSendScope(input.msg, input.state);
    if (p2pScopeReason) return { allowed: false, reason: p2pScopeReason };
    const actionId = typeof input.msg.actionId === 'string' && input.msg.actionId.trim()
      ? input.msg.actionId.trim()
      : typeof input.msg.commandId === 'string' && input.msg.commandId.trim()
        ? input.msg.commandId.trim()
        : `share-action-${input.now}`;
    return {
      allowed: true,
      stampedMessage: {
        ...stripClientShareAuthorityFields(input.msg),
        sharedActor: buildSharedActorEnvelope(input.state, actionId, input.now),
      },
    };
  }

  if (input.runtimeType !== 'transport') {
    return { allowed: false, reason: SHARE_REASONS.CANCEL_UNSUPPORTED };
  }
  const observedDispatchId = typeof input.msg.observedDispatchId === 'string' ? input.msg.observedDispatchId.trim() : '';
  const dispatchDenial = shareCancelDispatchDenial(observedDispatchId, input.activeDispatchId);
  if (dispatchDenial) return { allowed: false, reason: SHARE_REASONS.DISPATCH_CHANGED };
  const actionId = typeof input.msg.actionId === 'string' && input.msg.actionId.trim()
    ? input.msg.actionId.trim()
    : typeof input.msg.commandId === 'string' && input.msg.commandId.trim()
      ? input.msg.commandId.trim()
      : `share-action-${input.now}`;
  return {
    allowed: true,
    stampedMessage: {
      ...input.msg,
      sharedActor: buildSharedActorEnvelope(input.state, actionId, input.now),
    },
  };
}

export function commandSessionName(msg: Record<string, unknown>): string | null {
  for (const key of ['sessionName', 'session', 'sessionId', 'parentSession']) {
    const value = msg[key];
    if (typeof value === 'string' && value.trim()) return value.trim();
  }
  if (typeof msg.id === 'string' && msg.id.trim() && (msg.type === 'subsession.start' || msg.type === 'subsession.restart')) {
    const id = msg.id.trim();
    return id.startsWith('deck_sub_') ? id : `deck_sub_${id}`;
  }
  const scope = msg.scope;
  if (scope && typeof scope === 'object' && !Array.isArray(scope)) {
    const coordinatorSessionName = (scope as Record<string, unknown>).coordinatorSessionName;
    if (typeof coordinatorSessionName === 'string' && coordinatorSessionName.trim()) {
      return coordinatorSessionName.trim();
    }
  }
  return null;
}

function commandReferencedSessionNames(msg: Record<string, unknown>): string[] {
  const names = new Set<string>();
  const direct = commandSessionName(msg);
  if (direct) names.add(direct);
  const participants = Array.isArray(msg.participants) ? msg.participants : [];
  for (const participant of participants) {
    if (!participant || typeof participant !== 'object') continue;
    const sessionName = (participant as Record<string, unknown>).sessionName;
    if (typeof sessionName === 'string' && sessionName.trim()) names.add(sessionName.trim());
  }
  return [...names];
}

function hasUnscopedDiscussionParticipant(msg: Record<string, unknown>): boolean {
  if (msg.type !== 'discussion.start') return false;
  const participants = Array.isArray(msg.participants) ? msg.participants : [];
  if (participants.length === 0) return true;
  return participants.some((participant) => {
    if (!participant || typeof participant !== 'object') return true;
    const sessionName = (participant as Record<string, unknown>).sessionName;
    return !(typeof sessionName === 'string' && sessionName.trim());
  });
}

function evaluateP2pSendScope(msg: Record<string, unknown>, state: ShareScopedSocketState): ShareReason | null {
  return evaluateP2pSendTargetScope({
    msg,
    target: state.target,
    coversSession: (sessionName) => shareStateCoversSession(state, sessionName),
  }) as ShareReason | null;
}

export function filterShareDaemonMessage(
  msg: Record<string, unknown>,
  state: ShareScopedSocketState,
): Record<string, unknown> | null {
  const type = typeof msg.type === 'string' ? msg.type : '';
  const policy = SHARE_SCOPED_DAEMON_MESSAGE_POLICY.get(type);
  if (!policy) return null;
  const target = policy.target(msg);
  if (!target) return null;
  if (policy.mainOrServerShareOnly && state.target.kind !== 'main' && state.target.kind !== 'server') return null;
  if (target.serverId && target.serverId !== state.target.serverId) return null;
  if (target.kind === 'server') {
    // A server-scoped target names no session, so per-session coverage cannot
    // be evaluated. Previously that skipped the check entirely and delivered
    // the message to every share socket on the server — a socket shared a
    // single tab, in viewer role, received whole-server `discussion.*` and
    // `p2p.run.*` payloads (round text, participant session names, hop output
    // paths), neither of which has a redact. Decide on the RECEIVER's scope:
    // a server-scoped share legitimately covers everything, and a narrower one
    // may receive this only when the entry's redact re-scopes it.
    if (state.target.kind !== 'server' && !policy.scopesServerTargetInRedact) return null;
  } else if (!shareStateCoversSession(state, sessionNameFromTarget(target))) {
    return null;
  }
  return policy.redact ? policy.redact(msg, state) : msg;
}

export async function resolveShareCoverageFromDb(input: {
  db: Database;
  serverId: string;
  userId: string;
  target: ShareTarget;
  now: number;
}): Promise<EffectiveCoverage | null> {
  if (input.target.serverId !== input.serverId) return null;
  return resolveEffectiveShareCoverage(input.db, {
    userId: input.userId,
    target: input.target,
    now: input.now,
  });
}

export function parseShareWsTicketClaims(payload: Record<string, unknown> | null, serverId: string): ShareScopedTicketClaims | null {
  if (!payload || payload.type !== SHARE_WS_TICKET_TYPE) return null;
  if (payload.serverId !== serverId || typeof payload.sub !== 'string' || typeof payload.jti !== 'string') return null;
  if (typeof payload.expiresAt !== 'number' || !Number.isFinite(payload.expiresAt)) return null;
  if (typeof payload.issuedAt !== 'number' || !Number.isFinite(payload.issuedAt)) return null;
  const companion = parseCompanionTicketClaims(payload, payload.sub);
  if (companion.kind === 'invalid') return null;
  const target = normalizeShareTarget(payload.target, serverId);
  const snapshot = normalizeSnapshot(payload.snapshot, serverId);
  if (!target || !snapshot || shareTargetKey(target) !== shareTargetKey(snapshot.target)) return null;
  return {
    type: SHARE_WS_TICKET_TYPE,
    sub: payload.sub,
    jti: payload.jti,
    serverId,
    target,
    snapshot,
    issuedAt: payload.issuedAt,
    expiresAt: payload.expiresAt,
    ...(typeof payload.sva === 'number' && Number.isFinite(payload.sva) ? { sva: payload.sva } : {}),
    ...(companion.kind === 'companion' ? companionTicketClaims(companion.provenance) : {}),
  };
}

function normalizeSnapshot(value: unknown, expectedServerId: string): ShareAuthorizationSnapshot | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const record = value as Record<string, unknown>;
  const target = normalizeShareTarget(record.target, expectedServerId);
  if (!target) return null;
  const effectiveRole = record.effectiveRole;
  const historyCutoffAt = record.historyCutoffAt;
  const authorizedAt = record.authorizedAt;
  const nextCoverageRecheckAt = record.nextCoverageRecheckAt;
  const coveringShareIds = Array.isArray(record.coveringShareIds)
    ? record.coveringShareIds.filter((item): item is string => typeof item === 'string')
    : [];
  const primaryShareId = typeof record.primaryShareId === 'string' ? record.primaryShareId : null;
  const serverParticipantAuthority = record.serverParticipantAuthority === true;
  if (effectiveRole !== 'viewer' && effectiveRole !== 'participant') return null;
  if (typeof historyCutoffAt !== 'number' || !Number.isFinite(historyCutoffAt)) return null;
  if (typeof authorizedAt !== 'number' || !Number.isFinite(authorizedAt)) return null;
  if (nextCoverageRecheckAt !== null && (typeof nextCoverageRecheckAt !== 'number' || !Number.isFinite(nextCoverageRecheckAt))) {
    return null;
  }
  return {
    target,
    effectiveRole,
    serverParticipantAuthority,
    historyCutoffAt,
    nextCoverageRecheckAt,
    coveringShareIds,
    primaryShareId,
    authorizedAt,
  };
}

function parseSubSessionName(sessionName: string): string | null {
  return rawSubSessionIdFromDisplayName(sessionName);
}

function sessionNameFromTarget(target: ShareTarget): string {
  if (target.kind === 'main') return target.sessionName;
  if (target.kind === 'subsession') return `deck_sub_${target.subSessionId}`;
  return '';
}

function serverFieldTarget(msg: Record<string, unknown>): ShareTarget | null {
  const serverId = typeof msg.serverId === 'string' ? msg.serverId : '';
  return { kind: 'server', serverId };
}

function sessionFieldTarget(msg: Record<string, unknown>): ShareTarget | null {
  const session = typeof msg.session === 'string' ? msg.session : '';
  return session ? sessionNameToShareTarget('', session) : null;
}

function sessionNameFieldTarget(msg: Record<string, unknown>): ShareTarget | null {
  const sessionName = typeof msg.sessionName === 'string' ? msg.sessionName : '';
  return sessionName ? sessionNameToShareTarget('', sessionName) : null;
}

function sessionIdFieldTarget(msg: Record<string, unknown>): ShareTarget | null {
  const sessionId = typeof msg.sessionId === 'string' ? msg.sessionId : '';
  return sessionId ? sessionNameToShareTarget('', sessionId) : null;
}

function terminalDiffTarget(msg: Record<string, unknown>): ShareTarget | null {
  return terminalUpdateTarget({ ...msg, type: 'terminal_update' });
}

function terminalUpdateTarget(msg: Record<string, unknown>): ShareTarget | null {
  const diff = msg.diff && typeof msg.diff === 'object' ? msg.diff as Record<string, unknown> : null;
  const sessionName = typeof diff?.sessionName === 'string' ? diff.sessionName : '';
  return sessionName ? sessionNameToShareTarget('', sessionName) : null;
}

function timelineEventTarget(msg: Record<string, unknown>): ShareTarget | null {
  const event = msg.event && typeof msg.event === 'object' ? msg.event as Record<string, unknown> : null;
  const sessionId = typeof event?.sessionId === 'string' ? event.sessionId : '';
  return sessionId ? sessionNameToShareTarget('', sessionId) : null;
}

function supervisionTaskConsoleTarget(msg: Record<string, unknown>): ShareTarget | null {
  const scope = msg.scope && typeof msg.scope === 'object' && !Array.isArray(msg.scope)
    ? msg.scope as Record<string, unknown>
    : null;
  const coordinatorSessionName = typeof scope?.coordinatorSessionName === 'string'
    ? scope.coordinatorSessionName.trim()
    : '';
  return coordinatorSessionName ? sessionNameToShareTarget('', coordinatorSessionName) : null;
}

function sharedActorTarget(msg: Record<string, unknown>): ShareTarget | null {
  const scope = msg.shareScope && typeof msg.shareScope === 'object'
    ? msg.shareScope as Record<string, unknown>
    : null;
  const scopeTarget = normalizeShareTarget(scope?.target);
  if (scopeTarget) return scopeTarget;

  const actor = msg.sharedActor && typeof msg.sharedActor === 'object'
    ? msg.sharedActor as Record<string, unknown>
    : null;
  const snapshot = actor?.snapshot && typeof actor.snapshot === 'object'
    ? actor.snapshot as Record<string, unknown>
    : null;
  return normalizeShareTarget(snapshot?.target);
}

function p2pRunStartedTarget(msg: Record<string, unknown>): ShareTarget | null {
  const sessionName = typeof msg.session === 'string' ? msg.session : '';
  if (sessionName) return sessionNameToShareTarget('', sessionName);
  return p2pRunScopedTarget(msg);
}

function p2pRunScopedTarget(msg: Record<string, unknown>): ShareTarget | null {
  const directScope = msg.shareScope && typeof msg.shareScope === 'object'
    ? msg.shareScope as Record<string, unknown>
    : null;
  const directTarget = normalizeShareTarget(directScope?.target);
  if (directTarget) return directTarget;

  const run = msg.run && typeof msg.run === 'object'
    ? msg.run as Record<string, unknown>
    : null;
  const runScope = run?.shareScope && typeof run.shareScope === 'object'
    ? run.shareScope as Record<string, unknown>
    : null;
  const runScopeTarget = normalizeShareTarget(runScope?.target);
  if (runScopeTarget) return runScopeTarget;

  const runTarget = normalizeShareTarget(run?.share_target_snapshot ?? run?.shareTargetSnapshot);
  if (runTarget) return runTarget;

  const runActor = run?.sharedActor && typeof run.sharedActor === 'object'
    ? run.sharedActor as Record<string, unknown>
    : null;
  const runSnapshot = runActor?.snapshot && typeof runActor.snapshot === 'object'
    ? runActor.snapshot as Record<string, unknown>
    : null;
  return normalizeShareTarget(runSnapshot?.target) ?? sharedActorTarget(msg);
}

function redactDaemonStatsForParticipant(
  msg: Record<string, unknown>,
  state: ShareScopedSocketState,
): Record<string, unknown> | null {
  if (state.snapshot.effectiveRole !== 'participant') return null;

  // The status strip needs only operational health. Rebuild the frame instead
  // of forwarding arbitrary daemon fields so a future token/secret field can
  // never become visible merely because daemon.stats was expanded upstream.
  const redacted: Record<string, unknown> = { type: DAEMON_STATS_MSG };
  for (const key of ['daemonVersion', 'latestDaemonVersion', ...DAEMON_STATS_NUMERIC_KEYS]) {
    const value = msg[key];
    if (typeof value === 'number' || typeof value === 'string' || value === null) {
      redacted[key] = value;
    }
  }
  // A frame with no system numbers says nothing a status strip can show, and a
  // viewer that takes it at face value blanks what it already had.
  if (!DAEMON_STATS_NUMERIC_KEYS.some((key) => typeof redacted[key] === 'number')) return null;

  // A session share gets the status bar without server diagnostics. A server
  // participant is owner-equivalent for operational status and receives only
  // an independently rebuilt diagnostic projection. Do not trust the upstream
  // bridge as the sole validator: this policy is also an authority boundary,
  // and a future producer must not smuggle new nested fields through it.
  if (state.target.kind === 'server') {
    if (isEmbeddingStatus(msg.embedding)) {
      redacted.embedding = { state: msg.embedding.state, reason: msg.embedding.reason };
    }
    if (Array.isArray(msg.disks)) {
      redacted.disks = msg.disks.flatMap((value) => {
        if (!value || typeof value !== 'object' || Array.isArray(value)) return [];
        const disk = value as Record<string, unknown>;
        if (typeof disk.mount !== 'string'
          || typeof disk.totalBytes !== 'number'
          || typeof disk.usedBytes !== 'number'
          || typeof disk.usedPercent !== 'number') return [];
        return [{
          mount: disk.mount,
          totalBytes: disk.totalBytes,
          usedBytes: disk.usedBytes,
          usedPercent: disk.usedPercent,
        }];
      });
    }
    if (msg.shortRefHealth && typeof msg.shortRefHealth === 'object' && !Array.isArray(msg.shortRefHealth)) {
      const health = msg.shortRefHealth as Record<string, unknown>;
      if (typeof health.stage === 'string'
        && typeof health.failures === 'number'
        && typeof health.lastFailureAt === 'number') {
        // `lastError` is arbitrary host text and is not needed by the status
        // panel's health indicator, so it stays owner-only.
        redacted.shortRefHealth = {
          stage: health.stage,
          failures: health.failures,
          lastFailureAt: health.lastFailureAt,
        };
      }
    }
    if (isDirectConnectivityRuntimeStatus(msg.directConnectivity)) {
      redacted.directConnectivity = { ...msg.directConnectivity };
    }
  }
  return redacted;
}

/**
 * The only session-row fields a share recipient sees: enough to identify and
 * follow the conversation, and nothing describing the host machine or the
 * owner's account.
 *
 * An allowlist, not a denylist. The first version of this listed fields to
 * strip and still leaked `planLabel`, `permissionLabel` and the per-provider
 * `*AvailableModels` arrays, because `session-list.ts` emits more account
 * metadata than the list named. On a struct that grows, a denylist leaks every
 * field added after it — the failure is silent and belongs to whoever adds the
 * field, not to whoever reads this. Adding a field to the session list now
 * keeps it hidden from shares until someone deliberately names it here.
 *
 * `projectDir` is deliberately visible: it identifies the shared project's
 * working tree and is required for OpenSpec and project-scoped file actions.
 * Deliberately absent: `transportConfig` (provider blob that can carry env and
 * endpoints), `providerId` /
 * `providerSessionId`, every `*AuthType` / `*AuthLimit` / `*AvailableModels`,
 * `planLabel`, `permissionLabel`, `contextNamespace*`,
 * `ccPreset`, `requestedModel`.
 *
 * Participant shares receive only the bounded display projection of `quota*`
 * below. Quota percentages/reset clocks are already user-facing session
 * telemetry; provider/account configuration and credit balances remain hidden.
 * Participants also receive the validated thinking/effort enum: they can change
 * it, so omitting it makes the control falsely fall back to the default high.
 * Viewers retain their existing projection; no arbitrary settings blobs are exposed.
 */
const SHARE_VISIBLE_SESSION_FIELDS = new Set([
  'name',
  'sessionInstanceId',
  'runtimeEpoch',
  'project',
  'projectDir',
  'role',
  'agentType',
  'agentVersion',
  'runtimeType',
  'label',
  'description',
  'state',
  'parentSession',
  'error',
  'activeModel',
  'modelDisplay',
  'supervisionHeartbeat',
]);

const SHARE_PROVIDER_QUOTA_TEXT_MAX_CHARS = 1_024;

function projectQuotaText(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  const normalized = value.trim();
  return normalized && normalized.length <= SHARE_PROVIDER_QUOTA_TEXT_MAX_CHARS
    ? normalized
    : undefined;
}

function projectParticipantSessionTelemetry(row: Record<string, unknown>): Record<string, unknown> {
  const quotaLabel = projectQuotaText(row.quotaLabel);
  const quotaUsageLabel = projectQuotaText(row.quotaUsageLabel);
  const quotaMeta = sanitizeProviderQuotaMeta(row.quotaMeta);
  return {
    ...(quotaLabel ? { quotaLabel } : {}),
    ...(quotaUsageLabel ? { quotaUsageLabel } : {}),
    ...(quotaMeta ? { quotaMeta } : {}),
    ...(isTransportEffortLevel(row.effort) ? { effort: row.effort } : {}),
  };
}

function redactSessionRow(row: Record<string, unknown>, includeParticipantFields: boolean): Record<string, unknown> {
  const redacted: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(row)) {
    if (SHARE_VISIBLE_SESSION_FIELDS.has(key)) redacted[key] = value;
  }
  if (includeParticipantFields && Object.prototype.hasOwnProperty.call(row, 'activeDispatchId')) {
    redacted.activeDispatchId = row.activeDispatchId;
  }
  if (includeParticipantFields) {
    Object.assign(redacted, projectParticipantSessionTelemetry(row));
    if (typeof row.taskPairEngineState === 'string') {
      redacted.taskPairEngineState = row.taskPairEngineState;
    }
    if (typeof row.taskPairEngineEnvDisabled === 'boolean') {
      redacted.taskPairEngineEnvDisabled = row.taskPairEngineEnvDisabled;
    }
  }
  const supervisionMode = projectSharedSessionSupervisionMode(row.transportConfig);
  if (supervisionMode) redacted[SUPERVISION_MODE_PROJECTION_KEY] = supervisionMode;
  return redacted;
}

const SHARE_VISIBLE_SUBSESSION_FIELDS = new Set([
  'type',
  'id',
  'sessionName',
  'sessionInstanceId',
  'runtimeEpoch',
  'sessionType',
  'cwd',
  'label',
  'parentSession',
  'runtimeType',
  'state',
  'activeModel',
  'modelDisplay',
  'supervisionHeartbeat',
]);

function isExecutionClonePayload(msg: Record<string, unknown>): boolean {
  return msg.executionCloneKind === EXECUTION_CLONE_KIND
    || (typeof msg.parentRunId === 'string' && msg.parentRunId.trim().length > 0);
}

function redactSubsessionCreated(
  msg: Record<string, unknown>,
  state: ShareScopedSocketState,
): Record<string, unknown> | null {
  if (isExecutionClonePayload(msg) || isIncognitoSession(msg)) return null;
  if (state.target.kind !== 'server') {
    const parentSession = typeof msg.parentSession === 'string' ? msg.parentSession.trim() : '';
    const id = typeof msg.id === 'string' ? msg.id : '';
    const sessionName = typeof msg.sessionName === 'string' ? msg.sessionName : (id ? `deck_sub_${id}` : '');
    const parentCovered = !!(parentSession && shareStateCoversSession(state, parentSession));
    const selfCovered = !!(sessionName && shareStateCoversSession(state, sessionName));
    if (!parentCovered && !selfCovered) return null;
  }
  const redacted: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(msg)) {
    if (SHARE_VISIBLE_SUBSESSION_FIELDS.has(key)) redacted[key] = value;
  }
  const supervisionMode = projectSharedSessionSupervisionMode(msg.transportConfig);
  if (supervisionMode) redacted[SUPERVISION_MODE_PROJECTION_KEY] = supervisionMode;
  if (state.snapshot.effectiveRole === 'participant') {
    Object.assign(redacted, projectParticipantSessionTelemetry(msg));
  }
  return redacted;
}

function redactSubsessionRemoved(
  msg: Record<string, unknown>,
  state: ShareScopedSocketState,
): Record<string, unknown> | null {
  if (isIncognitoSession(msg)) return null;
  if (state.target.kind !== 'server') {
    const parentSession = typeof msg.parentSession === 'string' ? msg.parentSession.trim() : '';
    const id = typeof msg.id === 'string' ? msg.id : '';
    const sessionName = typeof msg.sessionName === 'string' ? msg.sessionName : (id ? `deck_sub_${id}` : '');
    const parentCovered = !!(parentSession && shareStateCoversSession(state, parentSession));
    const selfCovered = !!(sessionName && shareStateCoversSession(state, sessionName));
    if (!parentCovered && !selfCovered) return null;
  }
  return msg;
}

function redactSessionList(msg: Record<string, unknown>, state: ShareScopedSocketState): Record<string, unknown> | null {
  const rows = Array.isArray(msg.sessions) ? msg.sessions : [];
  // Server-scoped shares cover every session, so they keep every row — but the
  // host-side fields come off for them too. Previously this returned the whole
  // message untouched for them.
  const serverScoped = state.target.kind === 'server';
  const sessions = rows
    .filter((item) => {
      if (!item || typeof item !== 'object') return false;
      if (isIncognitoSession(item)) return false;
      if (serverScoped) return true;
      const name = (item as Record<string, unknown>).name;
      return typeof name === 'string' && shareStateCoversSession(state, name);
    })
    .map((item) => redactSessionRow(
      item as Record<string, unknown>,
      state.snapshot.effectiveRole === 'participant',
    ));
  return { ...msg, sessions };
}

function redactTransportHistory(msg: Record<string, unknown>, _state: ShareScopedSocketState): Record<string, unknown> | null {
  if (!Array.isArray(msg.events)) return msg;
  return { ...msg, events: msg.events.map((event) => redactPairTimelineEvent(event, _state)) };
}

// ── Pair information: participants have owner-equivalent views; viewers stay restricted ──────────────────────────────

/** Keys that carry a pair's model / brief / objective on console rows and pair events. */
const SHARE_HIDDEN_PAIR_KEYS: ReadonlySet<string> = new Set([
  TASK_PAIR_SCHEDULING_FIELD,
  'executorModel', 'auditorModel', 'executorThinking', 'auditorThinking',
  'observedModel', 'observedThinking',
  'brief', 'briefRevision', 'objective', 'blockedNote', 'decisionRequest', 'latestDecision', 'decisions',
]);

function redactPairValueByRole(value: unknown, effectiveRole: 'participant' | 'viewer'): unknown {
  if (Array.isArray(value)) return value.map((item) => redactPairValueByRole(item, effectiveRole));
  if (!value || typeof value !== 'object') return value;
  const record = value as Record<string, unknown>;
  const out: Record<string, unknown> = {};
  for (const [key, inner] of Object.entries(record)) {
    if (key === TASK_PAIR_TITLE_ACCESS_FIELD || (effectiveRole !== 'participant' && SHARE_HIDDEN_PAIR_KEYS.has(key))) continue;
    out[key] = redactPairValueByRole(inner, effectiveRole);
  }
  // Coverage is checked before this projection. Participants receive the
  // same Pair fields as owners; only obsolete grant identities are omitted.
  // Viewer redaction is unchanged.
  if (typeof record.taskId === 'string' && typeof record.title === 'string') {
    out.title = effectiveRole === 'participant' ? record.title : record.taskId;
  }
  return out;
}

function redactPairValue(value: unknown, state: ShareScopedSocketState): unknown {
  return redactPairValueByRole(value, state.snapshot.effectiveRole);
}

/** All console frame variants use the same participant/viewer policy; obsolete grant identities never reach a share. */
function redactPairInfoDeep(msg: Record<string, unknown>, _state: ShareScopedSocketState): Record<string, unknown> | null {
  return redactPairValue(msg, _state) as Record<string, unknown>;
}

/** Participants receive the normal brief reply; viewers retain the well-formed "no brief" projection. */
function redactBriefResponse(msg: Record<string, unknown>, _state: ShareScopedSocketState): Record<string, unknown> | null {
  return _state.snapshot.effectiveRole === 'participant' ? msg : { ...msg, brief: null, briefRevision: null };
}

// Only operational metadata is public to a viewer. Free-text notices (including cancellation/checklist/audit messages) originate in
// private pair turns and can quote the title, model or assigned brief under any key. An allowlist closes that entire class, including
// stored frames from older/newer daemons, without changing ordinary shared-session chat or the owner's unfiltered copy.
const SHARE_PAIR_EVENT_OPERATIONAL_KEYS: ReadonlySet<string> = new Set([
  'taskId', 'verb', 'writer', 'role', 'source', 'effect', 'fromStatus', 'toStatus',
  'cancelActor', 'cancelSource', 'cancelProvenanceTrusted', 'unusual',
  'executor', 'executorLabel', 'executorState', 'auditor', 'auditorLabel', 'auditorState',
  'queuePosition', 'urgent', 'round', 'deliveryRound', 'flags', 'blocking', 'severityCounts', 'verdictJudgement',
  'executorPool', 'auditorPool', 'checklistAutoTickReason',
]);

/** Covered participants receive full Pair history; viewers retain the operational allowlist. */
export function redactPairTimelineEventForShareRole(
  event: unknown,
  effectiveRole: 'participant' | 'viewer',
): unknown {
  if (!event || typeof event !== 'object' || Array.isArray(event)) return event;
  const record = event as Record<string, unknown>;
  if (record.type !== TASK_PAIR_TIMELINE_EVENT) return event;
  if (effectiveRole === 'participant') return redactPairValueByRole(event, effectiveRole);
  const payload = record.payload && typeof record.payload === 'object' && !Array.isArray(record.payload)
    ? Object.fromEntries(Object.entries(record.payload).filter(([key]) => SHARE_PAIR_EVENT_OPERATIONAL_KEYS.has(key)))
    : {};
  return { ...record, payload };
}

function redactPairTimelineEvent(event: unknown, state: ShareScopedSocketState): unknown {
  return redactPairTimelineEventForShareRole(event, state.snapshot.effectiveRole);
}

function redactTimelineEventPairInfo(msg: Record<string, unknown>, _state: ShareScopedSocketState): Record<string, unknown> | null {
  return { ...msg, event: redactPairTimelineEvent(msg.event, _state) };
}

function redactParticipantModelCatalog(msg: Record<string, unknown>, state: ShareScopedSocketState): Record<string, unknown> | null {
  if (state.snapshot.effectiveRole !== 'participant') return null;
  const models = Array.isArray(msg.models) ? msg.models : [];
  return {
    type: TRANSPORT_MSG.MODELS_RESPONSE,
    ...(typeof msg.sessionName === 'string' ? { sessionName: msg.sessionName } : {}),
    ...(typeof msg.agentType === 'string' ? { agentType: msg.agentType } : {}),
    ...(typeof msg.requestId === 'string' ? { requestId: msg.requestId } : {}),
    ...(typeof msg.ccPreset === 'string' ? { ccPreset: msg.ccPreset } : {}),
    models: models.flatMap((value) => {
      if (!value || typeof value !== 'object' || Array.isArray(value)) return [];
      const model = value as Record<string, unknown>;
      const id = typeof model.id === 'string' ? model.id.trim() : '';
      if (!id || id.length > 256) return [];
      const name = typeof model.name === 'string' ? model.name.trim() : '';
      return [{
        id,
        ...(name && name.length <= 256 ? { name } : {}),
        ...(typeof model.supportsReasoningEffort === 'boolean'
          ? { supportsReasoningEffort: model.supportsReasoningEffort }
          : {}),
      }];
    }),
    ...(typeof msg.defaultModel === 'string' && msg.defaultModel.trim().length <= 256
      ? { defaultModel: msg.defaultModel.trim() }
      : {}),
    ...(typeof msg.isAuthenticated === 'boolean' ? { isAuthenticated: msg.isAuthenticated } : {}),
  };
}

function redactParticipantPresetCatalog(msg: Record<string, unknown>, state: ShareScopedSocketState): Record<string, unknown> | null {
  if (state.snapshot.effectiveRole !== 'participant') return null;
  const presets = Array.isArray(msg.presets) ? msg.presets : [];
  return {
    type: CC_PRESET_MSG.LIST_RESPONSE,
    ...(typeof msg.requestId === 'string' ? { requestId: msg.requestId } : {}),
    ...(typeof msg.sessionName === 'string' ? { sessionName: msg.sessionName } : {}),
    presets: presets.flatMap((value) => {
      if (!value || typeof value !== 'object' || Array.isArray(value)) return [];
      const preset = value as Record<string, unknown>;
      const name = typeof preset.name === 'string' ? preset.name.trim() : '';
      if (!name || name.length > 256) return [];
      const availableModels = Array.isArray(preset.availableModels)
        ? preset.availableModels.flatMap((model) => {
            if (!model || typeof model !== 'object' || Array.isArray(model)) return [];
            const entry = model as Record<string, unknown>;
            const id = typeof entry.id === 'string' ? entry.id.trim() : '';
            if (!id || id.length > 256) return [];
            const modelName = typeof entry.name === 'string' ? entry.name.trim() : '';
            return [{ id, ...(modelName && modelName.length <= 256 ? { name: modelName } : {}) }];
          })
        : [];
      const env = preset.env && typeof preset.env === 'object' && !Array.isArray(preset.env)
        ? preset.env as Record<string, unknown>
        : {};
      const defaultModel = (
        typeof preset.defaultModel === 'string' ? preset.defaultModel
          : typeof env.ANTHROPIC_MODEL === 'string' ? env.ANTHROPIC_MODEL
            : typeof env.OPENAI_MODEL === 'string' ? env.OPENAI_MODEL
              : ''
      ).trim();
      return [{
        name,
        // Preserve the existing browser contract without exposing any owner
        // environment values, endpoints, API keys, or other preset metadata.
        env: {},
        ...(availableModels.length > 0 ? { availableModels } : {}),
        ...(defaultModel && defaultModel.length <= 256 ? { defaultModel } : {}),
      }];
    }),
  };
}

function redactActiveDispatchForViewers(msg: Record<string, unknown>, state: ShareScopedSocketState): Record<string, unknown> | null {
  if (state.snapshot.effectiveRole === 'participant') return msg;
  const redacted = { ...msg };
  delete redacted.activeDispatchId;
  delete redacted.runningTurnId;
  delete redacted.dispatchId;
  return redacted;
}

function redactRepoDaemonMessage(
  msg: Record<string, unknown>,
  state: ShareScopedSocketState,
): Record<string, unknown> | null {
  if (state.target.kind === 'server') return msg;
  const sessionName = commandSessionName(msg);
  if (sessionName && shareStateCoversSession(state, sessionName)) {
    return msg;
  }
  const projectDir = typeof msg.projectDir === 'string' ? msg.projectDir : '';
  if (projectDir && shareStateCoversProjectDir(state, projectDir)) {
    return msg;
  }
  return null;
}

function redactAskAnswerResolvedSnapshot(
  msg: Record<string, unknown>,
  state: ShareScopedSocketState,
): Record<string, unknown> | null {
  const items = Array.isArray(msg.items) ? msg.items : [];
  const filtered = items.filter((item) => {
    if (!item || typeof item !== 'object') return false;
    const sessionName = (item as Record<string, unknown>).sessionName;
    return typeof sessionName === 'string' && sessionName.trim().length > 0 && shareStateCoversSession(state, sessionName);
  });
  if (filtered.length === 0) return null;
  return { ...msg, items: filtered };
}
