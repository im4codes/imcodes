import type { Hono } from 'hono';
import type { Env } from './env.js';
import type { Database } from './db/client.js';
import type { DbUser } from './db/queries.js';
import type { EnterpriseUserSummary } from '../../shared/enterprise-contract.js';

export type EnterpriseTeamMutationAction =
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

export type EnterpriseMutationDispatchResult =
  | { outcome: 'passthrough' }
  | { outcome: 'handled'; status: number; body: Record<string, unknown> }
  | { outcome: 'deny'; status: 403 | 409 | 503; error: string };

export interface EffectiveUserIdentityPayload {
  content: string;
  contentHash: string;
  revision: number;
  updatedAt: number;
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

export interface GlobalTaskExtraAccessEntry {
  serverId: string;
  scope: 'full' | 'sessions';
  /** Main session names allowed when scope is `'sessions'`. */
  allowedBrainSessions?: readonly string[];
  /** Extra organizational oversight is strictly read-only (`viewer`). */
  role?: 'viewer';
  groupId?: string;
  groupName?: string;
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
  pushEffectiveUserIdentityToOnlineDaemons: (db: Database, userId: string) => Promise<void>;
}

export interface EnterpriseServerPlugin {
  readonly name: string;
  readonly schemaCompat: EnterpriseSchemaCompat;
  readonly migrationsDir?: string;
  resolveLoginUser?: (db: Database, normalizedIdentifier: string) => Promise<DbUser | null>;
  getUserEnterpriseInfo?: (db: Database, userId: string) => Promise<EnterpriseUserSummary | null>;
  composeEffectiveUserIdentity?: (
    db: Database,
    userId: string,
    personalProfile: EffectiveUserIdentityPayload | null,
  ) => Promise<EffectiveUserIdentityPayload | null>;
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
  canUseExternalAuth?: (db: Database, userId: string) => Promise<boolean>;
  canUserSelfDelete?: (db: Database, userId: string) => Promise<boolean>;
  resolveEffectiveTeamMemberships?: (db: Database, userId: string) => Promise<EffectiveTeamMembership[]>;
  resolveTeamHierarchyScope?: (db: Database, teamId: string) => Promise<TeamHierarchyScope>;
  enrichTeamList?: (
    db: Database,
    userId: string,
    teams: Array<{ id: string; name: string; role: string }>,
  ) => Promise<EnrichedTeamItem[]>;
  resolveGlobalTaskExtraAccess?: (
    db: Database,
    userId: string,
    now: number,
  ) => Promise<GlobalTaskExtraAccessEntry[]>;
  registerRoutes: (app: Hono<{ Bindings: Env; Variables: any }>, deps: EnterpriseHostDeps) => void;
}

export type CreateEnterprisePlugin = () => EnterpriseServerPlugin | Promise<EnterpriseServerPlugin>;
