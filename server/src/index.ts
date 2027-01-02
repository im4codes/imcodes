import { r2RelayConfig, r2RelayOrigin, startR2RelayCleanup } from './services/r2-relay.js';
import { taskPairTitleAuthorityRoutes } from './routes/task-pair-title-authority.js';
import { TASK_PAIR_TITLE_AUTHORITY_PATH } from '../../shared/task-pair-title-access.js';
import { SERVER_HEALTH_PATH, type ServerHealthResponse } from '../../shared/daemon-upgrade.js';
import { ANDROID_RELEASE_CHANNEL_HEADER } from '../../shared/client-downloads.js';
import {
  MachineGroupInvalidationRuntime,
  machineGroupInvalidationReady,
} from './services/machine-group-invalidation.js';
import {
  isEffectiveTeamMembershipPluginActive,
  resolveEffectiveTeamMemberships,
} from './security/effective-team-membership.js';
import { daemonScopeFailure, resolveDaemonCallerAuthority } from './security/daemon-scope.js';
import {
  applyMachineGroupInvalidation,
  failClosedMachineGroupConnections,
  getMachineGroupInvalidationPodEpoch,
  mutateAndRevalidateMachineGroupAccess,
} from './ws/machine-group-revalidation.js';
import { globalTaskHub } from './services/global-task-hub.js';
import { daemonPodRebalancer } from './ws/daemon-pod-rebalance.js';
import { pushStreamHub } from './services/push-stream-hub.js';
import { globalTasksRoutes } from './routes/global-tasks.js';
import { remoteVoiceHub } from './services/remote-voice-hub.js';
import { remoteVoiceRoutes } from './routes/remote-voice.js';
import {
  REMOTE_VOICE_API_PREFIX,
  REMOTE_VOICE_WS_PATH,
  REMOTE_VOICE_WS_TICKET_TYPE,
} from '../../shared/remote-voice.js';
import {
  GLOBAL_TASK_SNAPSHOT_PATH,
  GLOBAL_TASK_WS_PATH,
  GLOBAL_TASK_WS_TICKET_TYPE,
} from '../../shared/global-task-mode.js';
import { ONLYOFFICE_DOC_WS_PATH } from '../../shared/cloud-docs.js';
import {
  consumeOnlyOfficeDocWsTicket,
  verifyLiveDocWsTicketAccess,
} from './routes/onlyoffice.js';
/**
 * IM.codes Node.js server entry point.
 * Replaces the Cloudflare Workers deployment.
 */

import {
  closeConnectionsOfInactiveUsers,
  evictStaleUserBrowserSockets,
  getAccountRevocationPodEpoch,
  publishAccountRevocationTx,
  revokeAccountEverywhere,
  revokeCompanionWsSessions,
  startAccountConnectionWatch,
} from './ws/account-watch.js';
import { startSessionIdentityNotifyListener } from './ws/session-identity-notify.js';
import { startOrgUnitsNotifyListener } from './ws/org-units-notify.js';
import { startOrgDispatchesNotifyListener } from './ws/org-dispatches-notify.js';
import { startImportantMemoriesNotifyListener } from './ws/important-memories-notify.js';
import { startKnowledgeMountsNotifyListener } from './ws/knowledge-mounts-notify.js';
import {
  COMPANION_REVOKED_WS_REASON,
  parseCompanionTicketClaims,
  verifyCompanionAuthorization,
  type CompanionCredentialRecord,
} from './security/companion-ws.js';
import { ACCOUNT_WS_CLOSE_CODE } from '../../shared/user-status.js';
import { AUTH_ERROR_CODES } from '../../shared/auth-error-codes.js';
import { serve } from '@hono/node-server';
import { getConnInfo } from '@hono/node-server/conninfo';
import { Hono, type Context } from 'hono';
import { WebSocketServer } from 'ws';
import proxyAddr from 'proxy-addr';
import cron from 'node-cron';
import { join, dirname, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { stat, readFile } from 'node:fs/promises';
import { createReadStream } from 'node:fs';
import { Readable } from 'node:stream';
import { createHash } from 'node:crypto';
import { promisify } from 'node:util';
import { gzip as gzipCallback } from 'node:zlib';

const gzipAsync = promisify(gzipCallback);
import { STATUS_CODES, type IncomingMessage } from 'node:http';

import { createConfiguredSshAliasResolver, loadEnv, isAutoMigrateEnabled, isEmailAuthEnabled, type Env, type EnvConfig } from './env.js';
import { createDatabase, type Database } from './db/client.js';
import {
  disableUserEndingSessions,
  disableUserEndingSessionsTx,
  flushAllSessionTextTailCacheWrites,
  getSetting,
  getUserById,
  getUserByUsername,
} from './db/queries.js';
import { dedupeMigrationDirs, runMigrations, verifyMigrationsUpToDate } from './db/migrate.js';
import { migratePlaintextAliasesToEncrypted } from './db/alias-queries.js';
import { randomHex, hashPassword, verifyPassword, encryptSecret, decryptSecret } from './security/crypto.js';
import { validatePasswordComplexity } from '../../shared/password-rules.js';
import { checkAuthLockout, recordAuthFailure } from './security/lockout.js';
import { cleanupAuditLog } from './security/audit.js';
import {
  MACHINE_EXEC_AUDIT_SHUTDOWN_TIMEOUT_MS,
  shutdownMachineExecAuditAndDatabase,
} from './security/machine-exec-audit.js';
import { getEmailConfigStatus, sendEmail } from './services/email.js';
import {
  authRoutes,
  initializeAuthNonceCleanup,
  issueUserAuthSession,
  logAuthAudit,
  mapPgUniqueConstraintError,
  resolveAccountAuth,
} from './routes/auth.js';
import { githubAuthRoutes } from './routes/github-auth.js';
import { googleAuthRoutes } from './routes/google-auth.js';
import { adminRoutes } from './routes/admin.js';
import { bindRoutes } from './routes/bind.js';
import { BIND_ROUTE_PREFIX } from '../../shared/api-key-bind.js';
import { downloadsRoutes } from './routes/downloads.js';
import { enrollRoutes, runEnrollmentRetention } from './routes/enroll.js';
import { qrAuthRoutes } from './routes/qr-auth.js';
import { cleanupExpiredAnonymousServers } from './services/anonymous-enroll.js';
import { controlledNodeInstallCommandRoutes } from './routes/controlled-node-install.js';
import { CONTROLLED_NODE_INSTALL_COMMAND_PATH } from './services/controlled-node-install-command.js';
import { REMOTE_EXEC_MAX_TIMEOUT_MS } from '../../shared/remote-exec.js';
import { COMPUTER_USE_SHELL_SESSION1_MAX_TIMEOUT_MS } from '../../shared/computer-use.js';
import { machinesRoutes } from './routes/machines.js';
import { machineExecRoutes } from './routes/machine-exec.js';
import { machineComputerUseRoutes } from './routes/machine-computer-use.js';
import { liveControlRoutes } from './routes/live-control.js';
import { LIVE_CONTROL_API_PATH } from '../../shared/live-control.js';
import { LIVE_CONTROL_P2P_SIGNALING_PATH } from '../../shared/live-control-p2p.js';
import { handleLiveControlP2pWsUpgrade } from './ws/live-control-p2p-router.js';
import { kvmRoutes } from './routes/kvm.js';
import { portForwardRoutes } from './routes/port-forward.js';
import { defaultPortForwardRouter } from './ws/port-forward-router.js';
import { PostgresPortForwardClusterStore } from './ws/port-forward-cluster.js';
import { PORT_FORWARD_API_PATH } from '../../shared/port-forward.js';
import { serverRoutes } from './routes/server.js';
import { webhookRoutes } from './routes/webhook.js';
import { channelPluginRoutes, channelDaemonRoutes } from './channels/routes.js';
import { channelWebhookRoutes } from './channels/webhook.js';
import { loadExternalChannelPlugins } from './channels/loader.js';
import { startChannelClusterListener } from './channels/cluster.js';
import { startChannelCleanupTimer } from './channels/db.js';
import { CHANNEL_PLUGINS_API_PATH } from '../../shared/channel-plugins.js';
import { automationWebhookApiRoutes } from './routes/automation-webhooks.js';
import { AUTOMATION_WEBHOOK_API_PATH } from '../../shared/automation-webhooks.js';
import { outboundRoutes } from './routes/outbound.js';
import { botRoutes } from './routes/bot.js';
import { teamRoutes } from './routes/team.js';
import { sharedContextRoutes } from './routes/shared-context.js';
import { cronApiRoutes, cronManagedApiRoutes, cronManagedRestrictedApiRoutes, cronRestrictedApiRoutes } from './routes/cron-api.js';
import { CRON_MANAGED_ROUTE_SEGMENT, CRON_RESTRICTED_MANAGED_ROUTE_SEGMENT } from '../../shared/cron-types.js';
import { pushRoutes } from './routes/push.js';
import { mobileAssistantRoutes } from './routes/mobile-assistant.js';
import { startMobileAssistantCluster, stopMobileAssistantCluster } from './services/mobile-assistant-hub.js';
import { MOBILE_ASSISTANT_API_PREFIX } from '../../shared/mobile-assistant.js';
import { quickDataRoutes } from './routes/quick-data.js';
import { watchRoutes } from './routes/watch.js';
import { messagePinRoutes } from './routes/message-pins.js';
import { deliverablesRoutes } from './routes/deliverables.js';
import { recentTopicsRoutes } from './routes/recent-topics.js';
import { createWorkReportsRoutes } from './routes/work-reports.js';
import { workPlansRoutes } from './routes/work-plans.js';
import { capabilityRoutes } from './routes/capabilities.js';
import { memoryRoutes } from './routes/memory.js';
import { mcpExtensionsRoutes } from './routes/mcp-extensions.js';
import { agentSkillsRoutes } from './routes/agent-skills.js';
import { agentMcpRoutes } from './routes/agent-mcp.js';
import { sessionMgmtRoutes } from './routes/session-mgmt.js';
import { subSessionRoutes } from './routes/sub-sessions.js';
import { discussionRoutes } from './routes/discussions.js';
import { taskPairsRoutes } from './routes/task-pairs.js';
import { tabSharingRoutes } from './routes/tab-sharing.js';
import { onlyofficeRoutes } from './routes/onlyoffice.js';
import { collabRoutes } from './routes/collab.js';
import { COLLAB_API_PATH } from '../../shared/cross-server-collab.js';
import { quickCollabRoutes, startQuickCollabFanInSweeper } from './routes/quick-collab.js';
import { ADVISORY_COUNCIL_API_PATH } from '../../shared/advisory-council.js';
import { advisoryCouncilRoutes } from './routes/advisory-council.js';
import {
  quickCollabVoteRoutes,
  startCouncilVoteTimeoutSweeper,
  stopCouncilVoteTimeoutSweeper,
} from './routes/quick-collab-votes.js';
import { quickCollabApprovalRoutes } from './routes/quick-collab-approvals.js';
import { QUICK_COLLAB_API_PATH } from '../../shared/quick-collab-agents.js';
import { QUICK_COLLAB_VOTE_API_PATH } from '../../shared/quick-collab-votes.js';
import { QUICK_COLLAB_ADD_APPROVAL_API_PATH } from '../../shared/quick-collab-approvals.js';
import { createCloudDocsRoutes, registerCloudDocSummaryRuntimeDeps } from './routes/cloud-docs.js';
import { createWopiRoutes } from './routes/wopi.js';
import { createCollaboraBrowserProxyRoutes } from './routes/collabora-proxy.js';
import {
  LocalCloudDocStorage,
  resolveCloudDocsStorageDir,
  type CloudDocStorage,
} from './storage/cloud-doc-storage.js';
import { createBlobStorageFromEnv, type BlobStorageService } from './storage/blob-storage.js';
import { registerMobileAssistantSmsBlobStorage } from './services/mobile-assistant-sms-attachments.js';
import { documentSharingRoutes } from './routes/document-sharing.js';
import { preferencesRoutes } from './routes/preferences.js';
import { ttsRoutes } from './routes/tts.js';
import { voiceHotwordsRoutes } from './routes/voice-hotwords.js';
import { localPreviewBookmarksRoutes } from './routes/local-preview-bookmarks.js';
import { LOCAL_PREVIEW_BOOKMARKS_API_PATH } from '../../shared/local-preview-bookmarks.js';
import { miniAppsRoutes } from './routes/mini-apps.js';
import { MINI_APPS_API_PATH } from '../../shared/mini-apps.js';
import { aliasRoutes } from './routes/aliases.js';
import { APP_CSP_DIRECTIVES, APP_PERMISSIONS_POLICY, buildAppContentSecurityPolicy } from '../../shared/app-content-security-policy.js';
import { OFFICE_ENGINE_DEFAULTS, resolveCollaboraExternalCspOrigin, resolveOfficeEngine } from '../../shared/office-engine.js';
import { ALIAS_API_PATH } from '../../shared/alias-types.js';
import { TTS_API_BASE } from '../../shared/tts-config.js';
import { VOICE_HOTWORDS_API_PATH } from '../../shared/voice-hotwords.js';
import { sessionIdentityRoutes } from './routes/session-identities.js';
import { SESSION_IDENTITY_API_PATH } from '../../shared/session-identity.js';
import { orgUnitsRoutes } from './routes/org-units.js';
import { orgDispatchesRoutes } from './routes/org-dispatches.js';
import { importantMemoriesRoutes } from './routes/important-memories.js';
import { importantMemoryCompactionRoutes } from './routes/important-memory-compaction.js';
import { knowledgeMountsRoutes } from './routes/knowledge-mounts.js';
import { KNOWLEDGE_MOUNT_API_PATH } from '../../shared/knowledge-mounts.js';
import { ORG_UNIT_API_PATH } from '../../shared/org-units.js';
import { ORG_DISPATCH_API_PATH } from '../../shared/org-dispatches.js';
import { IMPORTANT_MEMORY_API_PATH } from '../../shared/important-memory.js';
import { verificationMachineRoutes } from './routes/verification-machines.js';
import { VERIFICATION_MACHINE_API_PATH } from '../../shared/verification-machine.js';
import { CLIENT_CAPABILITIES_HEADER, CLIENT_TIMEZONE_HEADER, DEVICE_TIMEZONE_HEADER, EXPECTED_USER_ID_HEADER, SERVER_ID_HEADER } from '../../shared/http-header-names.js';
import { tokenUsageRoutes } from './routes/token-usage.js';
import { embeddingRoutes } from './routes/embedding.js';
import { shutdownEmbeddingPool } from './util/embedding-pool.js';
import { fileTransferRoutes } from './routes/file-transfer.js';
import { passkeyRoutes } from './routes/passkey-auth.js';
import { remoteDesktopAccountAuthRoutes } from './routes/remote-desktop-account-auth.js';
import { remoteDesktopShellLaunchContextRoutes } from './routes/remote-desktop-shell-launch-context.js';
import { setRemoteDesktopShellLaunchContextDispatcher } from './services/remote-desktop-shell-launch-context.js';
import { remoteDesktopGuestAccessRoutes } from './routes/remote-desktop-guest-access.js';
import {
  createRemoteDesktopUnattendedPasswordPublicRoutes,
  remoteDesktopUnattendedPasswordRoutes,
} from './routes/remote-desktop-unattended-password.js';
import { remoteDesktopWallRoutes } from './routes/remote-desktop-wall.js';
import { localTcpTunnelRoutes, handleTcpTunnelWsUpgrade } from './routes/local-tcp-tunnel.js';
import { COOKIE_SESSION } from '../../shared/cookie-names.js';
import { healthCheckCron } from './cron/health-check.js';
import { createCloudDocSearchRoutes } from './routes/cloud-doc-search.js';
import { registerCloudDocVectorStorage } from './cloud-docs/vector-index.js';
import { jobDispatchCron } from './cron/job-dispatch.js';
import { memoryPruningCron } from './cron/memory-pruning.js';
import {
  expireCapabilityPendingActivations,
  sweepExpiredCapabilityHistory,
  sweepExpiredCapabilityPreActivationOperations,
} from './db/capabilities.js';
import { SERVER_WS_MAX_PAYLOAD_BYTES, WsBridge } from './ws/bridge.js';
import {
  REMOTE_DESKTOP_SERVER_ID_QUERY,
  REMOTE_DESKTOP_SIGNALING_PATH,
} from '../../shared/remote-desktop.js';
import {
  SHARE_REASONS,
  parseShareWsTicketClaims,
  resolveShareCoverageFromDb,
} from './ws/share-policy.js';
import { MemoryRateLimiter } from './ws/rate-limiter.js';
import { rateLimiter } from './security/lockout.js';
import { csrfMiddleware } from './security/csrf.js';
import { cors } from 'hono/cors';
import { verifyJwt } from './security/crypto.js';
import { evaluateUserAccess, loadUserAccess, nextSessionValidAfter } from './security/user-status.js';
import {
  requireAuth,
  resolveAuth,
  resolveAuthCached,
  resolveServerWebSocketAccess,
  isAllowedDocCollaboratorRoute,
  DOC_COLLABORATOR_SCOPE_REFUSAL,
  getCookieFromHeader,
} from './security/authorization.js';
import logger from './util/logger.js';
import { getPodIdentity } from './util/pod-identity.js';
import { REMOTE_DESKTOP_APP_MANIFEST_MIME, isRemoteDesktopAppAssetPath } from '../../shared/remote-desktop-app.js';
import { RemoteDesktopGuestDueWorker } from './services/remote-desktop-guest-due-worker.js';
import {
  PostgresRemoteDesktopGuestOutboxDeliveryAdapter,
  PostgresRemoteDesktopGuestOutboxListener,
  RemoteDesktopGuestBackgroundRuntime,
  RemoteDesktopGuestOutboxWorker,
  reconcileRemoteDesktopEndpointOnReconnect,
} from './services/remote-desktop-guest-outbox-worker.js';
import { RemoteDesktopManagementPrivacyWorker } from './services/remote-desktop-management-privacy-worker.js';
import {
  setRemoteDesktopManagementPrivacyDispatcher,
  setRemoteDesktopPendingRouteCancellationDispatcher,
} from './services/remote-desktop-management-privacy.js';
import {
  createLazyPostgresUnattendedPasswordProofService,
  selectUnattendedPasswordServerSecret,
  type RemoteDesktopUnattendedPasswordProofService,
} from './services/remote-desktop-unattended-password.js';
import { createPostgresRemoteDesktopEndpointEligibility } from './services/remote-desktop-host-identity.js';
import { isAccountSessionJwt } from './security/account-session-jwt.js';
import { logAudit } from './security/audit.js';
import { pauseRevokedSharedCronJobs } from './security/server-share-boundary.js';
import { revokeAllGuestLinksForOwnerTx } from './services/remote-desktop-guest-links.js';
import {
  assertEnterpriseSchemaGuardInTx,
  checkEnterpriseSchemaAtStartup,
  getClusterPubSubBus,
  getLoadedEnterpriseServerPlugin,
  isEnterpriseDrainRequested,
  isEnterpriseSchemaGuardHttpError,
  loadEnterpriseServerPlugin,
  withEnterpriseGuardedTransaction,
} from './enterprise-host.js';
import { resolveClusterPubSubBusForStartup } from './ws/pg-cluster-pubsub-bus.js';
import type { EnterpriseHostDeps, EnterpriseWsUpgradeContext } from './enterprise-contract.js';
import { parseAndNormalizeCanonicalRepoId } from '../../shared/canonical-repo.js';
import { isRemoteControlActiveForUser } from './security/remote-control-lock.js';

export function buildEnterpriseHostDeps(options: {
  env?: Partial<EnvConfig>;
  blobStorage?: BlobStorageService;
  hub?: typeof globalTaskHub;
} = {}): EnterpriseHostDeps {
  const effectiveEnv: Partial<EnvConfig> = options.env ?? process.env;
  const blobStorage = options.blobStorage ?? createBlobStorageFromEnv(effectiveEnv);
  const activeHub = options.hub ?? globalTaskHub;
  return {
    requireAuth,
    requireUserStatusChecks: {
      disableUserEndingSessions,
      disableUserEndingSessionsTx,
      closeConnectionsOfInactiveUsers,
      evictStaleUserBrowserSockets,
      nextSessionValidAfter,
    },
    assertEnterpriseSchemaGuardInTx,
    hashPassword,
    randomHex,
    logAudit,
    mutateAndRevalidateMachineGroupAccess,
    pauseRevokedSharedCronJobs,
    revokeAllGuestLinksForOwnerTx,
    publishAccountRevocationTx,
  revokeAccountEverywhere,
    revokeCompanionWsSessions: (db, opts) => revokeCompanionWsSessions(db, opts),
    pushEffectiveUserIdentityToOnlineDaemons: (db, userId) =>
      WsBridge.pushEffectiveUserIdentityToOnlineDaemons(db, userId),
    pushSharedContextRuntimeConfigToUserDaemons: async (db, userId) => {
      const { publishLatestSharedContextRuntimeConfigForUser } = await import('./routes/server.js');
      await publishLatestSharedContextRuntimeConfigForUser(db, userId);
    },
    syncServerCliControlPolicyLive: async (db, serverId) => {
      const { syncServerCliControlPolicyLive } = await import('./routes/server.js');
      await syncServerCliControlPolicyLive(db, serverId);
    },
    syncTeamMachineGroupsCliControlPolicyLive: async (db, teamId) => {
      const { syncTeamMachineGroupsCliControlPolicyLive } = await import('./routes/server.js');
      await syncTeamMachineGroupsCliControlPolicyLive(db, teamId);
    },
    resolveDaemonCallerAuthority,
    daemonScopeFailure,
    resolveEffectiveTeamMemberships,
    broadcastToUserDaemons: (userId, event, data) =>
      WsBridge.broadcastToUserDaemons(userId, event, data),
    blobStorage,
    encryptSecret: (plaintext, aad) =>
      encryptSecret(plaintext, effectiveEnv.BOT_ENCRYPTION_KEY ?? process.env.BOT_ENCRYPTION_KEY ?? '', aad),
    decryptSecret: (encoded, aad) =>
      decryptSecret(encoded, effectiveEnv.BOT_ENCRYPTION_KEY ?? process.env.BOT_ENCRYPTION_KEY ?? '', aad),
    notifyCloudDocAccessChanged: (db, docIds) =>
      activeHub.notifyCloudDocAccessChanged(db, docIds),
    notifyGlobalTaskAccessChanged: (db, scope) =>
      activeHub.notifyAccessChanged(db, scope ?? {}),
    deliverEnterpriseDelegationToDaemon: (db, params) =>
      WsBridge.deliverEnterpriseDelegationToDaemon(db, params),
    normalizeCanonicalRepoId: parseAndNormalizeCanonicalRepoId,
    sendEmail,
    getEmailConfigStatus,
    isEmailAuthEnabled,
    issueUserAuthSession,
    resolveAccountAuth,
    checkAuthLockout,
    recordAuthFailure,
    logAuthAudit,
    verifyPassword,
    validatePasswordComplexity,
    getSetting,
    getUserByUsername,
    getUserById,
    withEnterpriseGuardedTransaction,
    isEnterpriseSchemaGuardHttpError,
    mapPgUniqueConstraintError,
    nextSessionValidAfter,
    updateActiveRemoteDesktopIceServers: (params) =>
      WsBridge.updateActiveRemoteDesktopIceServers(params),
    hasActiveRemoteDesktopForUser: async (userId) => {
      if (WsBridge.hasActiveRemoteDesktopForUser(userId)) return true;
      const db = (effectiveEnv as { DB?: Database }).DB;
      if (!db) return false;
      return isRemoteControlActiveForUser(db, userId);
    },
  };
}

const __dirname = dirname(fileURLToPath(import.meta.url));
// Docker: /app/dist/index.js → /app/web/dist
// Dev:    server/dist/index.js → web/dist (two levels up from server/dist)
const WEB_DIST = process.env.WEB_DIST_PATH ?? join(__dirname, '..', '..', 'web', 'dist');
const LANDING_DIST = process.env.LANDING_DIST_PATH ?? join(__dirname, '..', '..', 'landing');
const UPDATES_DIST = process.env.UPDATES_DIST_PATH ?? join(__dirname, '..', '..', 'updates');

// ── Daemon connection protection ──────────────────────────────────────────────
const daemonConnectLimiter = new MemoryRateLimiter();
const remoteDesktopGuestConnectLimiter = new MemoryRateLimiter();
let unauthenticatedDaemonCount = 0;
const MAX_UNAUTH_CONNECTIONS = 1000;

// ── Static asset cache & path safety ──────────────────────────────────────────

export const DEFAULT_STATIC_CACHE_MAX_ENTRIES = 512;
export const DEFAULT_STATIC_CACHE_MAX_BYTES = 64 * 1024 * 1024; // 64 MiB
export const MAX_CACHEABLE_ASSET_BYTES = 8 * 1024 * 1024; // 8 MiB
export const MIN_GZIP_BYTES = 1024;
export const MAX_GZIP_BYTES = 4 * 1024 * 1024; // 4 MiB

const STATIC_MIME_TYPES: Record<string, string> = {
  html: 'text/html',
  js: 'application/javascript',
  css: 'text/css',
  png: 'image/png',
  jpg: 'image/jpeg',
  gif: 'image/gif',
  webp: 'image/webp',
  mp4: 'video/mp4',
  svg: 'image/svg+xml',
  woff2: 'font/woff2',
  ico: 'image/x-icon',
  json: 'application/json',
  webmanifest: REMOTE_DESKTOP_APP_MANIFEST_MIME,
  // Install scripts served raw so `irm`/`curl` pipe clean UTF-8 text.
  ps1: 'text/plain; charset=utf-8',
  sh: 'text/plain; charset=utf-8',
  txt: 'text/plain; charset=utf-8',
};

const COMPRESSIBLE_EXTENSIONS = new Set([
  'html',
  'js',
  'css',
  'svg',
  'json',
  'webmanifest',
  'ps1',
  'sh',
  'txt',
]);

export interface StaticCacheEntry {
  body: Buffer;
  gzip: Buffer | null;
  etag: string;
  gzipEtag: string;
  mtimeNs: bigint;
  size: bigint;
  memBytes: number;
}

export type StaticLookupResult =
  | { kind: 'cached'; entry: StaticCacheEntry }
  | { kind: 'stream'; size: bigint; etag: string; lastModified: string };

export interface StaticStatResult {
  isFile(): boolean;
  size: bigint;
  mtimeNs: bigint;
  mtime: Date;
}

export interface StaticAssetCacheOptions {
  maxEntries?: number;
  maxTotalBytes?: number;
  maxCacheableFileBytes?: number;
  minGzipBytes?: number;
  maxGzipBytes?: number;
  /** Optional filesystem seam for deterministic concurrency tests. */
  fs?: {
    stat?: (filePath: string) => Promise<StaticStatResult>;
    readFile?: (filePath: string) => Promise<Buffer>;
  };
}

/**
 * Resolve a URL pathname safely inside `rootDir`, returning `null` for malformed
 * encodings, NUL bytes, backslashes, `..` segments, or paths escaping `rootDir`.
 */
/**
 * Extract the unnormalized pathname from Node's raw `incoming.url` without passing it through
 * WHATWG `new URL()`, which would silently fold dot segments (`..`) before traversal checks.
 */
function extractRawRequestPathname(rawUrl: string | undefined | null): string | null {
  if (!rawUrl) return null;
  const noQuery = rawUrl.split(/[?#]/, 1)[0] ?? '';
  if (!noQuery) return null;
  if (/^https?:\/\//i.test(noQuery)) {
    const slashIdx = noQuery.indexOf('/', noQuery.indexOf('://') + 3);
    return slashIdx === -1 ? '/' : noQuery.slice(slashIdx);
  }
  return noQuery;
}

function escapeHtmlAttr(value: string): string {
  return value.replace(/[&"<>]/g, (ch) => {
    switch (ch) {
      case '&': return '&amp;';
      case '"': return '&quot;';
      case '<': return '&lt;';
      case '>': return '&gt;';
      default: return ch;
    }
  });
}

function injectBaseHrefIfMissing(htmlText: string, baseHref: string): string {
  if (/<base\b/i.test(htmlText)) return htmlText;
  const tag = `<base href="${escapeHtmlAttr(baseHref)}">`;
  if (/<head\b[^>]*>/i.test(htmlText)) {
    return htmlText.replace(/<head\b[^>]*>/i, (m) => `${m}\n${tag}`);
  }
  return `${tag}\n${htmlText}`;
}

export function resolveSafeAssetPath(rootDir: string, reqPath: string): string | null {
  let decoded: string;
  try {
    decoded = decodeURIComponent(reqPath);
  } catch {
    return null;
  }
  if (decoded.includes('\0') || decoded.includes('\\')) return null;
  const segments = decoded.split('/');
  if (segments.some((seg) => seg === '..')) return null;

  const resolvedRoot = resolve(rootDir);
  const relative = decoded.replace(/^\/+/, '');
  const target = resolve(resolvedRoot, relative || 'index.html');
  if (target !== resolvedRoot && !target.startsWith(resolvedRoot + sep)) return null;
  return target;
}

function getFileExtension(filePath: string): string {
  const lastSlash = filePath.lastIndexOf('/');
  const dot = filePath.lastIndexOf('.');
  return dot > lastSlash ? filePath.slice(dot + 1) : '';
}

function acceptsGzip(header: string | undefined): boolean {
  if (!header) return false;
  for (const part of header.split(',')) {
    const [rawCoding, ...params] = part.trim().toLowerCase().split(';');
    if (rawCoding?.trim() !== 'gzip') continue;
    let q = 1;
    for (const p of params) {
      const trimmed = p.trim();
      if (trimmed.startsWith('q=')) {
        const parsed = Number.parseFloat(trimmed.slice(2));
        if (!Number.isNaN(parsed)) q = parsed;
      }
    }
    if (q > 0) return true;
  }
  return false;
}

function stripWeakPrefix(etag: string): string {
  const trimmed = etag.trim();
  return trimmed.startsWith('W/') ? trimmed.slice(2).trim() : trimmed;
}

function isIfNoneMatchHit(header: string | undefined, ...candidateEtags: string[]): boolean {
  if (!header) return false;
  const trimmed = header.trim();
  if (!trimmed) return false;
  if (trimmed === '*') return true;
  const candidates = new Set(candidateEtags.map(stripWeakPrefix));
  for (const part of trimmed.split(',')) {
    const tag = stripWeakPrefix(part);
    if (tag && candidates.has(tag)) return true;
  }
  return false;
}

function toBodyBytes(buf: Buffer): Uint8Array<ArrayBuffer> {
  return new Uint8Array(buf.buffer as ArrayBuffer, buf.byteOffset, buf.byteLength);
}

/**
 * Bounded LRU in-memory static file cache with precomputed ETag + gzip buffers
 * and `stat` mtime/size revalidation for mutable entry files.
 */
export class StaticAssetCache {
  private readonly entries = new Map<string, StaticCacheEntry>();
  private totalBytes = 0;
  readonly maxEntries: number;
  readonly maxTotalBytes: number;
  readonly maxCacheableFileBytes: number;
  readonly minGzipBytes: number;
  readonly maxGzipBytes: number;
  private readonly statFn: (filePath: string) => Promise<StaticStatResult>;
  private readonly readFileFn: (filePath: string) => Promise<Buffer>;

  constructor(options: StaticAssetCacheOptions = {}) {
    this.maxEntries = Math.max(1, options.maxEntries ?? DEFAULT_STATIC_CACHE_MAX_ENTRIES);
    this.maxTotalBytes = Math.max(1, options.maxTotalBytes ?? DEFAULT_STATIC_CACHE_MAX_BYTES);
    this.maxCacheableFileBytes = Math.max(1, options.maxCacheableFileBytes ?? MAX_CACHEABLE_ASSET_BYTES);
    this.minGzipBytes = Math.max(0, options.minGzipBytes ?? MIN_GZIP_BYTES);
    this.maxGzipBytes = Math.max(this.minGzipBytes, options.maxGzipBytes ?? MAX_GZIP_BYTES);
    this.statFn = options.fs?.stat ?? ((p) => stat(p, { bigint: true }));
    this.readFileFn = options.fs?.readFile ?? ((p) => readFile(p));
  }

  get size(): number {
    return this.entries.size;
  }

  get byteSize(): number {
    return this.totalBytes;
  }

  has(filePath: string): boolean {
    return this.entries.has(filePath);
  }

  /** Exact byte sum computed directly from retained Map entries (invariant: === byteSize <= maxTotalBytes). */
  retainedByteSum(): number {
    let sum = 0;
    for (const entry of this.entries.values()) {
      sum += entry.memBytes;
    }
    return sum;
  }

  delete(filePath: string): boolean {
    const existing = this.entries.get(filePath);
    if (!existing) return false;
    this.entries.delete(filePath);
    this.totalBytes -= existing.memBytes;
    return true;
  }

  clear(): void {
    this.entries.clear();
    this.totalBytes = 0;
  }

  private touchIfCurrent(filePath: string, expected: StaticCacheEntry): boolean {
    // Only refresh LRU position if `expected` is still the live entry for `filePath`;
    // never resurrect an entry that was evicted or replaced during an async `await`.
    if (this.entries.get(filePath) !== expected) return false;
    this.entries.delete(filePath);
    this.entries.set(filePath, expected);
    return true;
  }

  private set(filePath: string, entry: StaticCacheEntry): void {
    const current = this.entries.get(filePath);
    if (current && current.mtimeNs > entry.mtimeNs) {
      // Do not overwrite a newer concurrently populated entry with an older read.
      return;
    }
    this.delete(filePath);
    if (entry.memBytes > this.maxTotalBytes) return;
    while (
      this.entries.size > 0
      && (this.entries.size >= this.maxEntries || this.totalBytes + entry.memBytes > this.maxTotalBytes)
    ) {
      const oldestKey = this.entries.keys().next().value;
      if (oldestKey === undefined) break;
      this.delete(oldestKey);
    }
    this.entries.set(filePath, entry);
    this.totalBytes += entry.memBytes;
  }

  async resolve(filePath: string, opts: { immutable: boolean }): Promise<StaticLookupResult | null> {
    const cached = this.entries.get(filePath);
    if (opts.immutable && cached) {
      this.touchIfCurrent(filePath, cached);
      return { kind: 'cached', entry: cached };
    }

    let s: StaticStatResult;
    try {
      const rawStat = await this.statFn(filePath);
      if (!rawStat.isFile()) {
        if (!cached || this.entries.get(filePath) === cached) {
          this.delete(filePath);
        }
        return null;
      }
      s = rawStat;
    } catch {
      if (!cached || this.entries.get(filePath) === cached) {
        this.delete(filePath);
      }
      return null;
    }

    if (cached && cached.mtimeNs === s.mtimeNs && cached.size === s.size) {
      this.touchIfCurrent(filePath, cached);
      return { kind: 'cached', entry: cached };
    }

    // Re-check whether a concurrent request already loaded the exact same disk version while we waited on `stat`.
    const afterStat = this.entries.get(filePath);
    if (afterStat && afterStat !== cached && afterStat.mtimeNs === s.mtimeNs && afterStat.size === s.size) {
      this.touchIfCurrent(filePath, afterStat);
      return { kind: 'cached', entry: afterStat };
    }

    if (s.size > BigInt(this.maxCacheableFileBytes)) {
      this.delete(filePath);
      return {
        kind: 'stream',
        size: s.size,
        etag: `"${s.size.toString(16)}-${s.mtimeNs.toString(16)}"`,
        lastModified: s.mtime.toUTCString(),
      };
    }

    let body: Buffer;
    try {
      body = await this.readFileFn(filePath);
    } catch {
      if (!afterStat || this.entries.get(filePath) === afterStat) {
        this.delete(filePath);
      }
      return null;
    }

    const digest = createHash('sha256').update(body).digest('base64url').slice(0, 22);
    const etag = `"${digest}"`;
    const gzipEtag = `W/"${digest}"`;
    const ext = getFileExtension(filePath);
    let gzip: Buffer | null = null;
    if (
      COMPRESSIBLE_EXTENSIONS.has(ext)
      && body.byteLength >= this.minGzipBytes
      && body.byteLength <= this.maxGzipBytes
    ) {
      const compressed = await gzipAsync(body);
      if (compressed.byteLength < body.byteLength) {
        gzip = compressed;
      }
    }

    const entry: StaticCacheEntry = {
      body,
      gzip,
      etag,
      gzipEtag,
      mtimeNs: s.mtimeNs,
      size: s.size,
      memBytes: body.byteLength + (gzip?.byteLength ?? 0),
    };
    this.set(filePath, entry);
    return { kind: 'cached', entry };
  }
}

type ParsedByteRange =
  | { kind: 'none' }
  | { kind: 'unsatisfiable' }
  | { kind: 'range'; start: number; end: number };

/**
 * Parse a single HTTP byte-range header (RFC 9110 §14.1.2).
 * - Unknown units or multi-range (comma-separated) return `kind: 'none'` so the
 *   caller declines partial content and responds with full `200 OK`.
 * - Malformed `bytes=...` syntax, zero-length files, `bytes=-0`, `start >= size`,
 *   or `start > end` return `kind: 'unsatisfiable'` (`416`).
 */
export function parseSingleByteRange(rangeHeader: string | undefined, totalSize: number): ParsedByteRange {
  if (!rangeHeader) return { kind: 'none' };
  const trimmed = rangeHeader.trim();
  if (!/^bytes=/i.test(trimmed)) return { kind: 'none' };
  const spec = trimmed.slice(6).trim();
  if (spec.includes(',')) return { kind: 'none' };
  const match = spec.match(/^(\d*)-(\d*)$/);
  if (!match) return { kind: 'unsatisfiable' };
  const [, rawStart, rawEnd] = match;
  if (!rawStart && !rawEnd) return { kind: 'unsatisfiable' };
  if (totalSize <= 0) return { kind: 'unsatisfiable' };

  if (!rawStart) {
    const suffix = Number(rawEnd);
    if (!Number.isSafeInteger(suffix) || suffix <= 0) return { kind: 'unsatisfiable' };
    const start = Math.max(0, totalSize - suffix);
    return { kind: 'range', start, end: totalSize - 1 };
  }

  const start = Number(rawStart);
  if (!Number.isSafeInteger(start) || start < 0 || start >= totalSize) {
    return { kind: 'unsatisfiable' };
  }
  if (!rawEnd) {
    return { kind: 'range', start, end: totalSize - 1 };
  }
  const parsedEnd = Number(rawEnd);
  if (!Number.isSafeInteger(parsedEnd) || parsedEnd < start) {
    return { kind: 'unsatisfiable' };
  }
  return { kind: 'range', start, end: Math.min(parsedEnd, totalSize - 1) };
}

async function serveStaticFromCache(
  c: Context<{ Bindings: Env }>,
  cache: StaticAssetCache,
  filePath: string,
  options: {
    immutable: boolean;
    extraHeaders?: Record<string, string>;
    cacheControlOverride?: string;
  },
): Promise<Response | null> {
  const lookup = await cache.resolve(filePath, { immutable: options.immutable });
  if (!lookup) return null;

  const ext = getFileExtension(filePath);
  const contentType = STATIC_MIME_TYPES[ext] ?? 'application/octet-stream';
  const cacheControl = options.cacheControlOverride
    ?? (options.immutable ? 'public, max-age=31536000, immutable' : 'no-cache');

  const headers: Record<string, string> = {
    'Content-Type': contentType,
    'Cache-Control': cacheControl,
    'Accept-Ranges': 'bytes',
  };
  if (options.extraHeaders) {
    Object.assign(headers, options.extraHeaders);
  }

  const rangeHeader = c.req.header('range');

  if (lookup.kind === 'stream') {
    headers['ETag'] = lookup.etag;
    headers['Last-Modified'] = lookup.lastModified;
    if (isIfNoneMatchHit(c.req.header('if-none-match'), lookup.etag)) {
      return new Response(null, { status: 304, headers });
    }
    const totalSize = Number(lookup.size);
    const range = parseSingleByteRange(rangeHeader, totalSize);
    if (range.kind === 'unsatisfiable') {
      headers['Content-Range'] = `bytes */${totalSize}`;
      return new Response(null, { status: 416, headers });
    }
    if (range.kind === 'range') {
      headers['Content-Range'] = `bytes ${range.start}-${range.end}/${totalSize}`;
      headers['Content-Length'] = String(range.end - range.start + 1);
      const stream = Readable.toWeb(
        createReadStream(filePath, { start: range.start, end: range.end }),
      ) as unknown as ReadableStream<Uint8Array>;
      return new Response(stream, { status: 206, headers });
    }
    headers['Content-Length'] = lookup.size.toString();
    const stream = Readable.toWeb(createReadStream(filePath)) as unknown as ReadableStream<Uint8Array>;
    return new Response(stream, { status: 200, headers });
  }

  const { entry } = lookup;
  const totalSize = entry.body.byteLength;
  const range = parseSingleByteRange(rangeHeader, totalSize);
  const useGzip =
    range.kind === 'none'
    && entry.gzip !== null
    && acceptsGzip(c.req.header('accept-encoding'));
  const etag = useGzip ? entry.gzipEtag : entry.etag;
  headers['ETag'] = etag;
  if (entry.gzip !== null) {
    headers['Vary'] = 'Accept-Encoding';
  }

  if (isIfNoneMatchHit(c.req.header('if-none-match'), entry.etag, entry.gzipEtag)) {
    return new Response(null, { status: 304, headers });
  }

  if (range.kind === 'unsatisfiable') {
    headers['Content-Range'] = `bytes */${totalSize}`;
    return new Response(null, { status: 416, headers });
  }
  if (range.kind === 'range') {
    const slice = entry.body.subarray(range.start, range.end + 1);
    headers['Content-Range'] = `bytes ${range.start}-${range.end}/${totalSize}`;
    headers['Content-Length'] = String(slice.byteLength);
    return new Response(toBodyBytes(slice), { status: 206, headers });
  }

  if (useGzip && entry.gzip) {
    headers['Content-Encoding'] = 'gzip';
    headers['Content-Length'] = String(entry.gzip.byteLength);
    return new Response(toBodyBytes(entry.gzip), { status: 200, headers });
  }

  headers['Content-Length'] = String(entry.body.byteLength);
  return new Response(toBodyBytes(entry.body), { status: 200, headers });
}

// ── Hono app ──────────────────────────────────────────────────────────────────

export interface BuildAppOptions {
  /** Focused-test seam; production always uses the lazy PostgreSQL stack. */
  unattendedPasswordProofService?: Pick<RemoteDesktopUnattendedPasswordProofService, 'prove'>;
  /** Test seam for Cloud Docs blob persistence (defaults to LocalCloudDocStorage). */
  cloudDocStorage?: CloudDocStorage;
  /** Test seam for pluggable generic blob storage (defaults to env-backed local/s3 driver). */
  blobStorage?: BlobStorageService;
  /** Optional static asset cache instance or limits (for focused tests). */
  staticCache?: StaticAssetCache;
  /** Optional directory containing built web assets (app-build.json, index.html, assets/). Defaults to WEB_DIST. */
  webDistDir?: string;
  /** Optional GlobalTaskHub override for focused tests. */
  globalTaskHub?: typeof globalTaskHub;
}

/**
 * Private internal WOPI ingress app (bound only on internal listener port/host;
 * never exposed through public Caddy ingress or `buildApp`).
 */
export function buildInternalWopiApp(
  env: Env,
  options: Pick<BuildAppOptions, 'cloudDocStorage' | 'globalTaskHub'> = {},
): Hono<{ Bindings: Env; Variables: { userId: string; role: string } }> {
  const wopiApp = new Hono<{ Bindings: Env; Variables: { userId: string; role: string } }>();
  wopiApp.use('*', async (c, next) => {
    c.env = env;
    await next();
  });
  const cloudDocStorage = options.cloudDocStorage ?? new LocalCloudDocStorage(
    resolveCloudDocsStorageDir(env.IMCODES_CLOUD_DOCS_DIR, env.NODE_ENV),
  );
  wopiApp.route('/api/wopi', createWopiRoutes(cloudDocStorage, undefined, {
    trustedWopiIngress: true,
    hub: options.globalTaskHub ?? globalTaskHub,
  }));
  return wopiApp;
}

export function buildApp(env: Env, options: BuildAppOptions = {}) {
  const app = new Hono<{ Bindings: Env }>();
  const webDist = options.webDistDir ?? WEB_DIST;
  const staticCache = options.staticCache ?? new StaticAssetCache();
  const durableRemoteDesktopEndpointEligible = createPostgresRemoteDesktopEndpointEligibility({ db: env.DB });
  const unattendedPasswordProofService = options.unattendedPasswordProofService
    ?? createLazyPostgresUnattendedPasswordProofService({
      db: env.DB,
      serverSecret: selectUnattendedPasswordServerSecret({
        botEncryptionKey: env.BOT_ENCRYPTION_KEY,
        jwtSigningKey: env.JWT_SIGNING_KEY,
      }),
      // Public proof occurs before serverId disclosure, so it cannot be
      // pod-sticky. Use durable fleet-wide presence here; the owning pod
      // revalidates the exact live generation when redeeming the bootstrap.
      runtimeAuthorityAvailable: durableRemoteDesktopEndpointEligible,
    });

  const configuredSshAliasResolver = env.resolveSshAliasEndpoint
    ?? createConfiguredSshAliasResolver(env.SSH_ALIAS_ENDPOINTS_JSON);
  const effectiveEnv: Env = configuredSshAliasResolver && configuredSshAliasResolver !== env.resolveSshAliasEndpoint
    ? { ...env, resolveSshAliasEndpoint: configuredSshAliasResolver }
    : env;

  // Inject env into every request context
  app.use('*', async (c, next) => {
    if (!c.env) (c as unknown as { env: Env }).env = {} as Env;
    Object.assign(c.env, effectiveEnv);
    await next();
  });

  // Extract real client IP.
  // Priority: REAL_IP_HEADER (CDN-injected, default cf-connecting-ip) → XFF via trusted proxies → socket IP.
  // Runs once per request; routes read c.get('clientIp') — never raw headers.
  const realIpHeader = env.REAL_IP_HEADER ?? 'cf-connecting-ip';
  const originalHostHeader = env.ORIGINAL_HOST_HEADER ?? 'x-original-host';
  const trust = proxyAddr.compile(
    env.TRUSTED_PROXIES
      ? env.TRUSTED_PROXIES.split(',').map((s) => s.trim()).filter(Boolean)
      : [],
  );
  app.use('*', async (c, next) => {
    let socketIp = '127.0.0.1';
    try { socketIp = getConnInfo(c).remote.address ?? '127.0.0.1'; } catch { /* test or non-node context */ }

    // Resolve client IP with priority:
    // 1. REAL_IP_HEADER (e.g. cf-connecting-ip) — but ONLY trust it when request comes
    //    from a trusted proxy. Without this check, clients can spoof the header on
    //    direct-access deployments (no CF) to bypass rate limiting.
    // 2. X-Forwarded-For via trusted proxy chain (proxyAddr)
    // 3. Socket IP (direct connection)
    const isTrustedSource = trust(socketIp, 0);
    const cdnIp = isTrustedSource ? c.req.header(realIpHeader) : null;
    let clientIp: string;
    if (cdnIp) {
      clientIp = cdnIp.trim();
    } else {
      const xff = c.req.header('x-forwarded-for');
      const fakeReq = { socket: { remoteAddress: socketIp }, headers: { 'x-forwarded-for': xff } };
      clientIp = proxyAddr(fakeReq as never, trust);
    }
    c.set('clientIp' as never, clientIp);

    // Resolve trusted host: only honour forwarded-host headers when the request
    // arrived through a trusted proxy (clientIp differs from socketIp).
    const fromTrustedProxy = clientIp !== socketIp;
    // ORIGINAL_HOST_HEADER (default: x-original-host) is set by upstream proxies (e.g. Caddy)
    // and preserved by Cloudflare, which overwrites the standard X-Forwarded-Host with its own hostname.
    const fwdHost = c.req.header(originalHostHeader) ?? c.req.header('x-forwarded-host');
    const resolvedHost = (fromTrustedProxy && fwdHost) ? fwdHost : (c.req.header('host') ?? null);
    c.set('resolvedHost' as never, resolvedHost);

    await next();
  });

  // Verify explicit daemon credentials even on public/account-only or unknown
  // routes, before CORS can short-circuit OPTIONS. resolveAuth keeps the established cookie-first user-login flow.
  app.use('/api/*', async (c, next) => {
    if (c.req.header(SERVER_ID_HEADER)) {
      if (c.req.path === '/api/machine/exec' || c.req.path.startsWith('/api/machine/exec/')) {
        await resolveAuthCached(c);
      } else {
        await resolveAuth(c);
      }
    }
    await next();
  });

  // CORS: allow Capacitor native WebView (capacitor://localhost) to access the API.
  // Web same-origin requests never trigger preflight, so this only affects native clients.
  // Applied to both /api/* and /health so the native app can verify server reachability.
  const corsMiddleware = cors({
    origin: (origin) => {
      const nativeOrigins = ['capacitor://localhost', 'https://localhost', 'http://localhost'];
      const configuredOrigins = [
        env.SERVER_URL,
        ...(env.ALLOWED_ORIGINS ?? '').split(',').map((s) => s.trim()).filter(Boolean),
      ];
      const all = [...configuredOrigins, ...nativeOrigins];
      // Non-whitelisted origins get no Access-Control-Allow-Origin header
      return all.includes(origin) ? origin : '';
    },
    allowHeaders: ['Authorization', 'Content-Type', 'X-CSRF-Token', 'X-Platform', 'X-App-Version', 'X-Bundle-Version', CLIENT_CAPABILITIES_HEADER, CLIENT_TIMEZONE_HEADER, DEVICE_TIMEZONE_HEADER, EXPECTED_USER_ID_HEADER],
    allowMethods: ['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS'],
    exposeHeaders: [ANDROID_RELEASE_CHANNEL_HEADER],
    maxAge: 86400,
    credentials: true,
  });
  app.use('/api/*', corsMiddleware);
  app.use(SERVER_HEALTH_PATH, corsMiddleware);

  // CSRF protection for all API write operations (skips Bearer auth and safe methods)
  app.use('/api/*', csrfMiddleware());

  // Central boundary for restricted doc_collaborator tokens (both Cookie and Bearer)
  app.use('/api/*', async (c, next) => {
    if (c.req.method.toUpperCase() === 'OPTIONS') {
      return next();
    }
    const signingKey = c.env.JWT_SIGNING_KEY;
    if (signingKey) {
      let isDocCollaborator = false;
      const cookieVal = getCookieFromHeader(c.req.header('Cookie'), COOKIE_SESSION);
      if (cookieVal) {
        const payload = verifyJwt(cookieVal, signingKey);
        if (isAccountSessionJwt(payload) && (payload as Record<string, unknown>).scope === 'doc_collaborator') {
          isDocCollaborator = true;
        }
      }
      if (!isDocCollaborator) {
        const authHeader = c.req.header('Authorization');
        if (authHeader?.startsWith('Bearer ')) {
          const bearerToken = authHeader.slice(7);
          const payload = verifyJwt(bearerToken, signingKey);
          if (payload && (payload as Record<string, unknown>).scope === 'doc_collaborator') {
            isDocCollaborator = true;
          }
        }
      }
      if (isDocCollaborator && !isAllowedDocCollaboratorRoute(c.req.method, c.req.path)) {
        return c.json({ error: 'forbidden', reason: DOC_COLLABORATOR_SCOPE_REFUSAL }, 403);
      }
    }
    await next();
  });

  // OTA update assets (manifest + bundle zip) — registered before `/api` sub-routers
  // so wildcard sub-router middlewares (e.g. `Cache-Control: no-store`) do not overwrite `no-cache` + `ETag`.
  app.get('/api/updates/:file', async (c) => {
    const file = c.req.param('file');
    if (file !== 'manifest.json' && file !== 'bundle.zip') {
      return c.json({ error: 'not_found' }, 404);
    }
    const filePath = join(UPDATES_DIST, file);
    try {
      const s = await stat(filePath, { bigint: true });
      if (!s.isFile()) {
        return c.json({ error: 'not_found' }, 404);
      }
      const etag = `"${s.size.toString(16)}-${s.mtimeNs.toString(16)}"`;
      const lastModified = s.mtime.toUTCString();
      const mime = file.endsWith('.json') ? 'application/json' : 'application/zip';
      const headers: Record<string, string> = {
        'Content-Type': mime,
        'Cache-Control': 'no-cache',
        ETag: etag,
        'Last-Modified': lastModified,
      };
      const ifNoneMatch = c.req.header('if-none-match');
      const ifModifiedSince = c.req.header('if-modified-since');
      let notModified = isIfNoneMatchHit(ifNoneMatch, etag);
      if (!notModified && !ifNoneMatch && ifModifiedSince) {
        const parsed = Date.parse(ifModifiedSince);
        if (!Number.isNaN(parsed) && parsed >= Math.floor(s.mtime.getTime() / 1000) * 1000) {
          notModified = true;
        }
      }
      if (notModified) {
        return new Response(null, { status: 304, headers });
      }
      headers['Content-Length'] = s.size.toString();
      const stream = Readable.toWeb(createReadStream(filePath)) as unknown as ReadableStream<Uint8Array>;
      return new Response(stream, { status: 200, headers });
    } catch {
      return c.json({ error: 'not_found' }, 404);
    }
  });

  app.route('/api/server', localTcpTunnelRoutes);
  app.route('/api/auth', authRoutes);
  app.route('/api/auth/github', githubAuthRoutes);
  app.route('/api/auth/google', googleAuthRoutes);
  app.route(BIND_ROUTE_PREFIX, bindRoutes);
  app.route('/api/downloads', downloadsRoutes);
  app.route('/api/enroll', enrollRoutes);
  app.route('/api/qr-auth', qrAuthRoutes);
  // Top-level and deliberately short: this URL is typed by hand, read off a
  // phone screen and dictated over the phone. It serves a script, never data.
  app.route(CONTROLLED_NODE_INSTALL_COMMAND_PATH, controlledNodeInstallCommandRoutes);
  app.route('/api/machines', machinesRoutes);
  app.route(TASK_PAIR_TITLE_AUTHORITY_PATH, taskPairTitleAuthorityRoutes);
  app.route('/api/machine/exec', machineExecRoutes);
  app.route('/api/machine/computer-use', machineComputerUseRoutes);
  app.route(LIVE_CONTROL_API_PATH, liveControlRoutes);
  app.route('/api/kvm', kvmRoutes);
  app.route(PORT_FORWARD_API_PATH, portForwardRoutes);
  app.route('/api/server', serverRoutes);
  app.route('/webhook', webhookRoutes);
  app.route('/webhook', channelWebhookRoutes);
  app.route(CHANNEL_PLUGINS_API_PATH, channelPluginRoutes);
  app.route('/api/server', channelDaemonRoutes);
  void loadExternalChannelPlugins().catch(() => {});
  void startChannelClusterListener().catch(() => {});
  startChannelCleanupTimer(env.DB);
  app.route(AUTOMATION_WEBHOOK_API_PATH, automationWebhookApiRoutes);
  app.route('/api/outbound', outboundRoutes);
  app.route('/api/bot', botRoutes);
  app.route('/api/team', teamRoutes);
  app.route('/api/shared-context', sharedContextRoutes);
  app.route('/api/cron', cronApiRoutes);
  app.route('/api/server/:serverId/cron', cronApiRoutes);
  app.route('/api/server/:serverId/cron-restricted', cronRestrictedApiRoutes);
  app.route(`/api/server/:serverId/${CRON_MANAGED_ROUTE_SEGMENT}`, cronManagedApiRoutes);
  app.route(`/api/server/:serverId/${CRON_RESTRICTED_MANAGED_ROUTE_SEGMENT}`, cronManagedRestrictedApiRoutes);
  app.route('/api/push', pushRoutes);
  const mobileSmsBlobStorage = options.blobStorage ?? createBlobStorageFromEnv(env);
  registerMobileAssistantSmsBlobStorage(mobileSmsBlobStorage);
  app.route(MOBILE_ASSISTANT_API_PREFIX, mobileAssistantRoutes);
  app.route('/api/quick-data', quickDataRoutes);
  app.route('/api', watchRoutes);
  app.route('/api', messagePinRoutes);
  app.route('/api', deliverablesRoutes);
  app.route('/api', recentTopicsRoutes);
  app.route('/api', capabilityRoutes);
  app.route('/api', remoteDesktopUnattendedPasswordRoutes);
  app.route('/api', createRemoteDesktopUnattendedPasswordPublicRoutes(
    unattendedPasswordProofService,
  ));
  app.route('/api', remoteDesktopWallRoutes);
  // Flat mount: the public half is reached before any `serverId` is known, so it
  // must not sit under a pod-sticky `/api/server/:serverId/...` path.
  app.route('/api', remoteDesktopGuestAccessRoutes);
  app.route('/api', tabSharingRoutes);
  app.route('/api', onlyofficeRoutes);
  app.route(COLLAB_API_PATH, collabRoutes);
  app.route(QUICK_COLLAB_VOTE_API_PATH, quickCollabVoteRoutes);
  app.route(ADVISORY_COUNCIL_API_PATH, advisoryCouncilRoutes);
  app.route(QUICK_COLLAB_ADD_APPROVAL_API_PATH, quickCollabApprovalRoutes);
  app.route(QUICK_COLLAB_API_PATH, quickCollabRoutes);
  const cloudDocStorage = options.cloudDocStorage ?? new LocalCloudDocStorage(
    resolveCloudDocsStorageDir(env.IMCODES_CLOUD_DOCS_DIR, env.NODE_ENV),
  );
  const activeHub = options.globalTaskHub ?? globalTaskHub;
  activeHub.configureCloudDocLiveOps({ db: env.DB, storage: cloudDocStorage, env });
  activeHub.configureLiveActivity({ db: env.DB, env });
  registerCloudDocSummaryRuntimeDeps(env.DB, {
    storage: cloudDocStorage,
    jwtSigningKey: env.JWT_SIGNING_KEY,
  });
  registerCloudDocVectorStorage(cloudDocStorage);
  app.route('/api', createCloudDocSearchRoutes(cloudDocStorage));
  app.route('/api', createCloudDocsRoutes(cloudDocStorage, activeHub));
  app.route('/api', createWorkReportsRoutes(cloudDocStorage));
  app.route('/api', workPlansRoutes);
  app.route('/api/wopi', createWopiRoutes(cloudDocStorage, undefined, { hub: activeHub }));
  app.route('/collabora/browser', createCollaboraBrowserProxyRoutes());
  app.route('/api', documentSharingRoutes);
  app.route('/api', tokenUsageRoutes);
  // Pod-sticky memory routes: serverId is read from the `?serverId=` query
  // string by the ingress for pod routing; the projection-owner resolver
  // ignores serverId entirely (cloud-only PG lookup).
  app.route('/api', memoryRoutes);
  app.route('/api', mcpExtensionsRoutes);
  app.route('/api', agentSkillsRoutes);
  app.route('/api', agentMcpRoutes);
  // fileTransferRoutes MUST be first among remaining `/api/server` routers — its
  // token-auth middleware bypasses requireAuth for iOS downloads (SFSafariViewController
  // has no cookies/Bearer).
  app.route('/api/server', fileTransferRoutes);
  app.route('/api/server', sessionMgmtRoutes);
  app.route('/api/server', subSessionRoutes);
  app.route('/api/server', discussionRoutes);
  app.route('/api/server', taskPairsRoutes);
  app.route('/api/preferences', preferencesRoutes);
  app.route(VOICE_HOTWORDS_API_PATH, voiceHotwordsRoutes);
  app.route(LOCAL_PREVIEW_BOOKMARKS_API_PATH, localPreviewBookmarksRoutes);
  app.route(MINI_APPS_API_PATH, miniAppsRoutes);
  app.route(REMOTE_VOICE_API_PREFIX, remoteVoiceRoutes);
  app.route(TTS_API_BASE, ttsRoutes);
  // User-level alias store: flat, pod-independent (no serverId). Mounted under
  // /api/* so it inherits the global CORS + CSRF middleware.
  app.route(ALIAS_API_PATH, aliasRoutes);
  app.route(SESSION_IDENTITY_API_PATH, sessionIdentityRoutes);
  app.route(ORG_UNIT_API_PATH, orgUnitsRoutes);
  app.route(ORG_DISPATCH_API_PATH, orgDispatchesRoutes);
  app.route(IMPORTANT_MEMORY_API_PATH, importantMemoryCompactionRoutes);
  app.route(IMPORTANT_MEMORY_API_PATH, importantMemoriesRoutes);
  app.route(KNOWLEDGE_MOUNT_API_PATH, knowledgeMountsRoutes);
  app.route(VERIFICATION_MACHINE_API_PATH, verificationMachineRoutes);
  app.route('/api/embedding', embeddingRoutes);
  app.route('/api/auth/passkey', passkeyRoutes);
  app.route('/api/auth/remote-desktop', remoteDesktopAccountAuthRoutes);
  app.route('/api/auth/remote-desktop', remoteDesktopShellLaunchContextRoutes);
  app.route('/api/admin', adminRoutes);
  app.route(GLOBAL_TASK_SNAPSHOT_PATH, globalTasksRoutes);

  const enterprisePlugin = getLoadedEnterpriseServerPlugin();
  if (enterprisePlugin) {
    enterprisePlugin.registerRoutes(
      app as unknown as Hono<{ Bindings: Env; Variables: any }>,
      buildEnterpriseHostDeps({ env, blobStorage: options.blobStorage, hub: activeHub }),
    );
  }

  app.get(SERVER_HEALTH_PATH, async (c) => {
    const appVersion = process.env.APP_VERSION?.trim();
    const deep = c.req.query('deep') === '1' || c.req.query('db') === '1';
    if (deep && typeof c.env?.DB?.queryOne === 'function') {
      try {
        await c.env.DB.queryOne('SELECT 1');
      } catch {
        return c.json<ServerHealthResponse>(
          { ok: false, ts: Date.now(), ...(appVersion ? { appVersion } : {}) },
          503,
          { 'Cache-Control': 'no-store' },
        );
      }
    }
    return c.json<ServerHealthResponse>(
      { ok: true, ts: Date.now(), ...(appVersion ? { appVersion } : {}) },
      200,
      { 'Cache-Control': 'no-store' },
    );
  });

  app.get('/readyz', async (c) => {
    if (isEnterpriseDrainRequested()) {
      return c.json({ ok: false, status: 'draining' }, 503);
    }
    if (typeof c.env?.DB?.queryOne === 'function') {
      try {
        await c.env.DB.queryOne('SELECT 1');
      } catch {
        return c.json({ ok: false, status: 'db_unavailable' }, 503);
      }
    }
    return c.json({ ok: true, status: 'ready', ts: Date.now() });
  });

  app.get('/api/app-build', async (c) => {
    const res = await serveStaticFromCache(c, staticCache, join(webDist, 'app-build.json'), {
      immutable: false,
      cacheControlOverride: 'no-store',
    });
    if (res) return res;
    return c.json({ error: 'not_found' }, 404, {
      'Cache-Control': 'no-store',
    });
  });

  // Apple App Site Association — required for iOS Associated Domains (applinks & webcredentials).
  app.get('/.well-known/apple-app-site-association', (c) => {
    const appIds = ['M675E26Q67.com.im.codes', 'M675E26Q67.app.imcodes'];
    return c.json(
      {
        applinks: {
          apps: [],
          details: [
            {
              appIDs: appIds,
              components: [
                { '/': '/open' },
                { '/': '/open/*' },
                { '/': '/remote-desktop/app' },
                { '/': '/remote-desktop/app/*' },
              ],
            },
          ],
        },
        webcredentials: {
          apps: appIds,
        },
      },
      200,
      { 'Cache-Control': 'public, max-age=300' },
    );
  });

  // Android Digital Asset Links — enables verified https://app.im.codes App Links when configured.
  app.get('/.well-known/assetlinks.json', (c) => {
    const rawFingerprints = effectiveEnv.ANDROID_APP_SHA256_CERT_FINGERPRINTS
      ?? process.env.ANDROID_APP_SHA256_CERT_FINGERPRINTS
      ?? '';
    const fingerprints = rawFingerprints
      .split(',')
      .map((entry) => entry.trim())
      .filter(Boolean);
    const statements = fingerprints.length > 0
      ? [
          {
            relation: ['delegate_permission/common.handle_all_urls'],
            target: {
              namespace: 'android_app',
              package_name: 'com.im.codes',
              sha256_cert_fingerprints: fingerprints,
            },
          },
        ]
      : [];
    return c.json(statements, 200, { 'Cache-Control': 'public, max-age=300' });
  });

  // Security headers for HTML responses — added here since Caddy is a transparent proxy, not an edge.
  const cspDirectives = { ...APP_CSP_DIRECTIVES };
  const collaboraFrameOrigin = resolveCollaboraExternalCspOrigin(env);
  if (collaboraFrameOrigin) {
    cspDirectives['frame-src'] = ["'self'", collaboraFrameOrigin];
  }
  const relayConfig = r2RelayConfig(env);
  if (relayConfig) {
    cspDirectives['connect-src'] = [...APP_CSP_DIRECTIVES['connect-src'], r2RelayOrigin(relayConfig)];
  }
  const SECURITY_HEADERS: Record<string, string> = {
    'X-Frame-Options': 'DENY',
    'X-Content-Type-Options': 'nosniff',
    'Referrer-Policy': 'no-referrer',
    'Permissions-Policy': APP_PERMISSIONS_POLICY,
    'Content-Security-Policy': buildAppContentSecurityPolicy(cspDirectives),
  };

  // Landing page — served when request host matches LANDING_HOST env var
  const landingHost = env.LANDING_HOST;
  app.get('*', async (c, next) => {
    if (!landingHost) return next();
    const host = (c.get('resolvedHost' as never) as string | null) ?? c.req.header('host') ?? '';
    const bare = host.replace(/:\d+$/, '');
    if (bare !== landingHost) return next();
    // Skip landing for native auth callbacks and native passkey page
    const url = new URL(c.req.url);
    if (url.searchParams.has('native_callback') || url.searchParams.has('desktop_callback')) return next();
    if (url.pathname === '/api/auth/passkey/native' || url.pathname.startsWith('/api/downloads/')) return next();

    const rawIncomingUrl = (c.env as { incoming?: { url?: string } } | undefined)?.incoming?.url;
    const rawReqPath = extractRawRequestPathname(rawIncomingUrl);
    if (rawReqPath && !resolveSafeAssetPath(LANDING_DIST, rawReqPath)) {
      return c.text('Not found', 404);
    }

    const reqPath = url.pathname;
    const filePath = resolveSafeAssetPath(LANDING_DIST, reqPath);
    if (!filePath) return c.text('Not found', 404);

    const direct = await serveStaticFromCache(c, staticCache, filePath, {
      immutable: false,
      extraHeaders: { ...SECURITY_HEADERS },
    });
    if (direct) return direct;

    // Resolve subdirectory index.html (e.g. /guide and /guide/ -> landing/guide/index.html)
    const trimmedPath = reqPath.replace(/\/+$/, '');
    const normalizedTrimmed = trimmedPath.replace(/^\/+/, '');
    if (normalizedTrimmed) {
      const dirIndexPath = resolveSafeAssetPath(LANDING_DIST, `/${normalizedTrimmed}/index.html`);
      if (dirIndexPath) {
        const canonicalBase = `/${normalizedTrimmed}/`;
        if (reqPath !== canonicalBase) {
          const lookup = await staticCache.resolve(dirIndexPath, { immutable: false });
          if (lookup && lookup.kind === 'cached') {
            const body = injectBaseHrefIfMissing(lookup.entry.body.toString('utf8'), canonicalBase);
            return new Response(body, {
              status: 200,
              headers: {
                'Content-Type': STATIC_MIME_TYPES['html'],
                'Cache-Control': 'no-cache',
                ...SECURITY_HEADERS,
              },
            });
          }
        }
        const dirIndex = await serveStaticFromCache(c, staticCache, dirIndexPath, {
          immutable: false,
          extraHeaders: { ...SECURITY_HEADERS },
        });
        if (dirIndex) return dirIndex;
      }
    }

    const fallback = await serveStaticFromCache(c, staticCache, join(LANDING_DIST, 'index.html'), {
      immutable: false,
      extraHeaders: { ...SECURITY_HEADERS },
    });
    return fallback ?? c.text('Not found', 404);
  });

  // Static file serving + SPA fallback
  app.get('*', async (c) => {
    const reqPath = new URL(c.req.url).pathname;
    if (reqPath.startsWith('/api/') || reqPath.startsWith('/webhook/')) {
      return c.json({ error: 'not_found' }, 404);
    }

    const rawIncomingUrl = (c.env as { incoming?: { url?: string } } | undefined)?.incoming?.url;
    const rawReqPath = extractRawRequestPathname(rawIncomingUrl);
    if (rawReqPath && !resolveSafeAssetPath(webDist, rawReqPath)) {
      return c.text('Not found', 404);
    }

    const filePath = resolveSafeAssetPath(webDist, reqPath);
    if (!filePath) {
      return c.text('Not found', 404);
    }

    const ext = getFileExtension(filePath);
    const headers: Record<string, string> = {};
    if (ext === 'html') Object.assign(headers, SECURITY_HEADERS);
    const isImmutable = reqPath.startsWith('/assets/');
    const direct = await serveStaticFromCache(c, staticCache, filePath, {
      immutable: isImmutable,
      extraHeaders: headers,
    });
    if (direct) return direct;

    // The remote-desktop app's manifest and icons: a missing file is a 404. Falling through to index.html would hand the browser an HTML
    // page as a manifest or an icon (a silent install failure), so these paths never reach the SPA fallback.
    if (isRemoteDesktopAppAssetPath(reqPath)) return c.text('Not found', 404);

    // SPA fallback
    const fallback = await serveStaticFromCache(c, staticCache, join(webDist, 'index.html'), {
      immutable: false,
      extraHeaders: { ...SECURITY_HEADERS },
    });
    return fallback ?? c.text('Not found', 404);
  });

  return app;
}

// ── WebSocket upgrade handler ─────────────────────────────────────────────────

/** Build the shared WS server with the production inbound payload ceiling. */
export function createServerWebSocketServer(): WebSocketServer {
  return new WebSocketServer({
    noServer: true,
    maxPayload: SERVER_WS_MAX_PAYLOAD_BYTES,
  });
}

/**
 * Per-IP ceiling for daemon WebSocket upgrades, in the same 10s window as the
 * per-daemon budget. Deliberately far above a real fleet's steady state: a
 * daemon at its 5s reconnect ceiling costs 2 attempts per 10s, so this leaves
 * room for ~50 co-located daemons before the ceiling is the binding constraint.
 * It exists to bound abuse from one source, not to pace legitimate reconnects.
 */
const DAEMON_CONNECT_PER_IP_CEILING = 100;

/**
 * `Retry-After` is included because the client cannot otherwise distinguish a
 * rate-limit refusal from a network fault: both surface as a non-101 upgrade
 * failure, and the daemon then retries on its short reconnect backoff, which is
 * what kept the budget exhausted.
 */
const DAEMON_CONNECT_RATE_LIMIT_RESPONSE =
  'HTTP/1.1 429 Too Many Requests\r\nRetry-After: 10\r\nContent-Length: 0\r\n\r\n';

async function authenticateUserWsTicketUpgrade(
  req: IncomingMessage,
  socket: import('node:stream').Duplex,
  url: URL,
  env: Env,
  expectedTicketType: string,
): Promise<{
  userId: string;
  sessionsValidAfter: number;
  authKind: 'api_key' | 'browser_session';
  authPodEpoch?: number;
  companion?: CompanionCredentialRecord;
} | null> {
  const origin = req.headers['origin'] ?? '';
  if (!validateOrigin(origin, env)) {
    socket.write('HTTP/1.1 403 Forbidden\r\n\r\n');
    socket.destroy();
    return null;
  }
  const ticket = url.searchParams.get('ticket');
  if (!ticket) {
    socket.write('HTTP/1.1 401 Unauthorized\r\n\r\n');
    socket.destroy();
    return null;
  }
  const payload = verifyJwt(ticket, env.JWT_SIGNING_KEY);
  if (!payload || payload.type !== expectedTicketType || typeof payload.sub !== 'string' || !payload.sub) {
    socket.write('HTTP/1.1 401 Unauthorized\r\n\r\n');
    socket.destroy();
    return null;
  }
  const companionParsed = parseCompanionTicketClaims(payload, payload.sub);
  if (companionParsed.kind === 'invalid') {
    socket.write('HTTP/1.1 401 Unauthorized\r\n\r\n');
    socket.destroy();
    return null;
  }
  const jti = typeof payload.jti === 'string' ? payload.jti : '';
  if (!jti || !(await rateLimiter.consumeJtiAsync(jti, 30_000))) {
    socket.write('HTTP/1.1 401 Unauthorized\r\n\r\n');
    socket.destroy();
    return null;
  }
  let sessionsValidAfter = 0;
  let authPodEpoch: number | undefined;
  const targetIat = typeof payload.iat === 'number' ? payload.iat : undefined;
  try {
    if (companionParsed.kind === 'companion') {
      for (let attempt = 0; attempt < 2; attempt++) {
        const beforeEpoch = getAccountRevocationPodEpoch();
        const check = await verifyCompanionAuthorization(env.DB, {
          targetUserId: payload.sub,
          ...companionParsed.provenance,
          ...(targetIat !== undefined ? { targetIat } : {}),
        });
        if (!check.ok) {
          const statusLine = check.denied === AUTH_ERROR_CODES.PASSWORD_CHANGE_REQUIRED
            || check.reason === 'plugin_denied'
            || check.reason === 'slot_denied'
            ? 'HTTP/1.1 403 Forbidden\r\n\r\n'
            : 'HTTP/1.1 401 Unauthorized\r\n\r\n';
          socket.write(statusLine);
          socket.destroy();
          return null;
        }
        const epochStale = typeof payload.sva === 'number' && check.targetAccess.sessionsValidAfter > payload.sva;
        if (epochStale) {
          socket.write('HTTP/1.1 401 Unauthorized\r\n\r\n');
          socket.destroy();
          return null;
        }
        if (getAccountRevocationPodEpoch() !== beforeEpoch) {
          if (attempt === 0) continue;
          socket.write('HTTP/1.1 401 Unauthorized\r\n\r\n');
          socket.destroy();
          return null;
        }
        sessionsValidAfter = check.targetAccess.sessionsValidAfter;
        authPodEpoch = beforeEpoch;
        break;
      }
    } else {
      const access = await loadUserAccess(env.DB, payload.sub);
      const decision = evaluateUserAccess(
        access,
        targetIat,
      );
      const epochStale = typeof payload.sva === 'number' && access !== null && access.sessionsValidAfter > payload.sva;
      if (!decision.ok || epochStale) {
        socket.write('HTTP/1.1 401 Unauthorized\r\n\r\n');
        socket.destroy();
        return null;
      }
      if (access?.passwordMustChange) {
        socket.write('HTTP/1.1 403 Forbidden\r\n\r\n');
        socket.destroy();
        return null;
      }
      sessionsValidAfter = access?.sessionsValidAfter ?? 0;
    }
  } catch {
    socket.write('HTTP/1.1 500 Internal Server Error\r\n\r\n');
    socket.destroy();
    return null;
  }
  return {
    userId: payload.sub,
    sessionsValidAfter,
    authKind: payload.authKind === 'api_key' ? 'api_key' : 'browser_session',
    ...(authPodEpoch !== undefined ? { authPodEpoch } : {}),
    ...(companionParsed.kind === 'companion'
      ? {
          companion: {
            provenance: companionParsed.provenance,
            ...(targetIat !== undefined ? { targetIssuedAt: targetIat } : {}),
          },
        }
      : {}),
  };
}

const ENTERPRISE_WS_UPGRADE_TIMEOUT_MS = 5_000;

/** Bound plugin-owned authorization without handing over the raw upgrade. */
async function handleEnterpriseWsUpgrade(
  req: IncomingMessage,
  socket: import('node:stream').Duplex,
  head: Buffer,
  url: URL,
  env: Env,
  wss: WebSocketServer,
  hook: (ctx: EnterpriseWsUpgradeContext) => Promise<boolean> | boolean,
  pending: Set<() => void>,
): Promise<void> {
  const controller = new AbortController();
  let settled = false;
  let finish!: () => void;
  const completion = new Promise<void>((resolve) => { finish = resolve; });
  const settle = (): boolean => {
    if (settled || controller.signal.aborted || socket.destroyed || socket.writableEnded || socket.readableEnded) return false;
    settled = true;
    finish();
    return true;
  };
  const disconnect = () => {
    if (settled) return;
    settled = true;
    controller.abort();
    socket.destroy();
    finish();
  };
  const reject: EnterpriseWsUpgradeContext['reject'] = (status) => {
    if (!settle()) return false;
    // Flush the response before destroying the socket, including on a
    // backpressured connection. Keep an error handler through that flush.
    socket.once('error', () => socket.destroy());
    try {
      socket.end(`HTTP/1.1 ${status} ${STATUS_CODES[status]}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`, () => socket.destroy());
    } catch {
      socket.destroy();
    }
    controller.abort();
    return true;
  };
  const failClosed = () => {
    if (settled) return;
    if (!reject(503)) disconnect();
  };
  const accept: EnterpriseWsUpgradeContext['accept'] = (onConnection) => {
    if (!settle()) return false;
    try {
      wss.handleUpgrade(req, socket, head, (ws) => {
        try {
          onConnection(ws);
        } catch {
          ws.once('error', () => ws.terminate());
          try { ws.close(1011); } catch { ws.terminate(); }
        }
      });
    } catch {
      socket.destroy();
      controller.abort();
    }
    return true;
  };

  socket.once('close', disconnect);
  socket.once('error', disconnect);
  socket.once('end', disconnect);
  pending.add(disconnect);
  const timer = setTimeout(failClosed, ENTERPRISE_WS_UPGRADE_TIMEOUT_MS);
  timer.unref?.();
  try {
    if (socket.destroyed || socket.writableEnded || socket.readableEnded) {
      disconnect();
      return;
    }
    // A plugin may settle before its promise completes, or never complete it.
    // Race settlement as well as hook completion so listeners and the deadline
    // are released promptly. Observe later hook rejections without retrying.
    const handling = Promise.resolve().then(() => controller.signal.aborted ? false : hook({
      request: req,
      url,
      db: env.DB,
      signal: controller.signal,
      validateOrigin: (origin) => validateOrigin(origin, env),
      accept,
      reject,
    })).then((claimed) => {
      if (settled) return;
      if (claimed) failClosed();
      else disconnect();
    }, failClosed);
    await Promise.race([handling, completion]);
  } finally {
    clearTimeout(timer);
    pending.delete(disconnect);
    socket.off('close', disconnect);
    socket.off('error', disconnect);
    socket.off('end', disconnect);
  }
}

export function setupWebSocketUpgrade(server: import('node:http').Server, env: Env) {
  const wss = createServerWebSocketServer();
  const pendingEnterpriseUpgrades = new Set<() => void>();
  let extensionUpgradesClosed = false;
  wss.once('close', () => {
    extensionUpgradesClosed = true;
    for (const disconnect of pendingEnterpriseUpgrades) disconnect();
  });
  // Compile trust function once — same proxy-addr library used by HTTP middleware
  const wsTrust = proxyAddr.compile(
    env.TRUSTED_PROXIES
      ? env.TRUSTED_PROXIES.split(',').map((s) => s.trim()).filter(Boolean)
      : [],
  );

  server.on('upgrade', async (req: IncomingMessage, socket, head) => {
    const url = new URL(req.url ?? '/', 'http://localhost');

    // L4 TCP loopback tunnel: /api/server/:id/tcp-tunnel
    const tcpTunnelWsMatch = url.pathname.match(/^\/api\/server\/([^/]+)\/tcp-tunnel$/);
    if (tcpTunnelWsMatch) {
      await handleTcpTunnelWsUpgrade(tcpTunnelWsMatch[1]!, req, socket, head, url, wss, env, validateOrigin);
      return;
    }

    if (url.pathname === LIVE_CONTROL_P2P_SIGNALING_PATH) {
      handleLiveControlP2pWsUpgrade(req, socket, head, url, wss, env, validateOrigin);
      return;
    }

    if (url.pathname === GLOBAL_TASK_WS_PATH) {
      const wsAuth = await authenticateUserWsTicketUpgrade(req, socket, url, env, GLOBAL_TASK_WS_TICKET_TYPE);
      if (!wsAuth) return;
      if (wsAuth.companion && getAccountRevocationPodEpoch() !== wsAuth.authPodEpoch) {
        socket.write('HTTP/1.1 401 Unauthorized\r\n\r\n');
        socket.destroy();
        return;
      }
      wss.handleUpgrade(req, socket, head, (ws) => {
        if (wsAuth.companion && getAccountRevocationPodEpoch() !== wsAuth.authPodEpoch) {
          try { ws.close(ACCOUNT_WS_CLOSE_CODE, COMPANION_REVOKED_WS_REASON); } catch { /* ignore */ }
          return;
        }
        void globalTaskHub.handleConnection(ws, wsAuth.userId, env.DB, wsAuth.sessionsValidAfter, wsAuth.companion);
      });
      return;
    }

    if (url.pathname === ONLYOFFICE_DOC_WS_PATH) {
      const origin = req.headers['origin'] ?? '';
      if (!validateOrigin(origin, env)) {
        socket.write('HTTP/1.1 403 Forbidden\r\n\r\n');
        socket.destroy();
        return;
      }
      const ticket = url.searchParams.get('ticket');
      if (!ticket) {
        socket.write('HTTP/1.1 401 Unauthorized\r\n\r\n');
        socket.destroy();
        return;
      }
      let claims: Awaited<ReturnType<typeof consumeOnlyOfficeDocWsTicket>> = null;
      try {
        claims = await consumeOnlyOfficeDocWsTicket(env.DB, ticket);
      } catch {
        socket.write('HTTP/1.1 500 Internal Server Error\r\n\r\n');
        socket.destroy();
        return;
      }
      if (!claims) {
        socket.write('HTTP/1.1 401 Unauthorized\r\n\r\n');
        socket.destroy();
        return;
      }
      const docCompanion = parseCompanionTicketClaims(
        claims as unknown as Record<string, unknown>,
        claims.userId ?? null,
      );
      if (docCompanion.kind === 'invalid') {
        socket.write('HTTP/1.1 401 Unauthorized\r\n\r\n');
        socket.destroy();
        return;
      }
      let allowed = false;
      let docAuthPodEpoch = 0;
      let docEpochStabilized = true;
      try {
        for (let attempt = 0; attempt < (docCompanion.kind === 'companion' ? 2 : 1); attempt++) {
          const beforeEpoch = getAccountRevocationPodEpoch();
          allowed = await verifyLiveDocWsTicketAccess(env.DB, claims);
          if (!allowed) break;
          if (docCompanion.kind === 'companion' && getAccountRevocationPodEpoch() !== beforeEpoch) {
            docEpochStabilized = false;
            continue;
          }
          docEpochStabilized = true;
          docAuthPodEpoch = beforeEpoch;
          break;
        }
      } catch {
        socket.write('HTTP/1.1 500 Internal Server Error\r\n\r\n');
        socket.destroy();
        return;
      }
      if (!allowed) {
        socket.write('HTTP/1.1 403 Forbidden\r\n\r\n');
        socket.destroy();
        return;
      }
      if (
        docCompanion.kind === 'companion'
        && (!docEpochStabilized || getAccountRevocationPodEpoch() !== docAuthPodEpoch)
      ) {
        socket.write('HTTP/1.1 401 Unauthorized\r\n\r\n');
        socket.destroy();
        return;
      }
      wss.handleUpgrade(req, socket, head, (ws) => {
        if (docCompanion.kind === 'companion' && getAccountRevocationPodEpoch() !== docAuthPodEpoch) {
          try { ws.close(ACCOUNT_WS_CLOSE_CODE, COMPANION_REVOKED_WS_REASON); } catch { /* ignore */ }
          return;
        }
        void globalTaskHub.handleDocWsConnection(ws, claims, env.DB);
      });
      return;
    }

    if (url.pathname === REMOTE_VOICE_WS_PATH) {
      const wsAuth = await authenticateUserWsTicketUpgrade(req, socket, url, env, REMOTE_VOICE_WS_TICKET_TYPE);
      if (!wsAuth) return;
      if (wsAuth.companion && getAccountRevocationPodEpoch() !== wsAuth.authPodEpoch) {
        socket.write('HTTP/1.1 401 Unauthorized\r\n\r\n');
        socket.destroy();
        return;
      }
      wss.handleUpgrade(req, socket, head, (ws) => {
        if (wsAuth.companion && getAccountRevocationPodEpoch() !== wsAuth.authPodEpoch) {
          try { ws.close(ACCOUNT_WS_CLOSE_CODE, COMPANION_REVOKED_WS_REASON); } catch { /* ignore */ }
          return;
        }
        remoteVoiceHub.handleConnection(ws, wsAuth.userId, env.DB, env, wsAuth.sessionsValidAfter, wsAuth.authKind, wsAuth.companion);
      });
      return;
    }

    const match = url.pathname.match(/^\/api\/server\/([^/]+)\/ws$/);
    const remoteDesktopServerId = url.pathname === REMOTE_DESKTOP_SIGNALING_PATH
      ? url.searchParams.get(REMOTE_DESKTOP_SERVER_ID_QUERY)
      : null;
    if (!match && !remoteDesktopServerId) {
      const plugin = getLoadedEnterpriseServerPlugin();
      const hook = plugin?.handleWsUpgrade;
      // The reserved path stays owned by its built-in handler even when the
      // required routing query parameter is absent.
      if (url.pathname === REMOTE_DESKTOP_SIGNALING_PATH || typeof hook !== 'function' || extensionUpgradesClosed) {
        socket.destroy();
        return;
      }
      await handleEnterpriseWsUpgrade(req, socket, head, url, env, wss, hook.bind(plugin), pendingEnterpriseUpgrades);
      return;
    }

    const serverId = remoteDesktopServerId ?? match![1]!;
    const hasBrowserTicket = url.searchParams.has('ticket');

    if (remoteDesktopServerId && hasBrowserTicket) {
      const keys = [...url.searchParams.keys()].sort();
      if (keys.length !== 2
        || keys[0] !== REMOTE_DESKTOP_SERVER_ID_QUERY
        || keys[1] !== 'ticket') {
        socket.write('HTTP/1.1 403 Forbidden\r\n\r\n');
        socket.destroy();
        return;
      }
    }

    // A ticket-less query-routed socket is the anonymous guest quarantine,
    // never a daemon. Its URL contains only the post-proof routing key; raw
    // bootstrap possession proof is accepted later as the bounded first frame.
    if (remoteDesktopServerId && !hasBrowserTicket) {
      const queryKeys = [...url.searchParams.keys()];
      const origin = req.headers.origin ?? '';
      const ip = proxyAddr(req as never, wsTrust);
      if (queryKeys.length !== 1 || queryKeys[0] !== REMOTE_DESKTOP_SERVER_ID_QUERY
        || origin.length === 0
        || !validateOrigin(origin, env)) {
        socket.write('HTTP/1.1 403 Forbidden\r\n\r\n');
        socket.destroy();
        return;
      }
      if (!remoteDesktopGuestConnectLimiter.check(`rd-guest:${ip}`, 20, 60_000)) {
        socket.write('HTTP/1.1 429 Too Many Requests\r\n\r\n');
        socket.destroy();
        return;
      }
      if (unauthenticatedDaemonCount >= MAX_UNAUTH_CONNECTIONS) {
        socket.write('HTTP/1.1 503 Service Unavailable\r\n\r\n');
        socket.destroy();
        return;
      }
      unauthenticatedDaemonCount++;
      wss.handleUpgrade(req, socket, head, (ws) => {
        let counted = true;
        const decrement = () => {
          if (!counted) return;
          counted = false;
          unauthenticatedDaemonCount = Math.max(0, unauthenticatedDaemonCount - 1);
        };
        ws.once('close', decrement);
        ws.once('error', decrement);
        const bridge = WsBridge.find(serverId);
        if (!bridge) {
          try { ws.close(1008, 'unavailable'); } catch { /* socket already gone */ }
          return;
        }
        bridge.handleGuestRemoteDesktopConnection(ws, env.DB, ip);
      });
      return;
    }

    if (!hasBrowserTicket) {
      // Daemon connection — per-DAEMON rate limit, then a per-IP abuse ceiling.
      //
      // This budget used to be keyed on the client IP alone, which made it one
      // shared bucket for every daemon behind the same address. Two things then
      // compounded: `TRUSTED_PROXIES` is empty in production, so `proxyAddr`
      // returns the reverse proxy's own address and EVERY daemon collapsed onto
      // a single key; and a node whose token had been revoked retried roughly
      // twice a second forever. One such node consumed ~17 attempts per 10s
      // against a 5-per-10s budget and every other daemon was answered 429 —
      // a non-101 status, which their WebSocket client reports as close 1002.
      // A single machine could therefore take the entire fleet offline.
      //
      // `serverId` comes from the URL and is unauthenticated at this point,
      // which is exactly why the per-IP ceiling below is kept: identity is not
      // trusted yet, so isolation is keyed on the claimed id while abuse from
      // one source is still bounded. The ceiling is set far above what any
      // legitimate fleet reaches, so it never schedules normal reconnects.
      const ip = proxyAddr(req as never, wsTrust);
      if (!daemonConnectLimiter.check(`daemon:${serverId}`, 5, 10_000)) {
        socket.write(DAEMON_CONNECT_RATE_LIMIT_RESPONSE);
        socket.destroy();
        return;
      }
      if (!daemonConnectLimiter.check(`daemon-ip:${ip}`, DAEMON_CONNECT_PER_IP_CEILING, 10_000)) {
        socket.write(DAEMON_CONNECT_RATE_LIMIT_RESPONSE);
        socket.destroy();
        return;
      }
      if (unauthenticatedDaemonCount >= MAX_UNAUTH_CONNECTIONS) {
        socket.write('HTTP/1.1 503 Service Unavailable\r\n\r\n');
        socket.destroy();
        return;
      }

      unauthenticatedDaemonCount++;
      wss.handleUpgrade(req, socket, head, (ws) => {
        let counted = true;
        const decrement = () => {
          if (counted) { counted = false; unauthenticatedDaemonCount = Math.max(0, unauthenticatedDaemonCount - 1); }
        };
        WsBridge.get(serverId).handleDaemonConnection(ws, env.DB, env, decrement);
        ws.once('close', decrement); // also decrement if auth never completes
      });

    } else {
      // Browser terminal connection — Origin + ticket + access control
      const origin = req.headers['origin'] ?? '';
      if (!validateOrigin(origin, env)) {
        socket.write('HTTP/1.1 403 Forbidden\r\n\r\n');
        socket.destroy();
        return;
      }

      const ticket = url.searchParams.get('ticket');
      if (!ticket) { socket.write('HTTP/1.1 401 Unauthorized\r\n\r\n'); socket.destroy(); return; }

      const payload = verifyJwt(ticket, env.JWT_SIGNING_KEY);
      const ua = (req.headers['user-agent'] ?? '').toLowerCase();
      const isMobile = /iphone|ipad|android|mobile/.test(ua);
      const shareTicket = parseShareWsTicketClaims(payload, serverId);
      if (shareTicket) {
        const now = Date.now();
        if (shareTicket.expiresAt <= now) {
          socket.write(`HTTP/1.1 401 Unauthorized\r\nX-IMCodes-Share-Denial: ${SHARE_REASONS.EXPIRED}\r\n\r\n`);
          socket.destroy();
          return;
        }
        const shareCompanion = parseCompanionTicketClaims(
          shareTicket as unknown as Record<string, unknown>,
          shareTicket.sub,
        );
        if (shareCompanion.kind === 'invalid') {
          socket.write('HTTP/1.1 401 Unauthorized\r\n\r\n');
          socket.destroy();
          return;
        }
        const shareTargetIat = typeof payload?.iat === 'number' ? payload.iat : undefined;
        let shareSessionEpoch = shareTicket.sva ?? 0;
        let coverage: Awaited<ReturnType<typeof resolveShareCoverageFromDb>> = null;
        let shareAccountPodEpoch = 0;
        let shareEpochStabilized = true;
        try {
          for (let attempt = 0; attempt < (shareCompanion.kind === 'companion' ? 2 : 1); attempt++) {
            const beforeAccountEpoch = getAccountRevocationPodEpoch();
            let shareUserAccess: Awaited<ReturnType<typeof loadUserAccess>> = null;
            if (shareCompanion.kind === 'companion') {
              const compCheck = await verifyCompanionAuthorization(env.DB, {
                targetUserId: shareTicket.sub,
                ...shareCompanion.provenance,
                ...(shareTargetIat !== undefined ? { targetIat: shareTargetIat } : {}),
              });
              if (!compCheck.ok) {
                const statusLine = compCheck.denied === AUTH_ERROR_CODES.PASSWORD_CHANGE_REQUIRED
                  || compCheck.reason === 'plugin_denied'
                  || compCheck.reason === 'slot_denied'
                  ? 'HTTP/1.1 403 Forbidden\r\n\r\n'
                  : 'HTTP/1.1 401 Unauthorized\r\n\r\n';
                socket.write(statusLine);
                socket.destroy();
                return;
              }
              shareUserAccess = compCheck.targetAccess;
            } else {
              shareUserAccess = await loadUserAccess(env.DB, shareTicket.sub);
              const shareUserDecision = evaluateUserAccess(shareUserAccess);
              if (!shareUserDecision.ok) {
                socket.write('HTTP/1.1 401 Unauthorized\r\n\r\n');
                socket.destroy();
                return;
              }
              if (shareUserAccess?.passwordMustChange) {
                socket.write('HTTP/1.1 403 Forbidden\r\n\r\n');
                socket.destroy();
                return;
              }
            }
            const epochStale = shareUserAccess !== null && shareUserAccess.sessionsValidAfter > 0 && (
              typeof shareTicket.sva === 'number'
                ? shareUserAccess.sessionsValidAfter > shareTicket.sva
                : shareTicket.issuedAt < shareUserAccess.sessionsValidAfter
            );
            if (epochStale) {
              socket.write('HTTP/1.1 401 Unauthorized\r\n\r\n');
              socket.destroy();
              return;
            }
            shareSessionEpoch = shareUserAccess?.sessionsValidAfter ?? shareSessionEpoch;
            coverage = await resolveShareCoverageFromDb({
              db: env.DB,
              serverId,
              userId: shareTicket.sub,
              target: shareTicket.target,
              now,
            });
            if (!coverage) {
              socket.write(`HTTP/1.1 403 Forbidden\r\nX-IMCodes-Share-Denial: ${SHARE_REASONS.REVOKED}\r\n\r\n`);
              socket.destroy();
              return;
            }
            if (shareCompanion.kind === 'companion' && getAccountRevocationPodEpoch() !== beforeAccountEpoch) {
              shareEpochStabilized = false;
              continue;
            }
            shareEpochStabilized = true;
            shareAccountPodEpoch = beforeAccountEpoch;
            break;
          }
        } catch {
          socket.write('HTTP/1.1 500 Internal Server Error\r\n\r\n');
          socket.destroy();
          return;
        }
        if (
          shareCompanion.kind === 'companion'
          && (!shareEpochStabilized || getAccountRevocationPodEpoch() !== shareAccountPodEpoch)
        ) {
          socket.write('HTTP/1.1 401 Unauthorized\r\n\r\n');
          socket.destroy();
          return;
        }
        // Deliberately NOT single-use, unlike the member ticket below. A share
        // recipient on a flaky connection must be able to reconnect without a
        // round trip to mint a new ticket; `share-ws-ticket-upgrade.test.ts`
        // pins that asymmetry. An audit read the missing `consumeJti` as a
        // replay defect — it is a design decision, and the coverage re-read on
        // every upgrade is what actually bounds a stale ticket.
        if (!WsBridge.find(serverId)?.isDaemonConnected()) {
          daemonPodRebalancer.requestDaemonRebalance(serverId, env.DB);
        }
        const shareCompanionRecord: CompanionCredentialRecord | undefined = shareCompanion.kind === 'companion'
          ? {
              provenance: shareCompanion.provenance,
              ...(shareTargetIat !== undefined ? { targetIssuedAt: shareTargetIat } : {}),
            }
          : undefined;
        wss.handleUpgrade(req, socket, head, (ws) => {
          if (shareCompanionRecord && getAccountRevocationPodEpoch() !== shareAccountPodEpoch) {
            try { ws.close(ACCOUNT_WS_CLOSE_CODE, COMPANION_REVOKED_WS_REASON); } catch { /* ignore */ }
            return;
          }
          WsBridge.get(serverId).handleShareBrowserConnection(ws, shareTicket.sub, env.DB, {
            ticketId: shareTicket.jti,
            target: shareTicket.target,
            snapshot: coverage!,
            isMobile,
            sessionEpoch: shareSessionEpoch,
            ...(shareCompanionRecord ? { companion: shareCompanionRecord } : {}),
          });
        });
        return;
      }

      if (!payload || payload.type !== 'ws-ticket' || payload.sid !== serverId || typeof payload.sub !== 'string' || !payload.sub) {
        socket.write('HTTP/1.1 401 Unauthorized\r\n\r\n'); socket.destroy(); return;
      }

      const compParsed = parseCompanionTicketClaims(payload, payload.sub);
      if (compParsed.kind === 'invalid') {
        socket.write('HTTP/1.1 401 Unauthorized\r\n\r\n'); socket.destroy(); return;
      }

      const jti = payload.jti as string;
      if (!jti || !(await rateLimiter.consumeJtiAsync(jti, 30_000))) {
        socket.write('HTTP/1.1 401 Unauthorized\r\n\r\n'); socket.destroy(); return;
      }

      const userId = payload.sub;
      const targetIat = typeof payload.iat === 'number' ? payload.iat : undefined;
      let sessionsValidAfter = 0;
      const recheckTeamAuth = isEffectiveTeamMembershipPluginActive();
      const maxGroupAuthAttempts = 3;
      let websocketAccess: Awaited<ReturnType<typeof resolveServerWebSocketAccess>> = null;
      let authPodEpoch = 0;
      let authAccountPodEpoch = 0;
      let epochStabilized = true;
      try {
        for (let attempt = 0; attempt < maxGroupAuthAttempts; attempt++) {
          epochStabilized = true;
          const beforeEpoch = getMachineGroupInvalidationPodEpoch();
          const beforeAccountEpoch = getAccountRevocationPodEpoch();

          if (compParsed.kind === 'companion') {
            const compCheck = await verifyCompanionAuthorization(env.DB, {
              targetUserId: userId,
              ...compParsed.provenance,
              ...(targetIat !== undefined ? { targetIat } : {}),
            });
            if (!compCheck.ok) {
              const statusLine = compCheck.denied === AUTH_ERROR_CODES.PASSWORD_CHANGE_REQUIRED
                || compCheck.reason === 'plugin_denied'
                || compCheck.reason === 'slot_denied'
                ? 'HTTP/1.1 403 Forbidden\r\n\r\n'
                : 'HTTP/1.1 401 Unauthorized\r\n\r\n';
              socket.write(statusLine); socket.destroy(); return;
            }
            const epochStale = typeof payload.sva === 'number' && compCheck.targetAccess.sessionsValidAfter > payload.sva;
            if (epochStale) {
              socket.write('HTTP/1.1 401 Unauthorized\r\n\r\n'); socket.destroy(); return;
            }
            sessionsValidAfter = compCheck.targetAccess.sessionsValidAfter;
          } else {
            const access = await loadUserAccess(env.DB, userId);
            const decision = evaluateUserAccess(access, targetIat);
            const epochStale = typeof payload.sva === 'number' && access !== null && access.sessionsValidAfter > payload.sva;
            if (!decision.ok || epochStale) {
              socket.write('HTTP/1.1 401 Unauthorized\r\n\r\n'); socket.destroy(); return;
            }
            if (access?.passwordMustChange) {
              socket.write('HTTP/1.1 403 Forbidden\r\n\r\n'); socket.destroy(); return;
            }
            sessionsValidAfter = access?.sessionsValidAfter ?? 0;
          }

          const candidate = await resolveServerWebSocketAccess(env.DB, serverId, userId);
          if (!candidate) {
            websocketAccess = null;
            if (compParsed.kind === 'companion' && getAccountRevocationPodEpoch() !== beforeAccountEpoch) {
              epochStabilized = false;
              continue;
            }
            break;
          }
          const isStandardGroup = candidate.kind === 'standard' && candidate.role !== 'owner';
          if (recheckTeamAuth && isStandardGroup) {
            if (!machineGroupInvalidationReady(env.DB)) {
              socket.write('HTTP/1.1 503 Service Unavailable\r\n\r\n'); socket.destroy(); return;
            }
            if (getMachineGroupInvalidationPodEpoch() !== beforeEpoch) {
              epochStabilized = false;
              continue;
            }
          }
          if (compParsed.kind === 'companion' && getAccountRevocationPodEpoch() !== beforeAccountEpoch) {
            epochStabilized = false;
            continue;
          }
          websocketAccess = candidate;
          authPodEpoch = beforeEpoch;
          authAccountPodEpoch = beforeAccountEpoch;
          break;
        }
      } catch {
        socket.write('HTTP/1.1 500 Internal Server Error\r\n\r\n'); socket.destroy(); return;
      }
      if (!epochStabilized) {
        socket.write('HTTP/1.1 503 Service Unavailable\r\n\r\n'); socket.destroy(); return;
      }
      if (!websocketAccess) {
        socket.write('HTTP/1.1 403 Forbidden\r\n\r\n'); socket.destroy(); return;
      }
      const companionRecord: CompanionCredentialRecord | undefined = compParsed.kind === 'companion'
        ? {
            provenance: compParsed.provenance,
            ...(targetIat !== undefined ? { targetIssuedAt: targetIat } : {}),
          }
        : undefined;
      if (companionRecord && getAccountRevocationPodEpoch() !== authAccountPodEpoch) {
        socket.write('HTTP/1.1 401 Unauthorized\r\n\r\n'); socket.destroy(); return;
      }
      const standardGroupRole: 'admin' | 'member' | undefined = websocketAccess.kind === 'standard'
        && (websocketAccess.role === 'admin' || websocketAccess.role === 'member')
        ? websocketAccess.role
        : undefined;
      const standardGroupAuthorized = standardGroupRole !== undefined;

      if (!WsBridge.find(serverId)?.isDaemonConnected()) {
        daemonPodRebalancer.requestDaemonRebalance(serverId, env.DB);
      }
      wss.handleUpgrade(req, socket, head, (ws) => {
        if (
          standardGroupAuthorized
          && recheckTeamAuth
          && (getMachineGroupInvalidationPodEpoch() !== authPodEpoch || !machineGroupInvalidationReady(env.DB))
        ) {
          try { ws.close(1008, 'machine_group_authority_changed'); } catch { /* ignore */ }
          return;
        }
        if (companionRecord && getAccountRevocationPodEpoch() !== authAccountPodEpoch) {
          try { ws.close(ACCOUNT_WS_CLOSE_CODE, COMPANION_REVOKED_WS_REASON); } catch { /* ignore */ }
          return;
        }
        WsBridge.get(serverId).handleBrowserConnection(
          ws,
          userId,
          env.DB,
          isMobile,
          websocketAccess?.kind === 'controlled',
          sessionsValidAfter,
          standardGroupAuthorized,
          companionRecord,
          standardGroupRole,
        );
      });
    }
  });
  return wss;
}

function validateOrigin(origin: string, env: Env): boolean {
  // Allow Capacitor native WebView origins (matches CORS middleware)
  const nativeOrigins = ['capacitor://localhost', 'https://localhost', 'http://localhost'];
  if (nativeOrigins.includes(origin)) return true;
  if (!env.ALLOWED_ORIGINS) return env.NODE_ENV === 'development';
  return env.ALLOWED_ORIGINS.split(',').map((s) => s.trim()).includes(origin);
}


// ── Cron ──────────────────────────────────────────────────────────────────────

export function scheduleCrons(env: Env) {
  cron.schedule('*/5 * * * *', () => {
    healthCheckCron(env).catch((err) => logger.error({ err }, 'Health check cron failed'));
    // Clean up expired auth lockout records older than 1 day
    env.DB.exec("DELETE FROM auth_lockout WHERE locked_until < NOW() - INTERVAL '1 day'")
      .catch((err) => logger.error({ err }, 'Auth lockout cleanup failed'));
    // Delete archived cloud memory projections older than 90 days
    memoryPruningCron(env).catch((err) => logger.error({ err }, 'Memory pruning cron failed'));
    runEnrollmentRetention(env.DB)
      .then(({ rows }) => {
        if (rows > 0) logger.info({ rows }, 'Expired controlled-node enrollment rows removed');
      })
      .catch((err) => logger.error({ err }, 'Controlled-node enrollment retention failed'));
    cleanupExpiredAnonymousServers(env.DB)
      .then(({ deletedServers, expiredQrSessions }) => {
        if (deletedServers > 0 || expiredQrSessions > 0) {
          logger.info({ deletedServers, expiredQrSessions }, 'Expired anonymous servers and QR sessions cleaned up');
        }
      })
      .catch((err) => logger.error({ err }, 'Anonymous server cleanup failed'));
  });
  cron.schedule('* * * * *', () => {
    jobDispatchCron(env).catch((err) => logger.error({ err }, 'Job dispatch cron failed'));
    sweepExpiredCapabilityPreActivationOperations(env.DB)
      .catch((err) => logger.error({ err }, 'Capability pre-activation expiry sweep failed'));
    expireCapabilityPendingActivations(env.DB)
      .catch((err) => logger.error({ err }, 'Capability candidate expiry sweep failed'));
    sweepExpiredCapabilityHistory(env.DB)
      .catch((err) => logger.error({ err }, 'Capability retention sweep failed'));
  });
  cron.schedule('0 3 * * *', () => {
    cleanupAuditLog(env.DB)
      .then((deleted) => {
        if (deleted > 0) logger.info({ deleted }, 'Expired audit_log rows removed');
      })
      .catch((err) => logger.error({ err }, 'Audit log cleanup failed'));
  });
  logger.info({}, 'Cron jobs scheduled');
}

// ── Default admin ─────────────────────────────────────────────────────────────

async function ensureDefaultAdmin(db: Database, envConfig: EnvConfig): Promise<void> {
  const row = await db.queryOne<{ cnt: number }>('SELECT COUNT(*) AS cnt FROM users');
  if (row && Number(row.cnt) > 0) return;

  const userId = randomHex(16);
  const password = envConfig.DEFAULT_ADMIN_PASSWORD ?? 'imcodes';
  const passwordHash = await hashPassword(password);
  const now = Date.now();

  await db.execute(
    'INSERT INTO users (id, username, password_hash, display_name, password_must_change, is_admin, status, created_at) VALUES ($1, $2, $3, $4, $5, $6, $7, $8)',
    [userId, 'admin', passwordHash, 'Admin', true, true, 'active', now],
  );

  logger.info({ username: 'admin' }, 'Default admin account created (password_must_change=true)');
}

// ── Startup ───────────────────────────────────────────────────────────────────

export interface InternalWopiListenConfig {
  enabled: boolean;
  host: string;
  port: number;
}

/**
 * Resolve and validate the private internal WOPI listener host & port.
 * Rejects invalid port values or conflicts with the public HTTP server port.
 */
export function resolveInternalWopiListenConfig(
  env: Pick<
    Env,
    'OFFICE_ENGINE' | 'ONLYOFFICE_ENABLED' | 'COLLABORA_ENABLED' | 'COLLABORA_WOPI_INTERNAL_HOST' | 'COLLABORA_WOPI_INTERNAL_PORT'
  >,
  publicPort: number,
  publicHost: string,
): InternalWopiListenConfig {
  if (resolveOfficeEngine(env) !== 'collabora') {
    return { enabled: false, host: '', port: 0 };
  }
  const rawPort = env.COLLABORA_WOPI_INTERNAL_PORT?.trim();
  const portStr = rawPort && rawPort.length > 0
    ? rawPort
    : OFFICE_ENGINE_DEFAULTS.COLLABORA_WOPI_INTERNAL_PORT;
  if (!/^\d+$/.test(portStr)) {
    throw new Error(`Invalid COLLABORA_WOPI_INTERNAL_PORT "${portStr}": expected integer 1..65535`);
  }
  const wopiPort = Number(portStr);
  if (!Number.isInteger(wopiPort) || wopiPort < 1 || wopiPort > 65535) {
    throw new Error(`Invalid COLLABORA_WOPI_INTERNAL_PORT "${portStr}": expected integer 1..65535`);
  }
  if (wopiPort === publicPort) {
    throw new Error(`COLLABORA_WOPI_INTERNAL_PORT (${wopiPort}) conflicts with public server port (${publicPort}) on host "${publicHost}"`);
  }
  const host = env.COLLABORA_WOPI_INTERNAL_HOST?.trim() || OFFICE_ENGINE_DEFAULTS.COLLABORA_WOPI_INTERNAL_HOST;
  return { enabled: true, host, port: wopiPort };
}

type DrainableHttpServer = {
  close: (cb?: (err?: Error) => void) => unknown;
  closeIdleConnections?: () => void;
  closeAllConnections?: () => void;
};

/**
 * Terminate upgraded WebSocket clients and drain HTTP servers within a bounded grace window
 * so active daemon/browser sockets never hang shutdown before `db.close()` and `process.exit(0)`.
 */
export const SERVER_MACHINE_HTTP_REQUEST_TIMEOUT_MS =
  Math.max(REMOTE_EXEC_MAX_TIMEOUT_MS, COMPUTER_USE_SHELL_SESSION1_MAX_TIMEOUT_MS) + 60_000;

export function configureServerHttpTimeouts(server: { requestTimeout?: number }): void {
  server.requestTimeout = SERVER_MACHINE_HTTP_REQUEST_TIMEOUT_MS;
}

export async function closeHttpServersWithBoundedDrain(params: {
  httpServer: DrainableHttpServer;
  wopiHttpServer?: DrainableHttpServer | null;
  wss?: WebSocketServer | null;
  drainTimeoutMs?: number;
}): Promise<void> {
  const { httpServer, wopiHttpServer, wss } = params;
  const drainTimeoutMs = params.drainTimeoutMs ?? 1500;

  if (wss) {
    for (const client of wss.clients) {
      try {
        client.terminate();
      } catch { /* ignore */ }
    }
    try {
      wss.close();
    } catch { /* ignore */ }
  }

  const servers: DrainableHttpServer[] = [httpServer, ...(wopiHttpServer ? [wopiHttpServer] : [])];
  for (const srv of servers) {
    try {
      srv.closeIdleConnections?.();
    } catch { /* ignore */ }
  }

  const closeAll = Promise.all(
    servers.map(
      (srv) =>
        new Promise<void>((resolve) => {
          try {
            srv.close(() => resolve());
          } catch {
            resolve();
          }
        }),
    ),
  ).then(() => undefined);

  let timer: ReturnType<typeof setTimeout> | undefined;
  const deadline = new Promise<void>((resolve) => {
    timer = setTimeout(() => {
      for (const srv of servers) {
        try {
          srv.closeAllConnections?.();
        } catch { /* ignore */ }
      }
      resolve();
    }, drainTimeoutMs);
    timer.unref?.();
  });

  await Promise.race([closeAll, deadline]);
  if (timer !== undefined) clearTimeout(timer);
}

async function main() {
  const envConfig = loadEnv();


  if (!envConfig.JWT_SIGNING_KEY || Buffer.byteLength(envConfig.JWT_SIGNING_KEY, 'utf8') < 32) {
    console.error('FATAL: JWT_SIGNING_KEY must be at least 32 bytes');
    process.exit(1);
  }

  const db = createDatabase(envConfig.DATABASE_URL);
  const env: Env = { ...envConfig, DB: db };

  const bindHost = env.BIND_HOST ?? '0.0.0.0';
  const port = parseInt(env.PORT ?? '19138', 10);

  if (bindHost === '0.0.0.0') {
    logger.warn({}, 'Server is listening on 0.0.0.0 — ensure TLS is terminated by a reverse proxy');
  }
  if (!env.TRUSTED_PROXIES?.trim()) {
    logger.warn({}, 'TRUSTED_PROXIES is empty; if this server is behind an ingress, set TRUSTED_PROXIES to the ingress CIDR (or configure REAL_IP_HEADER) so client IP handling is not collapsed to the proxy');
  }
  if (!env.ALLOWED_ORIGINS && env.NODE_ENV !== 'development') {
    logger.error({}, 'ALLOWED_ORIGINS not set — all browser WebSocket connections will be rejected. Set ALLOWED_ORIGINS for production use.');
  } else if (!env.ALLOWED_ORIGINS) {
    logger.warn({}, 'ALLOWED_ORIGINS not set — Origin check disabled (dev mode)');
  }

  const enterprisePlugin = await loadEnterpriseServerPlugin();
  const migrationOptions = buildStartupMigrationOptions(env, enterprisePlugin);
  await applyOrVerifyStartupMigrations(db, env, migrationOptions, enterprisePlugin);
  if (env.BOT_ENCRYPTION_KEY?.trim()) {
    const aliasMigration = await migratePlaintextAliasesToEncrypted(db, env.BOT_ENCRYPTION_KEY);
    if (aliasMigration.migrated > 0 || aliasMigration.skipped > 0) {
      logger.info(
        { migrated: aliasMigration.migrated, skipped: aliasMigration.skipped },
        'Migrated plaintext user aliases to encrypted storage',
      );
    }
  } else {
    logger.warn({}, 'BOT_ENCRYPTION_KEY not set — skipping plaintext user alias encryption migration');
  }
  await ensureDefaultAdmin(db, envConfig);
  await initializeAuthNonceCleanup(db);
  startR2RelayCleanup(envConfig);

  const machineGroupInvalidation = new MachineGroupInvalidationRuntime(
    db, (scope) => applyMachineGroupInvalidation(db, scope), failClosedMachineGroupConnections,
    envConfig.DATABASE_URL, (error) => logger.error({ error }, 'Machine group invalidation failed closed'),
  );
  await machineGroupInvalidation.start();
  await globalTaskHub.start(envConfig.DATABASE_URL, db);
  // Listener setup runs asynchronously with bounded connect/LISTEN timeouts so
  // startup HTTP readiness is never delayed if the dedicated LISTEN socket stalls.
  void daemonPodRebalancer.start(envConfig.DATABASE_URL, db);
  startQuickCollabFanInSweeper(db);
  await Promise.all([
    remoteVoiceHub.refreshServerSharedProviders(db),
    remoteVoiceHub.refreshServerAsrServices(db, env),
  ]);

  const podId = getPodIdentity();
  defaultPortForwardRouter.configure({
    podId,
    clusterStore: new PostgresPortForwardClusterStore(db, envConfig.DATABASE_URL),
    lookupBridge: (serverId) => WsBridge.find(serverId),
  });
  await defaultPortForwardRouter.startCluster();
  const clusterPubSub = resolveClusterPubSubBusForStartup(
    db,
    envConfig.DATABASE_URL,
    getClusterPubSubBus(),
  );
  const fallbackClusterBus = clusterPubSub.fallbackBus;
  if (fallbackClusterBus) {
    await fallbackClusterBus.start(podId);
  }
  await WsBridge.startRemoteDesktopIceUpdateCluster({ bus: clusterPubSub.bus, podId });
  await WsBridge.startRemoteDesktopControlCluster({ bus: clusterPubSub.bus, podId });
  await startMobileAssistantCluster({ bus: clusterPubSub.bus, podId });
  const guestOutboxAdapter = new PostgresRemoteDesktopGuestOutboxDeliveryAdapter(
    db,
    (serverId) => WsBridge.remoteDesktopGuestOutboxTarget(serverId),
  );
  const guestDueWorker = new RemoteDesktopGuestDueWorker(
    db,
    `${podId}:remote-desktop-due`,
    (error) => logger.error({ error, podId }, 'Remote desktop due worker failed'),
  );
  const guestOutboxWorker = new RemoteDesktopGuestOutboxWorker(
    db,
    podId,
    guestOutboxAdapter,
    new PostgresRemoteDesktopGuestOutboxListener(envConfig.DATABASE_URL),
    (error) => logger.error({ error, podId }, 'Remote desktop outbox worker failed'),
    (event, latencyMs) => logger.warn({
      eventId: event.id,
      effect: event.effect,
      hostId: event.hostId,
      latencyMs,
    }, 'Remote desktop guest effect exceeded delivery SLO'),
  );
  const guestBackgroundRuntime = new RemoteDesktopGuestBackgroundRuntime(
    guestDueWorker,
    guestOutboxWorker,
  );
  const managementPrivacyWorker = new RemoteDesktopManagementPrivacyWorker(
    db,
    (error) => logger.error({ error, podId }, 'Remote desktop privacy worker failed'),
  );
  setRemoteDesktopManagementPrivacyDispatcher((command) => (
    WsBridge.dispatchRemoteDesktopManagementPrivacyCluster(command)
  ));
  setRemoteDesktopPendingRouteCancellationDispatcher((command) => (
    WsBridge.dispatchRemoteDesktopPendingRouteCancellationCluster(command)
  ));
  setRemoteDesktopShellLaunchContextDispatcher(
    WsBridge.remoteDesktopShellLaunchContextDispatcher(),
  );
  WsBridge.setRemoteDesktopReconnectRevalidator(async (serverId, preserveRoutes) => {
    await reconcileRemoteDesktopEndpointOnReconnect(db, serverId, preserveRoutes);
    guestOutboxWorker.wake();
  });
  await guestBackgroundRuntime.start();
  managementPrivacyWorker.start();

  import('./util/memory-noise-cleanup.js').then(({ purgeRemoteMemoryNoiseProjections }) =>
    purgeRemoteMemoryNoiseProjections(db).catch((err) => logger.warn({ err }, 'Remote memory-noise cleanup failed (non-fatal)'))
  ).catch(() => {});

  // Backfill embeddings for projections that don't have one yet (idempotent)
  import('./util/embedding.js').then(({ backfillEmbeddings }) =>
    backfillEmbeddings(db).catch((err) => logger.warn({ err }, 'Embedding backfill failed (non-fatal)'))
  ).catch(() => {});

  const app = buildApp(env);

  // serve() returns the http.Server — attach WS upgrade to same server
  const httpServer = serve({ fetch: app.fetch, port, hostname: bindHost }, (info) => {
    logger.info({ port: info.port, host: bindHost }, 'IM.codes server started');
    scheduleCrons(env);
  });
  configureServerHttpTimeouts(httpServer as unknown as { requestTimeout?: number });

  // Start private internal WOPI listener when Collabora is enabled so allowDownload=false
  // backend GetFile traffic arrives on a non-public ingress never routed by Caddy.
  let wopiHttpServer: ReturnType<typeof serve> | null = null;
  const wopiListen = resolveInternalWopiListenConfig(env, port, bindHost);
  if (wopiListen.enabled) {
    const internalWopiApp = buildInternalWopiApp(env);
    wopiHttpServer = serve({ fetch: internalWopiApp.fetch, port: wopiListen.port, hostname: wopiListen.host }, (info) => {
      logger.info({ port: info.port, host: wopiListen.host }, 'Internal WOPI ingress started');
    });
  }

  const wss = setupWebSocketUpgrade(httpServer as unknown as import('node:http').Server, env);
  // Every replica closes the live connections of accounts that were disabled (on any replica) within a few seconds.
  const stopAccountWatch = startAccountConnectionWatch(db, undefined, env);
  const stopSessionIdentityNotify = startSessionIdentityNotifyListener(db, env);
  const stopOrgUnitsNotify = startOrgUnitsNotifyListener(db, env);
  const stopOrgDispatchesNotify = startOrgDispatchesNotifyListener(db, env);
  const stopImportantMemoriesNotify = startImportantMemoriesNotifyListener(env);
  const stopKnowledgeMountsNotify = startKnowledgeMountsNotifyListener(env);
  startCouncilVoteTimeoutSweeper(db);

  // Graceful shutdown — terminate the embedding worker so it doesn't keep
  // the process alive after SIGTERM (k8s rolling restart, docker stop, etc).
  const shutdown = async (signal: string) => {
    logger.info({ signal }, 'Shutting down — closing background workers');
    // Keep reconnects fail-closed while pollers drain; a null hook means the
    // embedded/test mode where no durable outbox runtime is configured.
    WsBridge.setRemoteDesktopReconnectRevalidator(async () => {
      throw new Error('remote_desktop_outbox_shutting_down');
    });
    setRemoteDesktopManagementPrivacyDispatcher(null);
    setRemoteDesktopPendingRouteCancellationDispatcher(null);
    setRemoteDesktopShellLaunchContextDispatcher(null);
    stopAccountWatch();
    stopSessionIdentityNotify();
    stopOrgUnitsNotify();
    stopOrgDispatchesNotify();
    stopImportantMemoriesNotify();
    stopKnowledgeMountsNotify();
    stopCouncilVoteTimeoutSweeper();
    await defaultPortForwardRouter.stopCluster();
    await WsBridge.stopRemoteDesktopIceUpdateCluster();
    await WsBridge.stopRemoteDesktopControlCluster();
    await stopMobileAssistantCluster();
    if (fallbackClusterBus) {
      await fallbackClusterBus.stop();
    }
    await globalTaskHub.stop();
    await daemonPodRebalancer.stop();
    pushStreamHub.stop();
    remoteVoiceHub.stop();
    await machineGroupInvalidation.stop();
    await managementPrivacyWorker.stop();
    try {
      await guestBackgroundRuntime.stop();
    } catch (err) {
      logger.warn({ err }, 'Remote desktop background worker shutdown failed (non-fatal)');
    }
    try {
      await shutdownEmbeddingPool();
    } catch (err) {
      logger.warn({ err }, 'Embedding pool shutdown failed (non-fatal)');
    }
    try {
      await flushAllSessionTextTailCacheWrites(db);
    } catch (err) {
      logger.warn({ err }, 'Session text tail cache flush failed (non-fatal)');
    }
    await closeHttpServersWithBoundedDrain({
      httpServer: httpServer as unknown as DrainableHttpServer,
      wopiHttpServer: wopiHttpServer as unknown as DrainableHttpServer | null,
      wss,
    });
    await shutdownMachineExecAuditAndDatabase(db, {
      auditTimeoutMs: MACHINE_EXEC_AUDIT_SHUTDOWN_TIMEOUT_MS,
      dbCloseTimeoutMs: MACHINE_EXEC_AUDIT_SHUTDOWN_TIMEOUT_MS,
    });
    process.exit(0);
  };
  process.once('SIGTERM', () => void shutdown('SIGTERM'));
  process.once('SIGINT', () => void shutdown('SIGINT'));
}

export function buildStartupMigrationOptions(
  env: Partial<EnvConfig>,
  enterprisePlugin: Awaited<ReturnType<typeof loadEnterpriseServerPlugin>>,
): {
  extraDirs?: string[];
  requireEnterpriseMigrations?: boolean;
} {
  const extraMigrationDirs = dedupeMigrationDirs([
    env.IMCODES_ENTERPRISE_MIGRATIONS_DIR,
    enterprisePlugin?.migrationsDir,
  ]);
  const requireEnterpriseMigrations = Boolean(
    enterprisePlugin || (env.IMCODES_ENTERPRISE_SERVER_ENTRY && env.IMCODES_ENTERPRISE_SERVER_ENTRY.trim().length > 0),
  );
  return {
    ...(extraMigrationDirs.length > 0 ? { extraDirs: extraMigrationDirs } : {}),
    ...(requireEnterpriseMigrations ? { requireEnterpriseMigrations: true } : {}),
  };
}

export async function applyOrVerifyStartupMigrations(
  db: Database,
  env: Partial<EnvConfig>,
  migrationOptions: {
    extraDirs?: string[];
    requireEnterpriseMigrations?: boolean;
    publicDir?: string;
  },
  enterprisePlugin: Awaited<ReturnType<typeof loadEnterpriseServerPlugin>>,
): Promise<number> {
  if (isAutoMigrateEnabled(env)) {
    await runMigrations(db, migrationOptions);
  } else {
    await verifyMigrationsUpToDate(db, migrationOptions);
  }
  return checkEnterpriseSchemaAtStartup(db, enterprisePlugin);
}

export function registerUnhandledRejectionGuard(
  target: Pick<NodeJS.Process, 'on'> = process,
): void {
  target.on('unhandledRejection', (reason) => {
    logger.error({ err: reason }, 'Unhandled promise rejection');
  });
}

// Only start the server when run directly (not when imported by tests)
const isMain = import.meta.url === new URL(process.argv[1], 'file://').href ||
  import.meta.url === `file://${process.argv[1]}`;

if (isMain) {
  registerUnhandledRejectionGuard();
  main().catch((err) => {
    console.error('[startup] Fatal error:', err);
    process.exit(1);
  });
}
