import type { Hono } from 'hono';
import type { Env } from './env.js';
import type { Database } from './db/client.js';
import type { DbUser } from './db/queries.js';
import type { EnterpriseUserSummary } from '../../shared/enterprise-contract.js';
import type {
  CloudDocShareMode,
  CloudDocShareRole,
  CloudDocShareTargetKind,
} from '../../shared/cloud-docs.js';
import type { BlobStorageService } from './storage/blob-storage.js';
import type {
  EnterprisePluginDaemonTokenRoute,
  RemoteMcpExtensionCatalogResponse,
  RemoteMcpExtensionInvokeRequest,
  RemoteMcpExtensionInvokeResponse,
} from '../../shared/mcp-extensions.js';
import type { GlobalTaskAuditSummary, GlobalTaskGroupMetadata, GlobalTaskSummaryRow } from '../../shared/global-task-mode.js';
import type { WORK_REPORT_ACCESS_ROLES, WorkReportRecord } from '../../shared/work-reports.js';
import type { TaskPairVerdictJudgement } from '../../shared/task-pair.js';
import type {
  EnterpriseDelegationPayload,
  EnterpriseDelegationReceipt,
} from '../../shared/enterprise-delegation.js';
import type { ContextModelConfig } from '../../shared/context-types.js';
import type { CompanionAccountInfo, CompanionAccountSource } from '../../shared/multi-account.js';
import type { NodeRole } from '../../shared/remote-exec.js';
import type { TurnIceServerAuthority } from './ws/turn-credentials.js';

export type EnterpriseAccountBindingSource =
  | 'enroll_ticket'
  | 'enroll_redeem'
  | 'enroll_direct'
  | 'qr_claim'
  | 'bind_confirm'
  | 'bind_direct';

export interface EnterpriseAccountBindingLimitContext {
  userId: string;
  nodeRole: NodeRole;
  source: EnterpriseAccountBindingSource;
}

export type EnterpriseIceAuthorityPurpose = 'remote_desktop' | 'direct_file' | 'port_forward';

export interface EnterpriseIceServerAuthorityContext {
  purpose: EnterpriseIceAuthorityPurpose;
  userId: string;
  serverId?: string;
  sessionId?: string;
  leaseId?: string;
  routeMode?: string;
  clientIp?: string;
}

export interface EnterpriseIceRelayLifecycleEvent {
  kind: 'route_connected' | 'route_released';
  purpose: EnterpriseIceAuthorityPurpose;
  userId: string;
  serverId?: string;
  sessionId?: string;
  leaseId?: string;
  pathKind?: 'direct' | 'relay' | 'unknown';
  routeGeneration?: number;
  reason?: string;
}

export type {
  EnterpriseDelegationPayload,
  EnterpriseDelegationReceipt,
} from '../../shared/enterprise-delegation.js';

export interface TaskPairAuditEventContext {
  isAppliedVerdictEvent: boolean;
  verb?: string;
  effect?: string;
  executorSession?: string | null;
  auditorSession?: string | null;
  verdictJudgement?: TaskPairVerdictJudgement;
  lastAudit?: GlobalTaskAuditSummary | null;
  deliveryRound?: number;
  eventUpdatedAt?: number;
  eventStatus?: string;
  eventRound?: number;
  /** Row-diff signal from persistence upsert; cannot alone prove same-source parity with `saved`. */
  summaryChanged?: boolean;
}

export interface EnterpriseCloudDocExtraGrantSingle {
  role: CloudDocShareRole;
  allowDownload?: boolean;
  sharedTeamName?: string | null;
}

export interface EnterpriseCloudDocExtraGrant extends EnterpriseCloudDocExtraGrantSingle {
  docId: string;
}

export type EnterpriseTeamMutationAction =
  | 'create'
  | 'rename'
  | 'delete'
  | 'invite'
  | 'join'
  | 'add_member'
  | 'change_role'
  | 'remove_member';

export interface EnterpriseTeamMutationContext {
  teamId: string | null;
  inviteToken?: string;
  actorUserId: string;
  action: EnterpriseTeamMutationAction;
  targetUserId?: string;
  requestedRole?: string;
  clientIp?: string;
}

export interface EnterpriseAdminUserActionContext {
  targetUserId: string;
  actorAdminUserId: string;
  action: 'approve_or_enable' | 'disable' | 'delete';
  clientIp?: string;
}

export interface EnterpriseMachineDeskBindingTxContext {
  teamId: string;
  serverId: string;
  actorUserId: string;
  machineOwnerUserId: string;
  teamEnterpriseId: string | null;
  member: boolean;
}

export interface EnterpriseCloudDocShareTxContext {
  actorUserId: string;
  shareMode: 'team' | 'user';
  targetTeamId: string | null;
  targetUserId: string | null;
}

export type EnterpriseCloudDocShareChangeKind =
  | 'grant'
  | 'update'
  | 'revoke'
  | 'doc_delete'
  | 'folder_delete';

export interface EnterpriseCloudDocShareChangeContext {
  changeKind: EnterpriseCloudDocShareChangeKind;
  actorUserId: string;
  targetKind: CloudDocShareTargetKind;
  targetId: string;
  shareId: string;
  shareMode: CloudDocShareMode;
  targetTeamId: string | null;
  targetUserId: string | null;
  previousRole: CloudDocShareRole | null;
  newRole: CloudDocShareRole | null;
  previousAllowDownload: boolean | null;
  newAllowDownload: boolean | null;
}

export type EnterpriseMutationDispatchResult =
  | { outcome: 'passthrough' }
  | { outcome: 'handled'; status: number; body: Record<string, unknown> }
  | { outcome: 'deny'; status: 400 | 403 | 404 | 409 | 503; error: string; reason?: string };

export type EnterpriseServerShareKind =
  | 'tab_share'
  | 'daemon_doc_share'
  | 'remote_desktop_guest'
  | 'remote_desktop_unattended';

export interface EnterpriseServerShareAuthContext {
  kind: EnterpriseServerShareKind;
  stage: 'grant' | 'redeem';
  actorUserId: string | null;
  serverId?: string | null;
  hostId?: string | null;
  serverOwnerUserId: string;
  targetUserId?: string | null;
  targetTeamId?: string | null;
  shareMode?: string | null;
}

export type EnterprisePolicyDecision =
  | { allowed: true }
  | {
      allowed: false;
      status: 400 | 403 | 404 | 409;
      error: string;
      reason?: string;
      /** When true, anti-enumeration user-target share routes return their unknown-user response verbatim. */
      hideTarget?: boolean;
    };

export interface EnterpriseVoiceShareContext {
  action: 'publish' | 'filter_visible' | 'connect';
  actorUserId: string;
  providerOwnerUserIds?: readonly string[];
  providerOwnerUserId?: string;
}

export type EnterpriseVoiceShareResult =
  | { allowed: true; visibleOwnerUserIds?: readonly string[] }
  | { allowed: false; status: 403 | 409; error: string };

export type EnterpriseSharedContextRoleResult =
  | { managed: false }
  | { managed: true; role: 'owner' | 'admin' | 'member' | null };

export interface EffectiveUserIdentityPayload {
  content: string;
  contentHash: string;
  revision: number;
  updatedAt: number;
  authorizedSessionNames?: string[];
  aclEpoch?: number;
  protectedCloudDocsOverlay?: string;
  protectedCloudDocEntries?: Array<{ docId: string; text: string }>;
}

export interface EnterpriseIdentityAuthorizationTarget {
  sessionName: string;
  sessionInstanceId: string;
  runtimeEpoch: string;
  actorKind: 'owner' | 'participant';
  actorUserId?: string | null;
  projectId?: string | null;
  projectName?: string | null;
}

export interface EnterpriseIdentityTargetAuthorizationContext {
  actorUserId: string;
  daemonOwnerUserId: string;
  serverId: string;
  docIds: readonly string[];
  targets: readonly EnterpriseIdentityAuthorizationTarget[];
}

export interface EnterpriseIdentityAuthorizedTargetEntry {
  serverId: string;
  sessionName: string;
  sessionInstanceId: string;
  runtimeEpoch: string;
  actorKind: 'owner' | 'participant';
  actorUserId: string;
  aclEpoch: number;
  allowedDocIds: string[];
}

export interface EnterpriseIdentityTargetAuthorizationResult {
  authorizedTargets: EnterpriseIdentityAuthorizedTargetEntry[];
  aclEpoch?: number;
  /** Informational only; ignored for target authorization when explicit authorizedTargets is evaluated. */
  authorizedSessionNames?: string[];
}

export interface EnterpriseSchemaCompat {
  minRequiredEeMigration: number;
  maxSupportedEeMigration: number;
}

export interface EffectiveTeamMembership {
  teamId: string;
  role: 'owner' | 'admin' | 'member';
  direct: boolean;
  teamName?: string;
}

export interface TeamHierarchyScope {
  ancestorTeamIds: string[];
  descendantTeamIds: string[];
}

export interface EnrichedTeamItem {
  id: string;
  name: string;
  role: string;
  parentTeamId?: string | null;
  displayPath?: string;
}

export interface GlobalTaskExtraAccessEntry extends GlobalTaskGroupMetadata {
  serverId: string;
  scope: 'full' | 'sessions';
  /** Main session names allowed when scope is `'sessions'`. */
  allowedBrainSessions?: readonly string[];
  /** Extra organizational oversight is strictly read-only (`viewer`). */
  role?: 'viewer';
}

export interface WorkReportExtraAccessEntry {
  ownerUserId: string;
  ownerDisplayName?: string | null;
  groupId: string;
  groupName: string;
  parentGroupId?: string | null;
  groupPath?: string;
  /** Extra group oversight access is strictly read-only (`viewer`). */
  role?: typeof WORK_REPORT_ACCESS_ROLES.VIEWER;
}

export interface EnterpriseMcpCallerContext {
  userId: string;
  actorUserId: string;
  isDaemon: boolean;
  sourceServerId?: string;
}

export interface EnterpriseSharedContextNamespaceContext {
  userId: string;
  canonicalRepoId: string | null;
  requestedEnterpriseId?: string | null;
  requestedWorkspaceId?: string | null;
}

export interface EnterpriseSharedContextNamespaceResult {
  enterpriseId: string | null;
  workspaceId?: string | null;
  scope?: 'project_shared' | 'workspace_shared' | 'org_shared';
}

export interface EnterpriseSharedMemoryScopeContext {
  userId: string;
  actorUserId: string;
  enterpriseId?: string | null;
  projectId?: string | null;
  requestedScopes?: string[];
}

export interface EnterpriseSharedMemoryProjectionRef {
  id: string;
  scope: string;
  enterpriseId: string | null;
  workspaceId: string | null;
  userId: string | null;
  projectId: string;
  status?: string | null;
}

export interface EnterpriseAuthorizedSharedMemoryScopeResult {
  enterpriseIds: string[];
  allowedTeamIds: string[];
  allowedScopes: string[];
  /** Enterprises explicitly governed by the plugin; unmanaged team_members rows remain governed by OSS team membership. */
  managedEnterpriseIds?: string[];
  /** Enterprises where actorUserId holds admin/owner authority for admin_only raw-source policies. */
  adminEnterpriseIds?: string[];
  /** Optional per-scope raw-source access policy resolved by enterprise policy (managed domains default to owner_only). */
  rawSourcePolicyByScope?: Partial<Record<string, 'owner_only' | 'authorized_members' | 'admin_only' | 'none'>>;
  canAccessProjection?: (projection: EnterpriseSharedMemoryProjectionRef) => boolean;
}

export interface EnterpriseSharedMemoryMutationContext {
  userId: string;
  actorUserId: string;
  action: 'write' | 'retire' | 'delete' | 'supersede' | 'read_sources';
  scope: string;
  enterpriseId: string | null;
  workspaceId?: string | null;
  projectId: string;
  targetOwnerUserId?: string | null;
  origin?: string | null;
}

export type EnterpriseSharedMemoryMutationResult =
  | { allowed: true }
  | { allowed: false; status: 403 | 404 | 409; error: string };

export interface EnterpriseSharedContextAclInvalidationScopeSelector {
  enterpriseId?: string | null;
  workspaceId?: string | null;
  projectId?: string | null;
  scope?: 'project_shared' | 'workspace_shared' | 'org_shared' | null;
  /**
   * True only when enterprise policy confirmed full loss of access across every
   * workspace/department in the enterprise.
   */
  fullEnterpriseRevoked?: boolean;
}

export interface EnterpriseSharedContextAclInvalidationTarget {
  /** Canonical enterprise/domain selectors matching daemon caches and ACL signals. */
  enterpriseIds?: string[];
  /** Team/department IDs whose members and bound hosts should receive invalidations. */
  teamIds?: string[];
  /** Additional affected user IDs resolved by enterprise authorization policy. */
  userIds?: string[];
  /**
   * Concrete invalidated scope selectors for targeted revocations so still-authorized
   * sibling departments/workspaces retain local projections, observations, and pending queue.
   */
  invalidatedScopes?: EnterpriseSharedContextAclInvalidationScopeSelector[];
  /**
   * True when no concrete workspace/project/scope filter exists AND enterprise policy
   * confirmed full revocation across the entire enterprise.
   */
  fullEnterpriseRevoked?: boolean;
}

export interface EnterpriseHostDeps {
  requireAuth: typeof import('./security/authorization.js').requireAuth;
  requireUserStatusChecks: {
    disableUserEndingSessions: typeof import('./db/queries.js').disableUserEndingSessions;
    disableUserEndingSessionsTx: typeof import('./db/queries.js').disableUserEndingSessionsTx;
    closeConnectionsOfInactiveUsers: typeof import('./ws/account-watch.js').closeConnectionsOfInactiveUsers;
    evictStaleUserBrowserSockets: typeof import('./ws/account-watch.js').evictStaleUserBrowserSockets;
    nextSessionValidAfter: typeof import('./security/user-status.js').nextSessionValidAfter;
  };
  assertEnterpriseSchemaGuardInTx: typeof import('./enterprise-host.js').assertEnterpriseSchemaGuardInTx;
  hashPassword: typeof import('./security/crypto.js').hashPassword;
  randomHex: typeof import('./security/crypto.js').randomHex;
  logAudit: typeof import('./security/audit.js').logAudit;
  mutateAndRevalidateMachineGroupAccess: typeof import('./ws/machine-group-revalidation.js').mutateAndRevalidateMachineGroupAccess;
  pauseRevokedSharedCronJobs: typeof import('./security/server-share-boundary.js').pauseRevokedSharedCronJobs;
  revokeAllGuestLinksForOwnerTx: typeof import('./services/remote-desktop-guest-links.js').revokeAllGuestLinksForOwnerTx;
  revokeAccountEverywhere: (
    db: Database,
    userId: string,
    opts: { kind: 'disable' | 'session_reset'; sessionsValidAfter?: number },
  ) => Promise<void>;
  revokeCompanionWsSessions: (
    db: Database,
    opts: {
      parentUserId: string;
      targetUserId?: string;
      source?: CompanionAccountSource;
      slotFamilyHash?: string;
      reason?: string;
      notifyPg?: boolean;
    },
  ) => Promise<number>;
  pushEffectiveUserIdentityToOnlineDaemons: (db: Database, userId: string) => Promise<void>;
  pushSharedContextRuntimeConfigToUserDaemons: (db: Database, userId: string) => Promise<void>;
  syncServerCliControlPolicyLive: (db: Database, serverId: string) => Promise<void>;
  syncTeamMachineGroupsCliControlPolicyLive: (db: Database, teamId: string) => Promise<void>;
  resolveDaemonCallerAuthority: typeof import('./security/daemon-scope.js').resolveDaemonCallerAuthority;
  daemonScopeFailure: typeof import('./security/daemon-scope.js').daemonScopeFailure;
  resolveEffectiveTeamMemberships: typeof import('./security/effective-team-membership.js').resolveEffectiveTeamMemberships;
  broadcastToUserDaemons: (userId: string, event: string, data: unknown) => Promise<void>;
  blobStorage: BlobStorageService;
  encryptSecret: (plaintext: string, aad?: string) => string;
  decryptSecret: (encoded: string, aad?: string) => string;
  notifyCloudDocAccessChanged: (db: Database, docIds: string[]) => Promise<void>;
  notifyGlobalTaskAccessChanged?: (db: Database, scope?: { userId?: string; serverId?: string }) => Promise<void>;
  deliverEnterpriseDelegationToDaemon: (
    db: Database,
    params: {
      serverId: string;
      sessionName: string;
      delegation: EnterpriseDelegationPayload;
    },
  ) => Promise<{ ok: true } | { ok: false; reason: string }>;
  normalizeCanonicalRepoId?: (raw: string) => string | null;
  sendEmail: typeof import('./services/email.js').sendEmail;
  getEmailConfigStatus: typeof import('./services/email.js').getEmailConfigStatus;
  isEmailAuthEnabled: typeof import('./env.js').isEmailAuthEnabled;
  issueUserAuthSession: typeof import('./routes/auth.js').issueUserAuthSession;
  resolveAccountAuth: typeof import('./routes/auth.js').resolveAccountAuth;
  checkAuthLockout: typeof import('./security/lockout.js').checkAuthLockout;
  recordAuthFailure: typeof import('./security/lockout.js').recordAuthFailure;
  logAuthAudit: typeof import('./routes/auth.js').logAuthAudit;
  verifyPassword: typeof import('./security/crypto.js').verifyPassword;
  validatePasswordComplexity: typeof import('../../shared/password-rules.js').validatePasswordComplexity;
  getSetting: typeof import('./db/queries.js').getSetting;
  getUserByUsername: typeof import('./db/queries.js').getUserByUsername;
  getUserById: typeof import('./db/queries.js').getUserById;
  withEnterpriseGuardedTransaction: typeof import('./enterprise-host.js').withEnterpriseGuardedTransaction;
  isEnterpriseSchemaGuardHttpError: typeof import('./enterprise-host.js').isEnterpriseSchemaGuardHttpError;
  mapPgUniqueConstraintError: typeof import('./routes/auth.js').mapPgUniqueConstraintError;
  nextSessionValidAfter: typeof import('./security/user-status.js').nextSessionValidAfter;
  publishAccountRevocationTx: typeof import('./ws/account-watch.js').publishAccountRevocationTx;
  updateActiveRemoteDesktopIceServers?: (params: {
    serverId?: string;
    sessionId?: string;
    userId?: string;
    authority: TurnIceServerAuthority;
    restartIce?: boolean;
  }) => Promise<number>;
  hasActiveRemoteDesktopForUser?: (userId: string) => Promise<boolean>;
}

/**
 * An unclaimed WebSocket upgrade. The plugin owns authentication and policy
 * checks before settlement. The signal bounds the pending upgrade only;
 * an accepted connection's subsequent lifetime belongs to its handler.
 * accept/reject return true only for the first settlement attempt.
 */
export interface EnterpriseWsUpgradeContext {
  readonly request: import('node:http').IncomingMessage;
  readonly url: URL;
  readonly db: Database;
  readonly signal: AbortSignal;
  validateOrigin: (origin: string) => boolean;
  accept: (onConnection: (ws: import('ws').WebSocket) => void) => boolean;
  reject: (status: 400 | 401 | 403 | 404 | 429 | 500 | 503) => boolean;
}

export interface EnterpriseAccountMachineListLimitContext {
  userId: string;
  defaultMaxItems: number;
}

export interface EnterpriseServerPlugin {
  readonly name: string;
  readonly schemaCompat: EnterpriseSchemaCompat;
  readonly migrationsDir?: string;
  readonly daemonTokenRoutes?: readonly EnterprisePluginDaemonTokenRoute[];
  resolveLoginUser?: (db: Database, normalizedIdentifier: string) => Promise<DbUser | null>;
  getUserEnterpriseInfo?: (db: Database, userId: string) => Promise<EnterpriseUserSummary | null>;
  composeEffectiveUserIdentity?: (
    db: Database,
    userId: string,
    personalProfile: EffectiveUserIdentityPayload | null,
  ) => Promise<EffectiveUserIdentityPayload | null>;
  /**
   * Optional hook returning the effective org-units tree snapshot for `userId`
   * (invoked before serving or pushing snapshots). Defaults to returning `personalSnapshot` unchanged.
   */
  resolveEffectiveOrgUnitsSnapshot?: (
    db: Database,
    userId: string,
    personalSnapshot: import('../../shared/org-units.js').OrgUnitTreeSnapshot,
  ) => Promise<import('../../shared/org-units.js').OrgUnitTreeSnapshot>;
  normalizeReportedUserIdentity?: (
    db: Database,
    userId: string,
    rawContent: string,
  ) => Promise<string>;
  handleTeamMutation?: (tx: Database, ctx: EnterpriseTeamMutationContext) => Promise<EnterpriseMutationDispatchResult>;
  handleAdminUserAction?: (db: Database, ctx: EnterpriseAdminUserActionContext) => Promise<EnterpriseMutationDispatchResult>;
  applyMachineDeskBindingInTx?: (
    tx: Database,
    ctx: EnterpriseMachineDeskBindingTxContext,
  ) => Promise<{ allowed: true } | { allowed: false; status: 403 | 409; error: string }>;
  authorizeCloudDocShareInTx?: (
    tx: Database,
    ctx: EnterpriseCloudDocShareTxContext,
  ) => Promise<{ allowed: true } | { allowed: false; status: 403 | 409; error: string }>;
  /**
   * Optional extension returning candidate shareable teams for Cloud Docs
   * (merged unconditionally with direct team memberships). Return `null`/`undefined`
   * when unmanaged so default OSS behavior applies unchanged.
   *
   * Boundary: governs shared candidate-team eligibility parity across list and write
   * endpoints only; independent write-time 403/409 policy decisions remain owned by
   * `authorizeCloudDocShareInTx`.
   */
  resolveCloudDocShareableTeams?: (
    db: Database,
    userId: string,
    docId?: string,
  ) => Promise<EnrichedTeamItem[] | null>;
  /**
   * Optional hook invoked inside the Cloud Docs share-mutation transaction after a share
   * grant, role/download update, revoke, or shared target deletion. Throwing aborts and
   * rolls back the share mutation transaction.
   */
  onCloudDocShareChangedInTx?: (
    tx: Database,
    change: EnterpriseCloudDocShareChangeContext,
  ) => Promise<void>;
  canUseExternalAuth?: (db: Database, userId: string) => Promise<boolean>;
  canUserSelfDelete?: (db: Database, userId: string) => Promise<boolean>;
  resolveEffectiveTeamMemberships?: (db: Database, userId: string) => Promise<EffectiveTeamMembership[]>;
  resolveTeamHierarchyScope?: (db: Database, teamId: string) => Promise<TeamHierarchyScope>;
  enrichTeamList?: (
    db: Database,
    userId: string,
    teams: Array<{ id: string; name: string; role: string }>,
  ) => Promise<EnrichedTeamItem[]>;
  listRemoteMcpExtensions?: (
    db: Database,
    caller: EnterpriseMcpCallerContext,
  ) => Promise<RemoteMcpExtensionCatalogResponse>;
  invokeRemoteMcpExtension?: (
    db: Database,
    caller: EnterpriseMcpCallerContext,
    req: RemoteMcpExtensionInvokeRequest,
  ) => Promise<RemoteMcpExtensionInvokeResponse>;
  resolveGlobalTaskExtraAccess?: (
    db: Database,
    userId: string,
    now: number,
  ) => Promise<GlobalTaskExtraAccessEntry[]>;
  resolveWorkReportExtraAccess?: (
    db: Database,
    userId: string,
    now: number,
  ) => Promise<WorkReportExtraAccessEntry[]>;
  onWorkReportSaved?: (
    db: Database,
    report: WorkReportRecord,
  ) => Promise<void>;
  resolveSharedContextNamespace?: (
    db: Database,
    ctx: EnterpriseSharedContextNamespaceContext,
  ) => Promise<EnterpriseSharedContextNamespaceResult | null>;
  resolveAuthorizedSharedMemoryScopes?: (
    db: Database,
    ctx: EnterpriseSharedMemoryScopeContext,
  ) => Promise<EnterpriseAuthorizedSharedMemoryScopeResult>;
  authorizeSharedMemoryMutation?: (
    db: Database,
    ctx: EnterpriseSharedMemoryMutationContext,
  ) => Promise<EnterpriseSharedMemoryMutationResult>;
  resolveSharedContextAclInvalidationTargets?: (
    db: Database,
    ctx: {
      enterpriseId?: string | null;
      teamId?: string | null;
      teamIds?: string[];
      actorUserId?: string | null;
      reason: string;
    },
  ) => Promise<EnterpriseSharedContextAclInvalidationTarget | null>;
  resolveCloudDocExtraGrant?: (
    db: Database,
    params: { docId: string; ownerUserId: string; userId: string },
  ) => Promise<EnterpriseCloudDocExtraGrantSingle | null>;
  listCloudDocExtraGrants?: (
    db: Database,
    userId: string,
  ) => Promise<EnterpriseCloudDocExtraGrant[]>;
  onTaskPairSummaryUpdated?: (
    db: Database,
    summary: GlobalTaskSummaryRow,
    eventContext?: TaskPairAuditEventContext,
  ) => Promise<void>;
  onDelegationReceipt?: (
    db: Database,
    receipt: EnterpriseDelegationReceipt,
  ) => Promise<void>;
  authorizeSessionIdentityTargets?: (
    db: Database,
    ctx: EnterpriseIdentityTargetAuthorizationContext,
  ) => Promise<EnterpriseIdentityTargetAuthorizationResult | null>;
  resolveSharedContextRuntimeConfig?: (
    db: Database,
    params: {
      userId: string;
      serverId: string;
      persistedConfig: ContextModelConfig | null;
    },
  ) => Promise<Partial<ContextModelConfig> | null>;
  runServerTextCompletion?: (
    db: Database,
    params: {
      userId: string;
      serverId?: string | null;
      purpose: 'memory_compression' | 'cloud_doc_summary';
      systemPrompt: string;
      userPrompt: string;
      maxTokens: number;
    },
  ) => Promise<{ text: string; model: string } | null>;
  authorizeServerShareInTx?: (
    tx: Database,
    ctx: EnterpriseServerShareAuthContext,
  ) => Promise<EnterprisePolicyDecision>;
  /**
   * Optional batched counterpart to `authorizeServerShareInTx` for callers checking
   * multiple distinct servers in one snapshot. Returned map keys are `serverId` values;
   * any omitted `serverId` is treated as denied (fail-closed).
   */
  authorizeServerSharesInTx?: (
    tx: Database,
    contexts: readonly EnterpriseServerShareAuthContext[],
  ) => Promise<ReadonlyMap<string, EnterprisePolicyDecision>>;
  checkAccountBindingLimitInTx?: (
    tx: Database,
    ctx: EnterpriseAccountBindingLimitContext,
  ) => Promise<EnterprisePolicyDecision>;
  authorizeVoiceServerShare?: (
    db: Database,
    ctx: EnterpriseVoiceShareContext,
  ) => Promise<EnterpriseVoiceShareResult>;
  resolveSharedContextEnterpriseRole?: (
    db: Database,
    enterpriseId: string,
    userId: string,
  ) => Promise<EnterpriseSharedContextRoleResult>;
  resolveCompanionAccounts?: (
    db: Database,
    primaryUserId: string,
  ) => Promise<CompanionAccountInfo[]>;
  canActAsCompanionAccount?: (
    db: Database,
    primaryUserId: string,
    targetUserId: string,
    now: number,
  ) => Promise<boolean>;
  /**
   * Filter `machine_groups` team IDs down to non-enterprise personal share boundary teams
   * before evaluating whether non-owner team members make a host shared.
   */
  filterPersonalShareBoundaryTeamIds?: (
    db: Database,
    serverId: string,
    teamIds: readonly string[],
  ) => Promise<string[]>;
  /**
   * Determine whether a host retains unrestricted Owner CLI access (owner's own devices
   * plus all effective team memberships) when no active personal share grants exist.
   */
  isEnterpriseUnrestrictedCliHost?: (
    db: Database,
    ctx: { serverId: string; ownerUserId: string; now: number },
  ) => Promise<boolean>;
  /** Return false for unknown paths; a claimed path must call accept or reject. */
  handleWsUpgrade?: (ctx: EnterpriseWsUpgradeContext) => Promise<boolean> | boolean;
  /** Optional cross-pod pub/sub bus replacing/augmenting PG LISTEN/NOTIFY when supplied by an enterprise plugin. */
  clusterPubSubBus?: ClusterPubSubBus;
  /** Optional distributed online presence & pod-route lease store (allows skipping steady-state 30s PG heartbeats). */
  presenceRouteStore?: PresenceRouteStore;
  /** Optional distributed rate limiter & single-use JTI replay store. */
  distributedRateLimiter?: DistributedRateLimiter;
  /** Optional distributed short-lived token/nonce store. */
  ephemeralTokenStore?: EphemeralTokenStore;
  resolveIceServerAuthority?: (
    db: Database,
    ctx: EnterpriseIceServerAuthorityContext,
  ) => Promise<TurnIceServerAuthority | null>;
  onIceRelayEvent?: (
    db: Database,
    event: EnterpriseIceRelayLifecycleEvent,
  ) => Promise<void> | void;
  resolveAccountMachineListLimit?: (
    db: Database,
    ctx: EnterpriseAccountMachineListLimitContext,
  ) => Promise<number | null | undefined>;
  /**
   * Optional fallback for computer-use dispatch when no in-process daemon/node
   * WebSocket is connected for `targetServerId`. Return `{ handled: false }` to
   * fall through to default pod-rebalance behavior.
   */
  dispatchExternalComputerUse?: (
    db: Database,
    targetServerId: string,
    frame: {
      tool: string;
      arguments?: Record<string, unknown>;
      userId?: string;
      actorUserId?: string;
      clientRequestId?: string;
      isDaemon?: boolean;
      sourceServerId?: string;
    },
    deadlineMs?: number,
  ) => Promise<{
    handled: boolean;
    online: boolean;
    result?: {
      ok: boolean;
      tool: string;
      content: Array<{ type: 'text' | 'image'; text?: string; data?: string; mimeType?: string }>;
      durationMs: number;
      error?: string;
      timedOut?: boolean;
    };
  }>;
  /**
   * Optional fallback for `GET /api/qr-auth/inspect` when no native QR session
   * exists. Return `{ handled: false }` to preserve the default 404 response.
   */
  inspectExternalQrClaim?: (
    db: Database,
    sessionId: string,
    secret: string,
  ) => Promise<{
    handled: boolean;
    claim?: {
      claimId: string;
      deviceLabel?: string | null;
      platform?: string | null;
      status: string;
      expiresAt?: number;
    };
  }>;
  /**
   * Optional fallback for `POST /api/qr-auth/confirm` when no native QR session
   * exists. Return `{ handled: false }` to preserve the default 404 response.
   */
  confirmExternalQrClaim?: (
    db: Database,
    userId: string,
    sessionId: string,
    secret: string,
    requestOrigin?: string,
  ) => Promise<{
    handled: boolean;
    result?: {
      ok: boolean;
      deviceId?: string | null;
      controlledNodeId?: string | null;
      controlledServerId?: string | null;
    };
  }>;
  registerRoutes: (app: Hono<{ Bindings: Env; Variables: any }>, deps: EnterpriseHostDeps) => void;
}

export interface ClusterPubSubBus {
  publish: (channel: string, payload: string) => Promise<void> | void;
  publishToPod?: (podId: string, channel: string, payload: string) => Promise<void> | void;
  subscribe: (
    channel: string,
    handler: (payload: string) => void,
  ) => Promise<() => Promise<void> | void> | (() => Promise<void> | void);
  start?: (podId: string) => Promise<void> | void;
  stop?: () => Promise<void> | void;
}

export interface PresenceRouteEntry {
  serverId: string;
  nodeId?: string;
  podId: string;
  generation: number;
  status: 'online' | 'offline';
  ttlMs: number;
  updatedAt: number;
}

export interface PresenceRouteStore {
  recordLease: (entry: PresenceRouteEntry) => Promise<void> | void;
  getRoute: (serverIdOrNodeId: string) => Promise<PresenceRouteEntry | null>;
  clearLease?: (serverId: string, expectedPodId: string, expectedGeneration: number) => Promise<void> | void;
}

export interface DistributedLayeredBudgetSpec {
  scope: 'source' | 'target' | 'pair' | 'host' | 'global';
  limit: number;
  windowMs: number;
}

export interface DistributedLayeredBudgetEntry extends DistributedLayeredBudgetSpec {
  keyHash: string;
}

export interface DistributedLayeredBudgetPolicy {
  budgets: readonly DistributedLayeredBudgetSpec[];
  cooldownBaseMs: number;
  cooldownMaxMs: number;
  dummyWorkCooldownMs: number;
  retentionMs: number;
}

export interface DistributedLayeredBudgetDecision {
  allowed: boolean;
  dummyWorkAllowed: boolean;
  cooldownUntil: number | null;
}

export interface DistributedRateLimiter {
  checkWindow: (key: string, limit: number, windowMs: number) => Promise<boolean>;
  consumeJtiOnce: (jti: string, ttlMs: number) => Promise<boolean>;
  /**
   * Optional atomic multi-budget + dummy-work rate-limit consume hook used by
   * unattended-password and attended-direct admission when supplied by an enterprise plugin.
   */
  consumeLayeredBudgets?: (input: {
    budgets: readonly DistributedLayeredBudgetEntry[];
    dummyWorkKeyHash: string;
    policy: DistributedLayeredBudgetPolicy;
  }) => Promise<DistributedLayeredBudgetDecision>;
}

export interface EphemeralTokenStore {
  put: (
    namespace: string,
    key: string,
    valueJson: string,
    ttlMs: number,
    onlyIfAbsent?: boolean,
  ) => Promise<boolean | void>;
  get: (namespace: string, key: string) => Promise<string | null>;
  consumeOnce: (namespace: string, key: string) => Promise<string | null>;
  delete: (namespace: string, key: string) => Promise<void>;
}

export type CreateEnterprisePlugin = () => EnterpriseServerPlugin | Promise<EnterpriseServerPlugin>;
