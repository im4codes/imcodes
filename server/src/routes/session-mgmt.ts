import { Hono, type Context } from 'hono';
import { TRANSPORT_STOP_QUEUE_FIELDS } from '../../../shared/transport-queue-types.js';
import type { Env } from '../env.js';
import type { Database } from '../db/client.js';
import { getServerById, getDbSessionByName, getDbSessionsByServer, getSubSessionById, getSubSessionsByServer, getUserPref, setUserPref, upsertDbSession, deleteDbSession, updateSessionLabel, updateProjectName, updateSession, updateSessionTransportConfigCas, updateSubSession, type DbSession } from '../db/queries.js';
import { requireAuth } from '../security/authorization.js';
import type { ServerRole } from '../security/authorization.js';
import { daemonScopeFailure, isSharedOrContributedServer, resolveDaemonCallerAuthority } from '../security/daemon-scope.js';
import { randomHex } from '../security/crypto.js';
import { logAudit } from '../security/audit.js';
import { WsBridge } from '../ws/bridge.js';
import { daemonPodRebalancer } from '../ws/daemon-pod-rebalance.js';
import logger from '../util/logger.js';
import {
  deriveShareTransitionKey,
  listActiveSharesForUser,
  shareTargetFromSessionName,
  writeShareAuditEvent,
  type EffectiveCoverage,
  type ShareAuditActionType,
  type ShareDenialReason,
  type ShareTarget,
} from '../db/tab-sharing.js';
import type { AppliedSessionRestartState, SessionRestartRelayResult } from '../../../shared/session-restart-contract.js';
import {
  resolveHttpShareAccess,
  resolveHttpShareAccessForCoveredSession,
  resolveServerMemberAccessOrShareDeny,
  type HttpShareAccess,
} from './share-http-auth.js';
import { buildCoversSessionPredicate, resolveCoveredSessionNames } from '../share/covered-sessions.js';
import { buildHttpSharedActor, isWholeServerShareAccess } from '../share/http-shared-actor.js';
import { extractCommittedTransportConfigVersion } from './transport-config-version.js';
import { evaluateP2pSendTargetScope } from '../share/p2p-send-scope.js';
import { IMCODES_POD_HEADER } from '../../../shared/http-header-names.js';
import {
  WORKER_SESSION_SNAPSHOT_INCOMPLETE_REASON,
  WORKER_SESSION_SNAPSHOT_ROUTE_SEGMENT,
  buildWorkerSessionSnapshotCompleteResponse,
  buildWorkerSessionSnapshotIncompleteResponse,
  normalizeWorkerSessionRows,
  normalizeWorkerSubSessionRows,
} from '../../../shared/worker-session-snapshot.js';
import { evaluateSharedCommandRateLimit } from '../share/share-rate-limit.js';
import {
  allocateSupervisionDefaultsRevision,
  dispatchSupervisionDefaultsPush,
  withOwnerSupervisionPrefsTransaction,
} from '../util/supervision-defaults-sync.js';
import {
  SUPERVISION_AUDIT_ACTIONS,
  SUPERVISION_AUDIT_ACTOR_KINDS,
} from '../../../shared/supervision-audit.js';
import { recordSupervisionDefaultsAudit } from '../util/supervision-defaults-audit.js';
import { getPodIdentity } from '../util/pod-identity.js';
import { getSessionRuntimeType, isSessionAgentType } from '../../../shared/agent-types.js';
import { isDelegationReplyCapableAgentType } from '../../../shared/agent-delegation.js';
import {
  PEER_AUDIT_UNKNOWN_IDENTITY,
  resolvePeerAuditNormalizedModelId,
  resolvePeerAuditProviderFamily,
} from '../../../shared/peer-audit.js';
import {
  buildSupervisionExecutionCapabilityId,
  normalizeSupervisionExecutionModel,
} from '../../../shared/supervision-execution-pool.js';
import {
  doesSharedContextBackendSupportPresets,
  normalizeSharedContextRuntimeBackend,
} from '../../../shared/shared-context-runtime-config.js';
import { DAEMON_COMMAND_TYPES } from '../../../shared/daemon-command-types.js';
import {
  ASK_ANSWER_ACK_CAPABILITY_V1,
  ASK_ANSWER_ACK_ERRORS,
  ASK_ANSWER_COMMAND,
  ASK_ANSWER_MAX_BYTES,
  ASK_ANSWER_QUESTION_BINDING_CAPABILITY_V1,
} from '../../../shared/ask-answer.js';
import { COMMAND_ACK_ERROR_DUPLICATE_COMMAND_ID } from '../../../shared/ack-protocol.js';
import { normalizeOriginUrl, verifyPushReplyBinding } from './push.js';
import { isKnownTestSessionLike } from '../../../shared/test-session-guard.js';
import { sanitizeProjectName } from '../../../shared/sanitize-project-name.js';
import {
  SESSION_GROUP_CLONE_CAPABILITY_V1,
  SESSION_GROUP_CLONE_MSG,
  mainSessionNameForProjectSlug,
  type SessionGroupCloneErrorCode,
} from '../../../shared/session-group-clone.js';
import { GIT_REMOTE_CLONE_CAPABILITY_V1 } from '../../../shared/git-remote-url.js';
import { ADMIN_OR_OWNER_REQUIRED_REASON, shareCancelDispatchDenial } from '../../../shared/tab-sharing.js';
import {
  OWNER_MACHINE_AUTHORITY_FIELD,
  SHARED_MACHINE_AUTHORITY_FIELD,
  TURN_AUTHORITY_REVOKE_CAPABILITY_V1,
} from '../../../shared/shared-machine-authority.js';
import {
  issueOwnerMachineAuthorityForSession,
  issueSharedMachineAuthorityForSession,
  revokeTurnAuthorityGrantByToken,
} from '../share/shared-machine-authority.js';
import {
  SUPERVISION_AUTO_RESOLVE_ERROR,
  SUPERVISION_AUTO_RESOLVE_MSG,
} from '../../../shared/supervision-auto-resolve.js';
import {
  EXECUTION_POOL_SWITCH_MODELS_MSG,
  applyExecutionPoolModelSwitches,
  buildDirectSessionSwitchEntries,
  validateExecutionPoolBatchSwitchRequest,
  type ExecutionPoolSessionSwitchResult,
} from '../../../shared/execution-pool-mcp.js';
import { evaluateSupervisionAutomationPoolGate } from '../../../shared/supervision-execution-pool.js';
import {
  SUPERVISION_AUDIT_SOURCE_TOOL_NAMES,
  sanitizeSupervisionDefaultsAuditSource,
} from '../../../shared/supervision-audit.js';
import {
  buildTransportConfigWithSupervision,
  canSessionRoleOwnAutomaticSupervision,
  embedSessionSupervisionSnapshot,
  extractSessionSupervisionSnapshot,
  hasInvalidSessionSupervisionSnapshot,
  isSupportedSupervisionTargetSessionType,
  normalizeSupervisorDefaultConfig,
  parseSupervisorDefaultConfig,
  parseSupervisorDefaultsJson,
  parseSupervisorServerOverrideJson,
  parseSessionSupervisionSnapshot,
  resolveEffectiveSupervisorDefaults,
  SHARED_HOST_ACCOUNT_DEFAULTS_FORBIDDEN_REASON,
  SHARED_PARTICIPANT_ACCOUNT_DEFAULTS_FORBIDDEN_REASON,
  SUPERVISION_DEFAULTS_SCOPE,
  SUPERVISION_MODE,
  SUPERVISION_USER_DEFAULT_PREF_KEY,
  formatAccountDefaultsDowngradeNotice,
  supervisorServerOverridePrefKey,
  type SessionSupervisionSnapshot,
  evaluateAutomaticSupervisionEnablement,
} from '../../../shared/supervision-config.js';
import {
  denyIdentityServerAccess,
  handleSessionIdentityDelete,
  handleSessionIdentityGet,
  handleSessionIdentityPut,
  type SessionIdentityCanonicalScopeKey,
} from './session-identity-http.js';
import { SESSION_IDENTITY_SCOPES, sessionIdentitySessionKey } from '../../../shared/session-identity.js';

export const sessionMgmtRoutes = new Hono<{ Bindings: Env; Variables: { userId: string; role: string; keyId?: string } }>();

/**
 * POST /api/server/:id/session/start
 * POST /api/server/:id/session/stop
 * POST /api/server/:id/session/cancel
 * POST /api/server/:id/session/send
 *
 * All commands are relayed to the daemon via WsBridge (JSON over WebSocket).
 * The daemon interprets and executes the session operation locally.
 *
 * Permission model:
 * - start/stop: requires owner | admin
 * - send/cancel: requires owner | admin | member
 */

// Apply auth middleware globally to all session routes
sessionMgmtRoutes.use('/*', requireAuth());
sessionMgmtRoutes.use('/:id/*', async (c, next) => {
  if (c.get('authServerId' as never)) {
    const authority = await resolveDaemonCallerAuthority(c, {
      denyParticipant: true,
      denySharedHostAbsentAuthority: false,
      targetServerId: c.req.param('id')!,
      allowOwnerCrossServer: false,
    });
    if (!authority.ok) return daemonScopeFailure(c, authority);
  }
  await next();
  return;
});

function parseStoredTransportConfig(value: Record<string, unknown> | string | null): Record<string, unknown> | null {
  if (value && typeof value === 'object' && !Array.isArray(value)) return value;
  if (typeof value !== 'string') return null;
  try {
    const parsed = JSON.parse(value) as unknown;
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
      ? parsed as Record<string, unknown>
      : null;
  } catch {
    return null;
  }
}

// ── Session persistence (daemon syncs these) ───────────────────────────────

/** GET /api/server/:id/session-snapshot — paired daemon startup snapshot with trust metadata */
sessionMgmtRoutes.get(`/:id/${WORKER_SESSION_SNAPSHOT_ROUTE_SEGMENT}`, async (c) => {
  const userId = c.get('userId' as never) as string;
  const serverId = c.req.param('id')!;
  const access = await resolveServerMemberAccessOrShareDeny(c.env.DB, { serverId, userId });
  if (!access.ok) return c.json({ error: 'forbidden', reason: access.reason }, 403);

  try {
    const [allSessions, subSessions] = await Promise.all([
      getDbSessionsByServer(c.env.DB, serverId),
      // Session-mgmt snapshot listing: exclude ephemeral execution clones (default).
      getSubSessionsByServer(c.env.DB, serverId, { includeExecutionClones: false }),
    ]);
    const sessions = allSessions.filter((s) => !s.name.startsWith('deck_sub_'));
    const normalizedSessions = normalizeWorkerSessionRows(sessions);
    const normalizedSubSessions = normalizeWorkerSubSessionRows(subSessions);
    if (!normalizedSessions.ok || !normalizedSubSessions.ok) {
      logger.warn({
        serverId,
        sessionIssues: normalizedSessions.issues,
        subSessionIssues: normalizedSubSessions.issues,
      }, 'session snapshot contains invalid rows');
      return c.json(buildWorkerSessionSnapshotIncompleteResponse({
        serverId,
        reason: WORKER_SESSION_SNAPSHOT_INCOMPLETE_REASON.INVALID_ROW,
      }), 503);
    }

    return c.json(buildWorkerSessionSnapshotCompleteResponse({
      serverId,
      sessions: normalizedSessions.rows,
      subSessions: normalizedSubSessions.rows,
    }));
  } catch (err) {
    logger.warn({ err, serverId }, 'session snapshot query failed');
    return c.json(buildWorkerSessionSnapshotIncompleteResponse({
      serverId,
      reason: WORKER_SESSION_SNAPSHOT_INCOMPLETE_REASON.QUERY_FAILED,
    }), 503);
  }
});

/** GET /api/server/:id/sessions — list all sessions for a server (used by daemon on startup) */
sessionMgmtRoutes.get('/:id/sessions', async (c) => {
  const userId = c.get('userId' as never) as string;
  const serverId = c.req.param('id')!;
  const access = await resolveServerMemberAccessOrShareDeny(c.env.DB, { serverId, userId });
  if (!access.ok) return c.json({ error: 'forbidden', reason: access.reason }, 403);

  const all = await getDbSessionsByServer(c.env.DB, serverId);
  const bridge = WsBridge.find?.(serverId);
  const sessions = all
    .filter((s) => !s.name.startsWith('deck_sub_'))
    .map((s) => {
      const liveState = bridge?.getLiveMainSessionStateForGlobalTask?.(s.name);
      return liveState && liveState !== s.state ? { ...s, state: liveState } : s;
    });
  return c.json({ sessions });
});

async function resolveDaemonOrAdminMemberPersistAccess(
  c: Context<{ Bindings: Env; Variables: { userId: string; role: string } }>,
  serverId: string,
  userId: string,
): Promise<{ ok: true } | { ok: false; status: 403; reason: ShareDenialReason | 'not_authorized_for_server' | 'forbidden'; isShare: boolean }> {
  if (c.get('authServerId' as never)) return { ok: true };
  const access = await resolveHttpShareAccess(c.env.DB, {
    serverId,
    userId,
    target: { kind: 'server', serverId },
  });
  if (access.actor.kind === 'share') {
    return { ok: false, status: 403, reason: 'share-direct-surface-denied', isShare: true };
  }
  if (access.actor.kind !== 'server-member') {
    return { ok: false, status: 403, reason: 'not_authorized_for_server', isShare: false };
  }
  if (access.membership !== 'owner' && access.membership !== 'admin') {
    return { ok: false, status: 403, reason: 'forbidden', isShare: false };
  }
  return { ok: true };
}

function isServerManagerMemberAccess(access: HttpShareAccess): boolean {
  if (access.actor.kind !== 'server-member') return false;
  if (access.membership === 'owner' || access.membership === 'admin') return true;
  if (access.membership === 'member' || access.membership === 'none') return false;
  return access.actor.effectiveActorRole === 'server-manager';
}

function checkCoveredSessionManagerOrParticipantAccess(
  c: Context<{ Bindings: Env; Variables: { userId: string; role: string; keyId?: string } }>,
  access: HttpShareAccess,
): Response | null {
  if (access.actor.kind === 'none') {
    return c.json({ error: 'forbidden', reason: 'not_authorized_for_server' }, 403);
  }
  if (access.actor.kind === 'share') {
    if (access.actor.effectiveActorRole !== 'participant') {
      return c.json({ error: 'forbidden', reason: 'share-role-denied' }, 403);
    }
    return null;
  }
  if (!isServerManagerMemberAccess(access)) {
    return c.json({ error: 'forbidden', reason: ADMIN_OR_OWNER_REQUIRED_REASON }, 403);
  }
  return null;
}

/** PUT /api/server/:id/sessions/:name — upsert a session record (daemon → DB) */
sessionMgmtRoutes.put('/:id/sessions/:name', async (c) => {
  const userId = c.get('userId' as never) as string;
  const serverId = c.req.param('id')!;
  const sessionName = c.req.param('name')!;
  const persistAccess = await resolveDaemonOrAdminMemberPersistAccess(c, serverId, userId);

  let body: Record<string, unknown>;
  try {
    body = await c.req.json() as Record<string, string>;
  } catch {
    if (!persistAccess.ok) {
      return c.json(
        persistAccess.reason === 'forbidden'
          ? { error: 'forbidden' }
          : { error: 'forbidden', reason: persistAccess.reason },
        403,
      );
    }
    return c.json({ error: 'invalid_json' }, 400);
  }
  if (!persistAccess.ok) {
    return c.json(
      persistAccess.reason === 'forbidden' ? { error: 'forbidden' } : { error: 'forbidden', reason: persistAccess.reason },
      403,
    );
  }

  const {
    projectName,
    projectRole,
    agentType,
    agentVersion,
    projectDir,
    state,
    label,
    runtimeType,
    providerId,
    providerSessionId,
    description,
    requestedModel,
    activeModel,
    effort,
    transportConfig,
    serviceTier,
  } = body;
  if (!projectName || !projectRole || !agentType || !projectDir || !state) {
    return c.json({ error: 'missing_fields' }, 400);
  }
  if (isKnownTestSessionLike({
    name: sessionName,
    projectName: String(projectName),
    projectDir: String(projectDir),
  })) {
    return c.json({ ok: true, ignored: 'test_session' });
  }

  const bridge = WsBridge.find?.(serverId);
  const liveBridgeState = bridge?.getAuthoritativeMainSessionStateForPersistence?.(sessionName);
  const effectiveState = liveBridgeState ?? String(state);
  bridge?.invalidatePersistedMainSessionState?.(sessionName);

  await upsertDbSession(
    c.env.DB,
    randomHex(16),
    serverId,
    sessionName,
    String(projectName),
    String(projectRole),
    String(agentType),
    String(projectDir),
    effectiveState,
    typeof label === 'string' && label.trim() ? label.trim() : null,
    typeof agentVersion === 'string' ? agentVersion : null,
    typeof runtimeType === 'string' ? runtimeType : null,
    typeof providerId === 'string' ? providerId : null,
    typeof providerSessionId === 'string' ? providerSessionId : null,
    typeof description === 'string' ? description : null,
    typeof requestedModel === 'string' ? requestedModel : null,
    typeof activeModel === 'string' ? activeModel : null,
    typeof effort === 'string' ? effort : null,
    transportConfig && typeof transportConfig === 'object' ? transportConfig as Record<string, unknown> : null,
    typeof serviceTier === 'string' ? serviceTier : null,
  );
  WsBridge.get(serverId).invalidateSessionAgentTypeCache?.(sessionName);
  bridge?.reconcilePersistedMainSessionStateFromRest?.(
    c.env.DB,
    sessionName,
    effectiveState,
    String(state),
    String(projectRole),
  );
  return c.json({ ok: true });
});

/** PATCH /api/server/:id/sessions/:name/label — update display label (web client) */
sessionMgmtRoutes.patch('/:id/sessions/:name/label', async (c) => {
  const userId = c.get('userId' as never) as string;
  const serverId = c.req.param('id')!;
  const sessionName = c.req.param('name')!;
  const target = shareTargetFromSessionName(serverId, sessionName);
  if (!target || target.kind === 'server') return c.json({ error: 'invalid_session' }, 400);
  const access = await resolveHttpShareAccessForCoveredSession(c.env.DB, { serverId, userId, target });
  const denied = checkCoveredSessionManagerOrParticipantAccess(c, access);
  if (denied) return denied;

  let body: { label?: string | null };
  try {
    body = await c.req.json() as { label?: string | null };
  } catch {
    return c.json({ error: 'invalid_json' }, 400);
  }

  const label = typeof body.label === 'string' && body.label.trim() ? body.label.trim() : null;
  await updateSessionLabel(c.env.DB, serverId, sessionName, label);
  const sharedActorNow = Date.now();
  const sharedActor = access.actor.kind === 'share' && access.actor.coverage
    ? await buildHttpSharedActor(c.env.DB, {
        userId,
        coverage: access.actor.coverage,
        actionId: `session-label-${sharedActorNow}`,
        now: sharedActorNow,
        origin: isWholeServerShareAccess(access) ? 'shared-server' : 'shared-tab',
      })
    : null;
  try {
    WsBridge.get(serverId).sendToDaemon(JSON.stringify({
      type: 'session.relabel',
      sessionName,
      label,
      ...(sharedActor ? { sharedActor } : {}),
    }));
  } catch (err) {
    logger.warn({ serverId, sessionName, err }, 'WsBridge session relabel relay failed');
  }
  return c.json({ ok: true });
});

/** PATCH /api/server/:id/sessions/:name/supervision — scoped supervision control without generic settings access. */
sessionMgmtRoutes.patch('/:id/sessions/:name/supervision', async (c) => {
  const userId = c.get('userId' as never) as string;
  const serverId = c.req.param('id')!;
  const sessionName = c.req.param('name')!;
  const target = shareTargetFromSessionName(serverId, sessionName);
  if (!target || target.kind === 'server') return c.json({ error: 'invalid_session' }, 400);

  let body: {
    supervision?: unknown;
    actionId?: unknown;
    nonDeveloperAutoCollaboration?: unknown;
  };
  try {
    body = await c.req.json() as typeof body;
  } catch {
    return c.json({ error: 'invalid_json' }, 400);
  }
  const proposed = parseSessionSupervisionSnapshot(body.supervision);
  if (!proposed) return c.json({ error: 'invalid_supervision' }, 400);
  if (
    body.nonDeveloperAutoCollaboration != null
    && body.nonDeveloperAutoCollaboration !== 'on'
    && body.nonDeveloperAutoCollaboration !== 'off'
  ) {
    return c.json({ error: 'invalid_supervision' }, 400);
  }
  const rawNonDevIntent = body.nonDeveloperAutoCollaboration ?? proposed.nonDeveloperAutoCollaboration;
  if (
    (rawNonDevIntent === 'off' && proposed.mode !== SUPERVISION_MODE.OFF)
    || (rawNonDevIntent === 'on' && proposed.mode === SUPERVISION_MODE.OFF)
  ) {
    return c.json({ error: 'invalid_supervision' }, 400);
  }
  const nonDevIntent: 'on' | 'off' | undefined = rawNonDevIntent === 'on' || rawNonDevIntent === 'off'
    ? rawNonDevIntent
    : undefined;

  const access = await resolveHttpShareAccessForCoveredSession(c.env.DB, { serverId, userId, target });
  const denied = checkCoveredSessionManagerOrParticipantAccess(c, access);
  if (denied) return denied;

  let row;
  let agentType: string;
  let canOwnAutomaticSupervision = false;
  if (target.kind === 'subsession') {
    row = await getSubSessionById(c.env.DB, target.subSessionId, serverId);
    if (!row) return c.json({ error: 'not_found' }, 404);
    agentType = row.type;
  } else {
    row = await getDbSessionByName(c.env.DB, serverId, target.sessionName);
    if (!row) return c.json({ error: 'not_found' }, 404);
    agentType = row.agent_type;
    canOwnAutomaticSupervision = canSessionRoleOwnAutomaticSupervision(row.role);
  }
  if (!isSupportedSupervisionTargetSessionType(agentType)) {
    return c.json({ error: 'unsupported_session_type' }, 400);
  }

  const existingTransportConfig = parseStoredTransportConfig(row.transport_config);
  const existingSnapshot = extractSessionSupervisionSnapshot(existingTransportConfig);
  // A concrete-session share may flip an already-configured supervision mode,
  // or author a fresh one from scratch when none exists yet -- `proposed` was
  // already validated as a complete snapshot above, so there is nothing left
  // to inherit from an owner who never configured this session. A
  // whole-server participant follows the owner path for server/session
  // operations; provenance is retained in the daemon command below rather
  // than collapsing both share classes.
  const isSessionShareParticipant = access.actor.kind === 'share'
    && !isWholeServerShareAccess(access);
  const nextSnapshot: SessionSupervisionSnapshot = existingSnapshot
    ? (() => {
        const {
          auditTargetSessionName: _legacyTarget,
          auditTargetFingerprint: _legacyFingerprint,
          peerAuditPromptVersion: _legacyPrompt,
          nonDeveloperAutoCollaboration: _previousNonDevIntent,
          pairEngine: existingPairEngine,
          ...automaticSnapshot
        } = existingSnapshot;
        // Preserve explicit Developer Mode `pairEngine` ('pairs' | 'legacy') unchanged.
        // Non-Developer one-click toggle controls actual heartbeat via explicit
        // `nonDeveloperAutoCollaboration`; Developer quick toggle omits it so
        // explicit `pairEngine` and project settings resume authority.
        return {
          ...automaticSnapshot,
          ...(existingPairEngine !== undefined ? { pairEngine: existingPairEngine } : {}),
          ...(nonDevIntent !== undefined ? { nonDeveloperAutoCollaboration: nonDevIntent } : {}),
          mode: proposed.mode,
        };
      })()
    // A session-share participant authoring a fresh configuration may only
    // reach automatic audit through the pool-routed path validated below --
    // never by naming a manual `auditTargetSessionName`. That field lets the
    // audited session trust a named peer as its auditor, so a participant
    // must not be able to plant an arbitrary target session on a
    // configuration nobody else has reviewed yet.
    : isSessionShareParticipant
      ? (() => {
          const {
            auditTargetSessionName: _forgedTarget,
            auditTargetFingerprint: _forgedFingerprint,
            peerAuditPromptVersion: _forgedPrompt,
            nonDeveloperAutoCollaboration: _forgedNonDevIntent,
            ...automaticProposed
          } = proposed;
          return {
            ...automaticProposed,
            ...(nonDevIntent !== undefined ? { nonDeveloperAutoCollaboration: nonDevIntent } : {}),
          } as SessionSupervisionSnapshot;
        })()
      : (() => {
          const { nonDeveloperAutoCollaboration: _proposedNonDevIntent, ...baseProposed } = proposed;
          return {
            ...baseProposed,
            ...(nonDevIntent !== undefined ? { nonDeveloperAutoCollaboration: nonDevIntent } : {}),
          };
        })();
  if (nextSnapshot.mode !== SUPERVISION_MODE.OFF && !canOwnAutomaticSupervision) {
    return c.json({ error: 'forbidden', reason: 'brain_session_required' }, 403);
  }
  // Validate the snapshot that will actually be persisted, not `proposed`.
  // Existing sessions intentionally accept only a scoped mode change here, so
  // their stored pools remain authoritative and must independently be usable.
  // This keeps a caller from validating one pool while persisting another.
  const poolGate = evaluateAutomaticSupervisionEnablement(nextSnapshot);
  if (!poolGate.ok) {
    return c.json({
      error: 'supervision_execution_pool_required',
      reason: poolGate.reason,
      guidance: poolGate.guidance,
    }, 400);
  }
  // Owners may keep the historical compact representation where `off` removes
  // the block. A participant's writes always keep an explicit mode=off block
  // instead of deleting it, so a participant who just authored (or flipped)
  // a configuration can always see and toggle it again afterward.
  const nextTransportConfig = isSessionShareParticipant
    ? embedSessionSupervisionSnapshot(existingTransportConfig, nextSnapshot)
    : buildTransportConfigWithSupervision(existingTransportConfig, nextSnapshot);

  let configVersion: number | undefined;
  const dbWithOptionalTx = c.env.DB as Database & { transaction?: <T>(fn: (tx: Database) => Promise<T>) => Promise<T> };
  if (target.kind === 'subsession') {
    const writeRes = await updateSubSession(c.env.DB, target.subSessionId, serverId, { transport_config: nextTransportConfig });
    configVersion = extractCommittedTransportConfigVersion(writeRes);
  } else if (typeof dbWithOptionalTx.transaction === 'function') {
    configVersion = await dbWithOptionalTx.transaction(async (tx) => {
      const writeRes = await updateSession(tx, serverId, target.sessionName, { transport_config: nextTransportConfig });
      return extractCommittedTransportConfigVersion(writeRes);
    });
  } else {
    const writeRes = await updateSession(c.env.DB, serverId, target.sessionName, { transport_config: nextTransportConfig });
    configVersion = extractCommittedTransportConfigVersion(writeRes);
  }

  try {
    const now = Date.now();
    const actionId = typeof body.actionId === 'string' && body.actionId.trim()
      ? body.actionId.trim()
      : `supervision-mode-${now}`;
    const sharedActor = access.actor.kind === 'share'
      ? await buildHttpSharedActor(c.env.DB, {
          userId,
          coverage: access.actor.coverage,
          actionId,
          now,
          origin: isWholeServerShareAccess(access) ? 'shared-server' : 'shared-tab',
        })
      : null;
    WsBridge.get(serverId).sendToDaemon(JSON.stringify({
      type: target.kind === 'subsession'
        ? DAEMON_COMMAND_TYPES.SUBSESSION_UPDATE_TRANSPORT_CONFIG
        : DAEMON_COMMAND_TYPES.SESSION_UPDATE_TRANSPORT_CONFIG,
      sessionName,
      transportConfig: nextTransportConfig,
      ...(configVersion !== undefined ? { configVersion } : {}),
      ...(sharedActor ? { sharedActor } : {}),
    }));
  } catch (err) {
    logger.error({ serverId, sessionName, err }, 'WsBridge session supervision relay failed');
    return c.json({ error: 'relay_failed' }, 502);
  }

  return c.json({ ok: true, transportConfig: nextTransportConfig });
});

async function resolveSupervisorDefaultsOwner(
  c: Context<{ Bindings: Env; Variables: { userId: string; role: string } }>,
): Promise<
  | { ok: true; ownerUserId: string; target: Exclude<ShareTarget, { kind: 'server' }>; access: HttpShareAccess }
  | { ok: false; response: Response }
> {
  const userId = c.get('userId' as never) as string;
  const serverId = c.req.param('id')!;
  const sessionName = c.req.param('name')!;
  const target = shareTargetFromSessionName(serverId, sessionName);
  if (!target || target.kind === 'server') {
    return { ok: false, response: c.json({ error: 'invalid_session' }, 400) };
  }
  const access = await resolveHttpShareAccessForCoveredSession(c.env.DB, { serverId, userId, target });
  if (access.actor.kind === 'none') {
    return { ok: false, response: c.json({ error: 'forbidden', reason: 'not_authorized_for_server' }, 403) };
  }
  if (access.actor.kind === 'share' && access.actor.effectiveActorRole !== 'participant') {
    return { ok: false, response: c.json({ error: 'forbidden', reason: 'share-role-denied' }, 403) };
  }
  const server = await getServerById(c.env.DB, serverId);
  if (!server) return { ok: false, response: c.json({ error: 'not_found' }, 404) };
  return { ok: true, ownerUserId: server.user_id, target, access };
}

async function buildOwnerExecutionPoolCatalog(
  c: Context<{ Bindings: Env; Variables: { userId: string; role: string } }>,
  target: Exclude<ShareTarget, { kind: 'server' }>,
) {
  const parentSession = target.kind === 'main'
    ? target.sessionName
    : (await getSubSessionById(c.env.DB, target.subSessionId, target.serverId))?.parent_session;
  if (!parentSession) return [];

  const rows = await getSubSessionsByServer(c.env.DB, target.serverId, { includeExecutionClones: false });
  return rows.flatMap((row) => {
    if (row.parent_session !== parentSession || !isDelegationReplyCapableAgentType(row.type)) return [];
    const rawModel = row.active_model?.trim() || row.requested_model?.trim();
    if (!rawModel) return [];
    const providerFamily = resolvePeerAuditProviderFamily({
      providerId: row.provider_id,
      agentType: row.type,
    });
    if (providerFamily === PEER_AUDIT_UNKNOWN_IDENTITY) return [];
    const runtimeType = row.runtime_type === 'process' || row.runtime_type === 'transport'
      ? row.runtime_type
      : getSessionRuntimeType(row.type);
    const observedModel = resolvePeerAuditNormalizedModelId({ activeModel: rawModel });
    if (observedModel === PEER_AUDIT_UNKNOWN_IDENTITY) return [];
    const model = normalizeSupervisionExecutionModel(row.type, observedModel);
    const ccPresetId = row.cc_preset_id == null ? undefined : row.cc_preset_id.trim();
    const backend = normalizeSharedContextRuntimeBackend(row.type);
    if (row.cc_preset_id != null
      && (!ccPresetId || ccPresetId !== row.cc_preset_id
        || !backend || !doesSharedContextBackendSupportPresets(backend))) return [];
    const identity = {
      agentType: row.type,
      providerFamily,
      runtimeType,
      model,
      ...(ccPresetId ? { ccPresetId } : {}),
    };
    return [{
      sessionName: `deck_sub_${row.id}`,
      parentSession,
      type: row.type,
      runtimeType,
      label: row.label?.trim() || `deck_sub_${row.id}`,
      activeModel: model,
      providerId: providerFamily,
      ccPresetId: ccPresetId ?? null,
      capabilityId: buildSupervisionExecutionCapabilityId(identity),
      ownerCatalog: true as const,
    }];
  });
}

/**
 * Read/write the machine owner's account-level supervision runtime through a
 * concrete covered session. A share participant must configure the runtime
 * that the owner's daemon actually consumes, not a same-key preference under
 * the participant's own account. The payload contains no provider credentials;
 * preset secrets remain confined to the daemon-side preset catalogue.
 */
sessionMgmtRoutes.get('/:id/sessions/:name/supervision/defaults', async (c) => {
  const resolved = await resolveSupervisorDefaultsOwner(c);
  if (!resolved.ok) return resolved.response;
  const userId = c.get('userId' as never) as string;
  const isMachineOwner = resolved.access.membership === 'owner' && userId === resolved.ownerUserId;
  const serverId = c.req.param('id')!;
  const isSharedHost = await isSharedOrContributedServer(c.env.DB, serverId);
  const rawAccount = await getUserPref(c.env.DB, resolved.ownerUserId, SUPERVISION_USER_DEFAULT_PREF_KEY);
  const rawOverride = await getUserPref(
    c.env.DB,
    resolved.ownerUserId,
    supervisorServerOverridePrefKey(serverId),
  );
  const accountDefaults = parseSupervisorDefaultsJson(rawAccount);
  const serverOverride = parseSupervisorServerOverrideJson(rawOverride);
  const resolution = resolveEffectiveSupervisorDefaults(accountDefaults, serverOverride);
  return c.json({
    ...resolution,
    canEditAccountDefaults: isMachineOwner && !isSharedHost,
  });
});

sessionMgmtRoutes.get('/:id/sessions/:name/supervision/execution-pool-catalog', async (c) => {
  const resolved = await resolveSupervisorDefaultsOwner(c);
  if (!resolved.ok) return resolved.response;
  return c.json({ sessions: await buildOwnerExecutionPoolCatalog(c, resolved.target) });
});

sessionMgmtRoutes.put('/:id/sessions/:name/supervision/defaults', async (c) => {
  const resolved = await resolveSupervisorDefaultsOwner(c);
  if (!resolved.ok) return resolved.response;
  const serverId = c.req.param('id')!;
  let body: { defaults?: unknown; deviceOverrideEnabled?: unknown; scope?: unknown };
  try {
    body = await c.req.json() as typeof body;
  } catch {
    return c.json({ error: 'invalid_json' }, 400);
  }
  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    return c.json({ error: 'invalid_json' }, 400);
  }
  if (body.deviceOverrideEnabled !== undefined && typeof body.deviceOverrideEnabled !== 'boolean') {
    return c.json({ error: 'invalid_supervision_defaults' }, 400);
  }
  const scope = body.scope;
  if (scope !== undefined && scope !== SUPERVISION_DEFAULTS_SCOPE.ACCOUNT && scope !== SUPERVISION_DEFAULTS_SCOPE.DEVICE) {
    return c.json({ error: 'invalid_supervision_defaults' }, 400);
  }
  if ((scope === SUPERVISION_DEFAULTS_SCOPE.DEVICE && body.deviceOverrideEnabled === false)
    || (scope === SUPERVISION_DEFAULTS_SCOPE.ACCOUNT && body.deviceOverrideEnabled === true)) {
    return c.json({ error: 'invalid_supervision_defaults' }, 400);
  }

  const userId = c.get('userId' as never) as string;
  const isMachineOwner = resolved.access.membership === 'owner' && userId === resolved.ownerUserId;
  const hasExplicitDefaults = body.defaults !== undefined && body.defaults !== null;
  const attemptedAccountDefaultsMutation =
    (scope === SUPERVISION_DEFAULTS_SCOPE.ACCOUNT && body.deviceOverrideEnabled !== false)
    || (body.deviceOverrideEnabled === false && hasExplicitDefaults);

  const overrideKey = supervisorServerOverridePrefKey(serverId);
  const outcome = await withOwnerSupervisionPrefsTransaction(c.env.DB, resolved.ownerUserId, async (tx) => {
    const isSharedHost = await isSharedOrContributedServer(tx, serverId);
    const accountDefaultsWriteRestricted = !isMachineOwner || isSharedHost;
    const downgradedFromAccount = accountDefaultsWriteRestricted && attemptedAccountDefaultsMutation;
    const accountUpdateFailureReason = !isMachineOwner
      ? SHARED_PARTICIPANT_ACCOUNT_DEFAULTS_FORBIDDEN_REASON
      : SHARED_HOST_ACCOUNT_DEFAULTS_FORBIDDEN_REASON;
    const rawAccount = await getUserPref(tx, resolved.ownerUserId, SUPERVISION_USER_DEFAULT_PREF_KEY);
    const rawOverride = await getUserPref(tx, resolved.ownerUserId, overrideKey);
    let accountDefaults = parseSupervisorDefaultsJson(rawAccount);
    let serverOverride = parseSupervisorServerOverrideJson(rawOverride);
    const beforeAccountDefaults = accountDefaults;
    const beforeResolution = resolveEffectiveSupervisorDefaults(accountDefaults, serverOverride);
    let accountChanged = false;

    const shouldEnableOverride = body.deviceOverrideEnabled === true
      || scope === SUPERVISION_DEFAULTS_SCOPE.DEVICE
      || downgradedFromAccount
      || (body.deviceOverrideEnabled === undefined && scope === undefined);

    if (shouldEnableOverride) {
      const parsed = parseSupervisorDefaultConfig(body.defaults);
      if (!parsed) return { ok: false as const, response: c.json({ error: 'invalid_supervision_defaults' }, 400) };
      const defaults = normalizeSupervisorDefaultConfig(parsed);
      serverOverride = { enabled: true, defaults };
      await setUserPref(
        tx,
        resolved.ownerUserId,
        overrideKey,
        JSON.stringify(serverOverride),
      );
    } else if (body.deviceOverrideEnabled === false) {
      if (hasExplicitDefaults) {
        const parsed = parseSupervisorDefaultConfig(body.defaults);
        if (!parsed) return { ok: false as const, response: c.json({ error: 'invalid_supervision_defaults' }, 400) };
        accountDefaults = normalizeSupervisorDefaultConfig(parsed);
        await setUserPref(
          tx,
          resolved.ownerUserId,
          SUPERVISION_USER_DEFAULT_PREF_KEY,
          JSON.stringify(accountDefaults),
        );
        accountChanged = true;
      }
      if (rawOverride != null) {
        serverOverride = {
          enabled: false,
          defaults: serverOverride?.defaults ?? null,
        };
        await setUserPref(
          tx,
          resolved.ownerUserId,
          overrideKey,
          JSON.stringify(serverOverride),
        );
      }
    } else {
      const parsed = parseSupervisorDefaultConfig(body.defaults);
      if (!parsed) return { ok: false as const, response: c.json({ error: 'invalid_supervision_defaults' }, 400) };
      accountDefaults = normalizeSupervisorDefaultConfig(parsed);
      await setUserPref(
        tx,
        resolved.ownerUserId,
        SUPERVISION_USER_DEFAULT_PREF_KEY,
        JSON.stringify(accountDefaults),
      );
      accountChanged = true;
    }

    const resolution = resolveEffectiveSupervisorDefaults(accountDefaults, serverOverride);
    const revision = await allocateSupervisionDefaultsRevision(tx, resolved.ownerUserId);
    const disablingOverrideOnly = !shouldEnableOverride
      && body.deviceOverrideEnabled === false
      && !hasExplicitDefaults;
    const savedScope = shouldEnableOverride || disablingOverrideOnly
      ? SUPERVISION_DEFAULTS_SCOPE.DEVICE
      : SUPERVISION_DEFAULTS_SCOPE.ACCOUNT;
    const beforeForAudit = shouldEnableOverride
      ? (beforeResolution.deviceOverrideEnabled ? beforeResolution.deviceDefaults : beforeResolution.defaults)
      : (disablingOverrideOnly ? beforeResolution.deviceDefaults : beforeAccountDefaults);
    const afterForAudit = shouldEnableOverride
      ? resolution.deviceDefaults
      : (disablingOverrideOnly ? null : accountDefaults);
    return {
      ok: true as const,
      resolution,
      beforeResolution,
      savedScope,
      beforeForAudit,
      afterForAudit,
      accountDefaults,
      accountChanged,
      revision,
      accountDefaultsWriteRestricted,
      downgradedFromAccount,
      accountUpdateFailureReason,
    };
  });
  if (!outcome.ok) return outcome.response;
  await recordSupervisionDefaultsAudit(c.env.DB, c, {
    userId: resolved.ownerUserId,
    serverId,
    action: SUPERVISION_AUDIT_ACTIONS.DEFAULTS_UPDATE,
    scope: outcome.savedScope,
    revision: outcome.revision,
    actorKind: !isMachineOwner
      ? SUPERVISION_AUDIT_ACTOR_KINDS.SHARE_PARTICIPANT
      : SUPERVISION_AUDIT_ACTOR_KINDS.OWNER,
    actorUserId: userId,
    route: 'PUT /api/server/:id/sessions/:name/supervision/defaults',
    before: outcome.beforeForAudit,
    after: outcome.afterForAudit,
    deviceOverrideEnabledBefore: outcome.beforeResolution.deviceOverrideEnabled,
    deviceOverrideEnabledAfter: outcome.resolution.deviceOverrideEnabled,
    sourceServerId: serverId,
    ...(outcome.downgradedFromAccount
      ? {
          downgradedFromScope: SUPERVISION_DEFAULTS_SCOPE.ACCOUNT,
          accountUpdateFailureReason: outcome.accountUpdateFailureReason,
        }
      : {}),
  });
  // Push committed state over the authenticated WS/PG NOTIFY channels so
  // shared hosts and remote pods update immediately without stale queue replay.
  await dispatchSupervisionDefaultsPush(c.env.DB, resolved.ownerUserId, {
    sourceServerId: serverId,
    sourceDefaults: outcome.resolution.defaults,
    accountDefaults: outcome.accountDefaults,
    accountChanged: outcome.accountChanged,
    revision: outcome.revision,
    findBridge: typeof WsBridge.find === 'function' ? (id) => WsBridge.find(id) : undefined,
    fallbackSend: (id, payload) => WsBridge.get(id).sendToDaemon(payload),
    rebalancer: daemonPodRebalancer,
  });
  return c.json({
    ok: true,
    ...outcome.resolution,
    canEditAccountDefaults: !outcome.accountDefaultsWriteRestricted,
    ...(outcome.downgradedFromAccount
      ? {
          accountUpdateFailed: true,
          downgradedFromScope: SUPERVISION_DEFAULTS_SCOPE.ACCOUNT,
          accountUpdateFailureReason: outcome.accountUpdateFailureReason,
          notice: formatAccountDefaultsDowngradeNotice(outcome.accountUpdateFailureReason),
        }
      : {}),
  });
});

sessionMgmtRoutes.post('/:id/sessions/:name/supervision/execution-pool/switch-models', async (c) => {
  const resolved = await resolveSupervisorDefaultsOwner(c);
  if (!resolved.ok) return resolved.response;
  const serverId = c.req.param('id')!;
  const sessionName = c.req.param('name')!;
  let rawBody: unknown;
  try {
    rawBody = await c.req.json();
  } catch {
    return c.json({ error: 'invalid_json' }, 400);
  }
  const parsed = validateExecutionPoolBatchSwitchRequest(rawBody);
  if ('error' in parsed) {
    return c.json({ error: 'invalid_switch_request', message: parsed.error }, 400);
  }

  const userId = c.get('userId' as never) as string;
  const isMachineOwner = resolved.access.membership === 'owner' && userId === resolved.ownerUserId;
  const overrideKey = supervisorServerOverridePrefKey(serverId);
  const attemptedAccountDefaultsMutation = parsed.scope === SUPERVISION_DEFAULTS_SCOPE.ACCOUNT;

  if (parsed.sessionsOnly === true) {
    const built = buildDirectSessionSwitchEntries(parsed.switches);
    if (!built.ok) {
      return c.json({ error: 'invalid_switch_request', message: built.error }, 400);
    }
    const isSharedHost = await isSharedOrContributedServer(c.env.DB, serverId);
    const accountDefaultsWriteRestricted = !isMachineOwner || isSharedHost;
    const rawAccount = await getUserPref(c.env.DB, resolved.ownerUserId, SUPERVISION_USER_DEFAULT_PREF_KEY);
    const rawOverride = await getUserPref(c.env.DB, resolved.ownerUserId, overrideKey);
    const accountDefaults = parseSupervisorDefaultsJson(rawAccount);
    const serverOverride = parseSupervisorServerOverrideJson(rawOverride);
    const resolution = resolveEffectiveSupervisorDefaults(accountDefaults, serverOverride);
    let sessionResults: ExecutionPoolSessionSwitchResult[] = [];
    let sessionSwitchError: string | undefined;
    if (built.matchedEntries.length > 0) {
      try {
        const reply = await WsBridge.get(serverId).sendMachineConfigRequest({
          type: EXECUTION_POOL_SWITCH_MODELS_MSG.REQUEST,
          requestId: randomHex(12),
          brainSessionName: sessionName,
          matchedEntries: built.matchedEntries,
          skipBusySessions: parsed.skipBusySessions,
          ...(parsed.sessionNames !== undefined ? { sessionNames: parsed.sessionNames } : {}),
          dryRun: parsed.dryRun,
        }, 60_000);
        if (reply.ok === true) {
          sessionResults = Array.isArray(reply.sessionResults)
            ? reply.sessionResults as ExecutionPoolSessionSwitchResult[]
            : [];
        } else if (parsed.dryRun) {
          return c.json({
            error: 'session_switch_failed',
            message: typeof reply.error === 'string' ? reply.error : 'Daemon failed to preview session switches.',
          }, 502);
        } else {
          sessionSwitchError = typeof reply.error === 'string'
            ? reply.error
            : 'Daemon failed to switch matching sub-sessions.';
        }
      } catch (err) {
        if (parsed.dryRun) {
          const isTimeout = err instanceof Error && err.message === 'timeout';
          return c.json({
            error: isTimeout ? SUPERVISION_AUTO_RESOLVE_ERROR.TIMEOUT : SUPERVISION_AUTO_RESOLVE_ERROR.DAEMON_OFFLINE,
            message: isTimeout ? 'Timed out previewing session model switches on daemon.' : 'Daemon is offline.',
          }, 502);
        }
        sessionSwitchError = err instanceof Error ? err.message : String(err);
      }
    }
    return c.json({
      ok: true,
      dryRun: parsed.dryRun,
      configUpdated: false,
      changed: false,
      updatedEntries: [],
      unchangedEntries: [],
      matchedEntries: built.matchedEntries,
      sessionResults,
      ...(sessionSwitchError ? { sessionSwitchError } : {}),
      ...resolution,
      canEditAccountDefaults: !accountDefaultsWriteRestricted,
    });
  }

  if (parsed.dryRun) {
    const isSharedHost = await isSharedOrContributedServer(c.env.DB, serverId);
    const accountDefaultsWriteRestricted = !isMachineOwner || isSharedHost;
    const downgradedFromAccount = accountDefaultsWriteRestricted && attemptedAccountDefaultsMutation;
    const accountUpdateFailureReason = !isMachineOwner
      ? SHARED_PARTICIPANT_ACCOUNT_DEFAULTS_FORBIDDEN_REASON
      : SHARED_HOST_ACCOUNT_DEFAULTS_FORBIDDEN_REASON;
    const shouldEnableOverride = parsed.scope === SUPERVISION_DEFAULTS_SCOPE.DEVICE
      || downgradedFromAccount
      || parsed.scope === undefined;
    const rawAccount = await getUserPref(c.env.DB, resolved.ownerUserId, SUPERVISION_USER_DEFAULT_PREF_KEY);
    const rawOverride = await getUserPref(c.env.DB, resolved.ownerUserId, overrideKey);
    const accountDefaults = parseSupervisorDefaultsJson(rawAccount);
    const serverOverride = parseSupervisorServerOverrideJson(rawOverride);
    const resolution = resolveEffectiveSupervisorDefaults(accountDefaults, serverOverride);
    const targetDefaults = shouldEnableOverride
      ? (resolution.deviceOverrideEnabled ? resolution.deviceDefaults : resolution.defaults)
      : accountDefaults;
    if (!targetDefaults) {
      return c.json({ error: 'execution_pool_not_configured', message: 'Execution pool is not configured.' }, 400);
    }
    const applied = applyExecutionPoolModelSwitches(targetDefaults.executionPools, parsed.switches);
    if (!applied.ok) {
      return c.json({ error: 'invalid_switch_request', message: applied.error }, 400);
    }
    if (targetDefaults.executionPools.state === 'configured' && applied.changed) {
      const gate = evaluateSupervisionAutomationPoolGate(applied.nextPools);
      if (!gate.ok) {
        return c.json({ error: 'invalid_switch_request', message: `Resulting execution pool is not valid (${gate.reason}).` }, 400);
      }
    }
    let sessionResults: ExecutionPoolSessionSwitchResult[] = [];
    if (parsed.switchSessions && applied.matchedEntries.length > 0) {
      try {
        const reply = await WsBridge.get(serverId).sendMachineConfigRequest({
          type: EXECUTION_POOL_SWITCH_MODELS_MSG.REQUEST,
          requestId: randomHex(12),
          brainSessionName: sessionName,
          matchedEntries: applied.matchedEntries,
          skipBusySessions: parsed.skipBusySessions,
          ...(parsed.sessionNames !== undefined ? { sessionNames: parsed.sessionNames } : {}),
          dryRun: true,
        }, 60_000);
        if (reply.ok !== true) {
          return c.json({
            error: 'session_switch_failed',
            message: typeof reply.error === 'string' ? reply.error : 'Daemon failed to preview session switches.',
          }, 502);
        }
        sessionResults = Array.isArray(reply.sessionResults)
          ? reply.sessionResults as ExecutionPoolSessionSwitchResult[]
          : [];
      } catch (err) {
        const isTimeout = err instanceof Error && err.message === 'timeout';
        return c.json({
          error: isTimeout ? SUPERVISION_AUTO_RESOLVE_ERROR.TIMEOUT : SUPERVISION_AUTO_RESOLVE_ERROR.DAEMON_OFFLINE,
          message: isTimeout ? 'Timed out previewing session model switches on daemon.' : 'Daemon is offline.',
        }, 502);
      }
    }
    return c.json({
      ok: true,
      dryRun: true,
      configUpdated: false,
      changed: applied.changed,
      updatedEntries: applied.updatedEntries,
      unchangedEntries: applied.unchangedEntries,
      matchedEntries: applied.matchedEntries,
      sessionResults,
      ...resolution,
      canEditAccountDefaults: !accountDefaultsWriteRestricted,
      ...(downgradedFromAccount
        ? {
            accountUpdateFailed: true,
            downgradedFromScope: SUPERVISION_DEFAULTS_SCOPE.ACCOUNT,
            accountUpdateFailureReason,
            notice: formatAccountDefaultsDowngradeNotice(accountUpdateFailureReason),
          }
        : {}),
    });
  }

  const outcome = await withOwnerSupervisionPrefsTransaction(c.env.DB, resolved.ownerUserId, async (tx) => {
    const isSharedHost = await isSharedOrContributedServer(tx, serverId);
    const accountDefaultsWriteRestricted = !isMachineOwner || isSharedHost;
    const downgradedFromAccount = accountDefaultsWriteRestricted && attemptedAccountDefaultsMutation;
    const accountUpdateFailureReason = !isMachineOwner
      ? SHARED_PARTICIPANT_ACCOUNT_DEFAULTS_FORBIDDEN_REASON
      : SHARED_HOST_ACCOUNT_DEFAULTS_FORBIDDEN_REASON;
    const rawAccount = await getUserPref(tx, resolved.ownerUserId, SUPERVISION_USER_DEFAULT_PREF_KEY);
    const rawOverride = await getUserPref(tx, resolved.ownerUserId, overrideKey);
    let accountDefaults = parseSupervisorDefaultsJson(rawAccount);
    let serverOverride = parseSupervisorServerOverrideJson(rawOverride);
    const beforeAccountDefaults = accountDefaults;
    const beforeResolution = resolveEffectiveSupervisorDefaults(accountDefaults, serverOverride);
    const shouldEnableOverride = parsed.scope === SUPERVISION_DEFAULTS_SCOPE.DEVICE
      || downgradedFromAccount
      || parsed.scope === undefined;
    const targetDefaults = shouldEnableOverride
      ? (beforeResolution.deviceOverrideEnabled ? beforeResolution.deviceDefaults : beforeResolution.defaults)
      : beforeAccountDefaults;
    if (!targetDefaults) {
      return {
        ok: false as const,
        response: c.json({ error: 'execution_pool_not_configured', message: 'Execution pool is not configured.' }, 400),
      };
    }
    const applied = applyExecutionPoolModelSwitches(targetDefaults.executionPools, parsed.switches);
    if (!applied.ok) {
      return {
        ok: false as const,
        response: c.json({ error: 'invalid_switch_request', message: applied.error }, 400),
      };
    }
    if (targetDefaults.executionPools.state === 'configured' && applied.changed) {
      const gate = evaluateSupervisionAutomationPoolGate(applied.nextPools);
      if (!gate.ok) {
        return {
          ok: false as const,
          response: c.json({ error: 'invalid_switch_request', message: `Resulting execution pool is not valid (${gate.reason}).` }, 400),
        };
      }
    }

    if (!applied.changed) {
      return {
        ok: true as const,
        applied,
        resolution: beforeResolution,
        beforeResolution,
        savedScope: shouldEnableOverride ? SUPERVISION_DEFAULTS_SCOPE.DEVICE : SUPERVISION_DEFAULTS_SCOPE.ACCOUNT,
        beforeForAudit: targetDefaults,
        afterForAudit: targetDefaults,
        accountDefaults,
        accountChanged: false,
        revision: null as number | null,
        accountDefaultsWriteRestricted,
        downgradedFromAccount,
        accountUpdateFailureReason,
      };
    }

    const nextDefaults = normalizeSupervisorDefaultConfig({
      ...targetDefaults,
      executionPools: applied.nextPools,
    });
    let accountChanged = false;
    if (shouldEnableOverride) {
      serverOverride = { enabled: true, defaults: nextDefaults };
      await setUserPref(tx, resolved.ownerUserId, overrideKey, JSON.stringify(serverOverride));
    } else {
      accountDefaults = nextDefaults;
      await setUserPref(tx, resolved.ownerUserId, SUPERVISION_USER_DEFAULT_PREF_KEY, JSON.stringify(accountDefaults));
      accountChanged = true;
    }

    const resolution = resolveEffectiveSupervisorDefaults(accountDefaults, serverOverride);
    const revision = await allocateSupervisionDefaultsRevision(tx, resolved.ownerUserId);
    const savedScope = shouldEnableOverride
      ? SUPERVISION_DEFAULTS_SCOPE.DEVICE
      : SUPERVISION_DEFAULTS_SCOPE.ACCOUNT;
    const beforeForAudit = shouldEnableOverride
      ? (beforeResolution.deviceOverrideEnabled ? beforeResolution.deviceDefaults : beforeResolution.defaults)
      : beforeAccountDefaults;
    const afterForAudit = shouldEnableOverride ? resolution.deviceDefaults : accountDefaults;
    return {
      ok: true as const,
      applied,
      resolution,
      beforeResolution,
      savedScope,
      beforeForAudit,
      afterForAudit,
      accountDefaults,
      accountChanged,
      revision,
      accountDefaultsWriteRestricted,
      downgradedFromAccount,
      accountUpdateFailureReason,
    };
  });
  if (!outcome.ok) return outcome.response;

  if (outcome.applied.changed && outcome.revision !== null) {
    const auditSource = sanitizeSupervisionDefaultsAuditSource({
      toolName: SUPERVISION_AUDIT_SOURCE_TOOL_NAMES.EXECUTION_POOL_SWITCH_MODELS,
      sourceSessionName: sessionName,
    });
    await recordSupervisionDefaultsAudit(c.env.DB, c, {
      userId: resolved.ownerUserId,
      serverId,
      action: SUPERVISION_AUDIT_ACTIONS.DEFAULTS_UPDATE,
      scope: outcome.savedScope,
      revision: outcome.revision,
      actorKind: !isMachineOwner
        ? SUPERVISION_AUDIT_ACTOR_KINDS.SHARE_PARTICIPANT
        : SUPERVISION_AUDIT_ACTOR_KINDS.OWNER,
      actorUserId: userId,
      route: 'POST /api/server/:id/sessions/:name/supervision/execution-pool/switch-models',
      before: outcome.beforeForAudit,
      after: outcome.afterForAudit,
      deviceOverrideEnabledBefore: outcome.beforeResolution.deviceOverrideEnabled,
      deviceOverrideEnabledAfter: outcome.resolution.deviceOverrideEnabled,
      sourceServerId: serverId,
      ...(auditSource ? { auditSource } : {}),
      ...(outcome.downgradedFromAccount
        ? {
            downgradedFromScope: SUPERVISION_DEFAULTS_SCOPE.ACCOUNT,
            accountUpdateFailureReason: outcome.accountUpdateFailureReason,
          }
        : {}),
    });
    await dispatchSupervisionDefaultsPush(c.env.DB, resolved.ownerUserId, {
      sourceServerId: serverId,
      sourceDefaults: outcome.resolution.defaults,
      accountDefaults: outcome.accountDefaults,
      accountChanged: outcome.accountChanged,
      revision: outcome.revision,
      findBridge: typeof WsBridge.find === 'function' ? (id) => WsBridge.find(id) : undefined,
      fallbackSend: (id, payload) => WsBridge.get(id).sendToDaemon(payload),
      rebalancer: daemonPodRebalancer,
    });
  }

  let sessionResults: ExecutionPoolSessionSwitchResult[] = [];
  let sessionSwitchError: string | undefined;
  if (parsed.switchSessions && outcome.applied.changed && outcome.applied.matchedEntries.length > 0) {
    try {
      const reply = await WsBridge.get(serverId).sendMachineConfigRequest({
        type: EXECUTION_POOL_SWITCH_MODELS_MSG.REQUEST,
        requestId: randomHex(12),
        brainSessionName: sessionName,
        matchedEntries: outcome.applied.matchedEntries,
        skipBusySessions: parsed.skipBusySessions,
        ...(parsed.sessionNames !== undefined ? { sessionNames: parsed.sessionNames } : {}),
        dryRun: false,
      }, 60_000);
      if (reply.ok === true) {
        sessionResults = Array.isArray(reply.sessionResults)
          ? reply.sessionResults as ExecutionPoolSessionSwitchResult[]
          : [];
      } else {
        sessionSwitchError = typeof reply.error === 'string'
          ? reply.error
          : 'Daemon failed to switch matching sub-sessions.';
      }
    } catch (err) {
      sessionSwitchError = err instanceof Error ? err.message : String(err);
    }
  }

  return c.json({
    ok: true,
    dryRun: false,
    configUpdated: outcome.applied.changed,
    changed: outcome.applied.changed,
    updatedEntries: outcome.applied.updatedEntries,
    unchangedEntries: outcome.applied.unchangedEntries,
    matchedEntries: outcome.applied.matchedEntries,
    sessionResults,
    ...(sessionSwitchError ? { sessionSwitchError } : {}),
    ...outcome.resolution,
    canEditAccountDefaults: !outcome.accountDefaultsWriteRestricted,
    ...(outcome.downgradedFromAccount
      ? {
          accountUpdateFailed: true,
          downgradedFromScope: SUPERVISION_DEFAULTS_SCOPE.ACCOUNT,
          accountUpdateFailureReason: outcome.accountUpdateFailureReason,
          notice: formatAccountDefaultsDowngradeNotice(outcome.accountUpdateFailureReason),
        }
      : {}),
  });
});

async function resolveAndPersistOwnerSupervisionDefaults(
  c: Context<{ Bindings: Env; Variables: { userId: string; role: string } }>,
  params: {
    serverId: string;
    ownerUserId: string;
    sessionName?: string;
    agentType?: string;
    requestedModel?: string;
  },
) {
  if (WsBridge.get(params.serverId).isTaskPairEngineEnvDisabled?.() === true) {
    return {
      ok: false as const,
      status: 422 as const,
      error: SUPERVISION_AUTO_RESOLVE_ERROR.PAIR_ENGINE_DISABLED,
      message: 'Automatic task pairs are disabled by deployment configuration.',
    };
  }
  const overrideKey = supervisorServerOverridePrefKey(params.serverId);
  const preAccountRaw = await getUserPref(c.env.DB, params.ownerUserId, SUPERVISION_USER_DEFAULT_PREF_KEY);
  const preOverrideRaw = await getUserPref(c.env.DB, params.ownerUserId, overrideKey);
  const preOverride = parseSupervisorServerOverrideJson(preOverrideRaw);
  const existingResolution = resolveEffectiveSupervisorDefaults(
    parseSupervisorDefaultsJson(preAccountRaw),
    preOverride,
  );
  const existingDefaults = existingResolution.defaults;
  if (existingDefaults) {
    const existingGate = evaluateAutomaticSupervisionEnablement({
      mode: SUPERVISION_MODE.SUPERVISED_AUDIT,
      executionPools: existingDefaults.executionPools,
    });
    if (existingGate.ok) {
      return { ok: true as const, defaults: existingDefaults, autoConfigured: false };
    }
  }

  let reply: Record<string, unknown>;
  try {
    reply = await WsBridge.get(params.serverId).sendMachineConfigRequest({
      type: SUPERVISION_AUTO_RESOLVE_MSG.REQUEST,
      requestId: randomHex(12),
      ...(params.sessionName ? { sessionName: params.sessionName } : {}),
      ...(params.agentType ? { agentType: params.agentType } : {}),
      ...(params.requestedModel ? { requestedModel: params.requestedModel } : {}),
    }, 10_000);
  } catch (err) {
    const isTimeout = err instanceof Error && err.message === 'timeout';
    return {
      ok: false as const,
      status: 502 as const,
      error: isTimeout ? SUPERVISION_AUTO_RESOLVE_ERROR.TIMEOUT : SUPERVISION_AUTO_RESOLVE_ERROR.DAEMON_OFFLINE,
      message: isTimeout ? 'Timed out resolving AI provider models from daemon.' : 'Daemon is offline.',
    };
  }

  if (reply.ok !== true) {
    const errorCode = typeof reply.error === 'string' && reply.error.trim()
      ? reply.error.trim()
      : SUPERVISION_AUTO_RESOLVE_ERROR.NO_LOGGED_IN_PROVIDER;
    const message = typeof reply.message === 'string' && reply.message.trim()
      ? reply.message.trim()
      : 'No logged-in AI provider is available. Please sign in to at least one AI provider.';
    return {
      ok: false as const,
      status: 422 as const,
      error: errorCode,
      message,
    };
  }

  const parsedResolved = parseSupervisorDefaultConfig(reply.defaults);
  if (!parsedResolved) {
    return {
      ok: false as const,
      status: 422 as const,
      error: SUPERVISION_AUTO_RESOLVE_ERROR.NO_USABLE_PRESET,
      message: 'No usable model preset was found from the logged-in AI providers.',
    };
  }

  const txOutcome = await withOwnerSupervisionPrefsTransaction(c.env.DB, params.ownerUserId, async (tx) => {
    // Re-read inside the owner DB transaction after the async daemon probe:
    // concurrent override toggles or manual saves across pods must not be
    // overwritten or reversed by the older probe result.
    const latestAccountRaw = await getUserPref(tx, params.ownerUserId, SUPERVISION_USER_DEFAULT_PREF_KEY);
    const latestOverrideRaw = await getUserPref(tx, params.ownerUserId, overrideKey);
    const latestAccountDefaults = parseSupervisorDefaultsJson(latestAccountRaw);
    const latestOverride = parseSupervisorServerOverrideJson(latestOverrideRaw);
    const latestResolution = resolveEffectiveSupervisorDefaults(latestAccountDefaults, latestOverride);
    const latestDefaults = latestResolution.defaults;
    if (latestDefaults) {
      const latestGate = evaluateAutomaticSupervisionEnablement({
        mode: SUPERVISION_MODE.SUPERVISED_AUDIT,
        executionPools: latestDefaults.executionPools,
      });
      if (latestGate.ok) {
        return { ok: true as const, defaults: latestDefaults, autoConfigured: false, wrote: false as const };
      }
    }

    const overrideDisabledDuringProbe = !latestResolution.deviceOverrideEnabled
      && (preOverride?.enabled === true
        || (latestOverrideRaw !== preOverrideRaw && latestOverride?.enabled === false));
    if (overrideDisabledDuringProbe) {
      return {
        ok: false as const,
        status: 409 as const,
        error: 'supervision_scope_changed',
        message: 'Device override was disabled while auto-resolving supervision defaults.',
      };
    }

    const mergedDefaults = normalizeSupervisorDefaultConfig({
      ...latestDefaults,
      backend: parsedResolved.backend,
      model: parsedResolved.model,
      ...(parsedResolved.preset ? { preset: parsedResolved.preset } : {}),
      executionPools: parsedResolved.executionPools,
      mode: parsedResolved.mode,
      pairEngine: parsedResolved.pairEngine,
    });
    await setUserPref(
      tx,
      params.ownerUserId,
      overrideKey,
      JSON.stringify({ enabled: true, defaults: mergedDefaults }),
    );
    const revision = await allocateSupervisionDefaultsRevision(tx, params.ownerUserId);
    return {
      ok: true as const,
      defaults: mergedDefaults,
      autoConfigured: true,
      wrote: true as const,
      accountChanged: false,
      accountDefaults: latestAccountDefaults,
      revision,
      beforeDefaults: latestDefaults,
      savedScope: SUPERVISION_DEFAULTS_SCOPE.DEVICE,
      deviceOverrideEnabledBefore: latestResolution.deviceOverrideEnabled,
      deviceOverrideEnabledAfter: true,
    };
  });
  if (!txOutcome.ok) return txOutcome;
  if (txOutcome.wrote) {
    await recordSupervisionDefaultsAudit(c.env.DB, c, {
      userId: params.ownerUserId,
      serverId: params.serverId,
      action: SUPERVISION_AUDIT_ACTIONS.DEFAULTS_AUTO_RESOLVE,
      scope: txOutcome.savedScope,
      revision: txOutcome.revision,
      actorKind: SUPERVISION_AUDIT_ACTOR_KINDS.AUTO_RESOLVE,
      actorUserId: c.get('userId' as never) as string,
      route: c.req.path,
      before: txOutcome.beforeDefaults,
      after: txOutcome.defaults,
      deviceOverrideEnabledBefore: txOutcome.deviceOverrideEnabledBefore,
      deviceOverrideEnabledAfter: txOutcome.deviceOverrideEnabledAfter,
      sourceServerId: params.serverId,
      triggerContext: {
        ...(params.sessionName ? { sessionName: params.sessionName } : {}),
        ...(params.agentType ? { agentType: params.agentType } : {}),
        ...(params.requestedModel ? { requestedModel: params.requestedModel } : {}),
      },
    });
    await dispatchSupervisionDefaultsPush(c.env.DB, params.ownerUserId, {
      sourceServerId: params.serverId,
      sourceDefaults: txOutcome.defaults,
      accountDefaults: txOutcome.accountDefaults,
      accountChanged: txOutcome.accountChanged,
      revision: txOutcome.revision,
      findBridge: typeof WsBridge.find === 'function' ? (id) => WsBridge.find(id) : undefined,
      fallbackSend: (id, payload) => WsBridge.get(id).sendToDaemon(payload),
      rebalancer: daemonPodRebalancer,
    });
  }
  return { ok: true as const, defaults: txOutcome.defaults, autoConfigured: txOutcome.autoConfigured };
}

/**
 * POST /api/server/:id/supervision/auto-resolve
 * Zero-touch defaults resolution before creating a new session (owner or whole-server participant).
 */
sessionMgmtRoutes.post('/:id/supervision/auto-resolve', async (c) => {
  const userId = c.get('userId' as never) as string;
  const serverId = c.req.param('id')!;
  const access = await resolveHttpShareAccess(c.env.DB, {
    serverId,
    userId,
    target: { kind: 'server', serverId },
  });
  if (access.actor.kind === 'none') {
    return c.json({ error: 'forbidden', reason: 'not_authorized_for_server' }, 403);
  }
  if (access.actor.kind === 'share' && access.actor.effectiveActorRole !== 'participant') {
    return c.json({ error: 'forbidden', reason: 'share-role-denied' }, 403);
  }
  const server = await getServerById(c.env.DB, serverId);
  if (!server) return c.json({ error: 'not_found' }, 404);

  const body = await c.req.json().catch(() => ({})) as { agentType?: unknown; requestedModel?: unknown };
  const resolved = await resolveAndPersistOwnerSupervisionDefaults(c, {
    serverId,
    ownerUserId: server.user_id,
    agentType: typeof body.agentType === 'string' ? body.agentType.trim() : undefined,
    requestedModel: typeof body.requestedModel === 'string' ? body.requestedModel.trim() : undefined,
  });
  if (!resolved.ok) {
    return c.json({ ok: false, error: resolved.error, message: resolved.message }, resolved.status);
  }
  return c.json({ ok: true, defaults: resolved.defaults, autoConfigured: resolved.autoConfigured });
});

/**
 * POST /api/server/:id/sessions/:name/supervision/auto-resolve
 * Zero-touch enablement of supervised_audit on an existing Brain session: resolves
 * and persists execution pools from logged-in SDKs when unconfigured, then applies
 * supervised_audit to the session without requiring interactive pool settings.
 */
sessionMgmtRoutes.post('/:id/sessions/:name/supervision/auto-resolve', async (c) => {
  const resolvedOwner = await resolveSupervisorDefaultsOwner(c);
  if (!resolvedOwner.ok) return resolvedOwner.response;
  const userId = c.get('userId' as never) as string;
  const serverId = c.req.param('id')!;
  const sessionName = c.req.param('name')!;
  const target = resolvedOwner.target;
  if (target.kind !== 'main') {
    return c.json({ error: 'forbidden', reason: 'brain_session_required' }, 403);
  }
  const row = await getDbSessionByName(c.env.DB, serverId, target.sessionName);
  if (!row) return c.json({ error: 'not_found' }, 404);
  if (!canSessionRoleOwnAutomaticSupervision(row.role)) {
    return c.json({ error: 'forbidden', reason: 'brain_session_required' }, 403);
  }
  if (!isSupportedSupervisionTargetSessionType(row.agent_type)) {
    return c.json({ error: 'unsupported_session_type' }, 400);
  }

  const initialTransportConfig = parseStoredTransportConfig(row.transport_config);
  const initialSupervisionJson = JSON.stringify(extractSessionSupervisionSnapshot(initialTransportConfig));

  const body = await c.req.json().catch(() => ({})) as { enableOnSession?: unknown; actionId?: unknown };
  const defaultsOutcome = await resolveAndPersistOwnerSupervisionDefaults(c, {
    serverId,
    ownerUserId: resolvedOwner.ownerUserId,
    sessionName: target.sessionName,
    agentType: row.agent_type,
    requestedModel: row.active_model ?? row.requested_model ?? undefined,
  });
  if (!defaultsOutcome.ok) {
    return c.json({ ok: false, error: defaultsOutcome.error, message: defaultsOutcome.message }, defaultsOutcome.status);
  }
  if (body.enableOnSession === false) {
    return c.json({ ok: true, defaults: defaultsOutcome.defaults, autoConfigured: defaultsOutcome.autoConfigured });
  }

  const defaults = defaultsOutcome.defaults;
  const isSessionShareParticipant = resolvedOwner.access.actor.kind === 'share'
    && !isWholeServerShareAccess(resolvedOwner.access);

  const buildNextSnapshot = (freshTransportConfig: Record<string, unknown> | null): SessionSupervisionSnapshot => {
    const freshSnapshot = extractSessionSupervisionSnapshot(freshTransportConfig);
    if (freshSnapshot) {
      const {
        auditTargetSessionName: _legacyTarget,
        auditTargetFingerprint: _legacyFingerprint,
        peerAuditPromptVersion: _legacyPrompt,
        pairEngine: existingPairEngine,
        ...automaticSnapshot
      } = freshSnapshot;
      const existingPoolValid = evaluateAutomaticSupervisionEnablement({
        mode: SUPERVISION_MODE.SUPERVISED_AUDIT,
        executionPools: automaticSnapshot.executionPools,
      }).ok;
      // Preserve explicit `pairEngine` ('pairs' | 'legacy') unchanged for Developer Mode,
      // and stamp explicit Non-Developer ON intent so Non-Developer toggle controls the
      // session's actual automatic heartbeat regardless of stored project settings.
      return {
        ...automaticSnapshot,
        mode: SUPERVISION_MODE.SUPERVISED_AUDIT,
        ...(existingPairEngine !== undefined ? { pairEngine: existingPairEngine } : {}),
        nonDeveloperAutoCollaboration: 'on',
        executionPools: existingPoolValid
          ? automaticSnapshot.executionPools
          : defaults.executionPools,
        ...(!existingPoolValid
          ? {
              backend: defaults.backend,
              model: defaults.model,
              ...(defaults.preset ? { preset: defaults.preset } : {}),
            }
          : {}),
      };
    }
    return parseSessionSupervisionSnapshot({
      mode: SUPERVISION_MODE.SUPERVISED_AUDIT,
      nonDeveloperAutoCollaboration: 'on',
      backend: defaults.backend,
      model: defaults.model,
      timeoutMs: defaults.timeoutMs,
      promptVersion: defaults.promptVersion,
      maxAutoContinueStreak: defaults.maxAutoContinueStreak,
      maxAutoContinueTotal: defaults.maxAutoContinueTotal,
      executionPools: defaults.executionPools,
    })!;
  };

  type CommitOutcome =
    | { outcome: 'committed'; transportConfig: Record<string, unknown>; configVersion?: number }
    | { outcome: 'conflict'; transportConfig: Record<string, unknown> | null }
    | { outcome: 'retry_cas'; transportConfig: Record<string, unknown> | null }
    | { outcome: 'not_found' }
    | { outcome: 'invalid_preset'; guidance: string };

  const attemptCommitWithRow = async (
    dbOrTx: Database,
    freshRow: DbSession | null,
    allowCasCheck: boolean,
  ): Promise<CommitOutcome> => {
    if (!freshRow) return { outcome: 'not_found' };
    const freshTransportConfig = parseStoredTransportConfig(freshRow.transport_config);
    const freshSupervisionJson = JSON.stringify(extractSessionSupervisionSnapshot(freshTransportConfig));
    if (freshSupervisionJson !== initialSupervisionJson) {
      return { outcome: 'conflict', transportConfig: freshTransportConfig };
    }
    const nextSnapshot = buildNextSnapshot(freshTransportConfig);
    const poolGate = evaluateAutomaticSupervisionEnablement(nextSnapshot);
    if (!poolGate.ok) {
      return { outcome: 'invalid_preset', guidance: poolGate.guidance };
    }
    const nextTransportConfig = (isSessionShareParticipant
      ? embedSessionSupervisionSnapshot(freshTransportConfig, nextSnapshot)
      : buildTransportConfigWithSupervision(freshTransportConfig, nextSnapshot))!;
    if (
      allowCasCheck
      && typeof updateSessionTransportConfigCas === 'function'
      && typeof freshRow.updated_at === 'number'
    ) {
      const casResult = await updateSessionTransportConfigCas(
        dbOrTx,
        serverId,
        target.sessionName,
        freshRow.updated_at,
        freshTransportConfig,
        nextTransportConfig,
      );
      const casUpdated = typeof casResult === 'boolean' ? casResult : Boolean(casResult?.updated);
      if (!casUpdated) {
        return { outcome: 'retry_cas', transportConfig: freshTransportConfig };
      }
      const configVersion = extractCommittedTransportConfigVersion(casResult);
      return {
        outcome: 'committed',
        transportConfig: nextTransportConfig,
        ...(configVersion !== undefined ? { configVersion } : {}),
      };
    }
    const writeRes = await updateSession(dbOrTx, serverId, target.sessionName, { transport_config: nextTransportConfig });
    const configVersion = extractCommittedTransportConfigVersion(writeRes);
    return {
      outcome: 'committed',
      transportConfig: nextTransportConfig,
      ...(configVersion !== undefined ? { configVersion } : {}),
    };
  };

  let commitOutcome: CommitOutcome = { outcome: 'not_found' };
  const dbWithOptionalTx = c.env.DB as Database & { transaction?: <T>(fn: (tx: Database) => Promise<T>) => Promise<T> };
  if (typeof dbWithOptionalTx.transaction === 'function') {
    commitOutcome = await dbWithOptionalTx.transaction(async (tx) => {
      const lockedRow = await tx.queryOne<DbSession>(
        'SELECT * FROM sessions WHERE server_id = $1 AND name = $2 FOR UPDATE',
        [serverId, target.sessionName],
      );
      return attemptCommitWithRow(tx, lockedRow, false);
    });
  } else {
    for (let attempt = 0; attempt < 3; attempt += 1) {
      const freshRow = await getDbSessionByName(c.env.DB, serverId, target.sessionName);
      commitOutcome = await attemptCommitWithRow(c.env.DB, freshRow, true);
      if (commitOutcome.outcome !== 'retry_cas') break;
    }
  }

  if (commitOutcome.outcome === 'not_found') {
    return c.json({ error: 'not_found' }, 404);
  }
  if (commitOutcome.outcome === 'conflict' || commitOutcome.outcome === 'retry_cas') {
    const latestRow = await getDbSessionByName(c.env.DB, serverId, target.sessionName).catch(() => null);
    const latestTransportConfig = latestRow
      ? parseStoredTransportConfig(latestRow.transport_config)
      : commitOutcome.transportConfig;
    return c.json({
      ok: false,
      error: 'stale_session_version',
      message: 'Session supervision settings changed concurrently.',
      transportConfig: latestTransportConfig,
    }, 409);
  }
  if (commitOutcome.outcome === 'invalid_preset') {
    return c.json({
      ok: false,
      error: SUPERVISION_AUTO_RESOLVE_ERROR.NO_USABLE_PRESET,
      message: commitOutcome.guidance,
    }, 422);
  }
  const nextTransportConfig = commitOutcome.transportConfig;
  const configVersion = commitOutcome.configVersion;
  try {
    const now = Date.now();
    const actionId = typeof body.actionId === 'string' && body.actionId.trim()
      ? body.actionId.trim()
      : `supervision-auto-resolve-${now}`;
    const sharedActor = resolvedOwner.access.actor.kind === 'share'
      ? await buildHttpSharedActor(c.env.DB, {
          userId,
          coverage: resolvedOwner.access.actor.coverage,
          actionId,
          now,
          origin: isWholeServerShareAccess(resolvedOwner.access) ? 'shared-server' : 'shared-tab',
        })
      : null;
    WsBridge.get(serverId).sendToDaemon(JSON.stringify({
      type: DAEMON_COMMAND_TYPES.SESSION_UPDATE_TRANSPORT_CONFIG,
      sessionName,
      transportConfig: nextTransportConfig,
      ...(configVersion !== undefined ? { configVersion } : {}),
      ...(sharedActor ? { sharedActor } : {}),
    }));
  } catch (err) {
    logger.error({ serverId, sessionName, err }, 'WsBridge auto-resolved session supervision relay failed');
    return c.json({ error: 'relay_failed' }, 502);
  }

  return c.json({
    ok: true,
    defaults: defaultsOutcome.defaults,
    transportConfig: nextTransportConfig,
    autoConfigured: defaultsOutcome.autoConfigured,
  });
});

/**
 * A participant edits the covered machine owner's identity profiles. Reading
 * or writing the participant account's same-named profile would acknowledge a
 * save that the owner's daemon can never observe.
 */
/**
 * Server-level identity access (the new-session dialog, before a session
 * exists). The session will run on the machine owner's daemon under the
 * owner's profiles, so a server participant must edit those -- not the
 * participant account's own, which that daemon never reads. Only whole-server
 * participants qualify: a session-scoped share cannot create sessions.
 */
async function resolveServerIdentityOwner(
  c: Context<{ Bindings: Env; Variables: { userId: string; role: string } }>,
): Promise<{ ok: true; ownerUserId: string } | { ok: false; response: Response }> {
  const serverId = c.req.param('id')!;
  const denied = await denyIdentityServerAccess(c, serverId);
  if (denied) return { ok: false, response: denied };
  const server = await getServerById(c.env.DB, serverId);
  if (!server) return { ok: false, response: c.json({ error: 'not_found' }, 404) };
  return { ok: true, ownerUserId: server.user_id };
}

sessionMgmtRoutes.get('/:id/identity', async (c) => {
  const resolved = await resolveServerIdentityOwner(c);
  if (!resolved.ok) return resolved.response;
  return handleSessionIdentityGet(c, resolved.ownerUserId, undefined, c.req.param('id')!, true);
});

sessionMgmtRoutes.put('/:id/identity', async (c) => {
  const resolved = await resolveServerIdentityOwner(c);
  if (!resolved.ok) return resolved.response;
  return handleSessionIdentityPut(c, resolved.ownerUserId, undefined, c.req.param('id')!, true);
});

sessionMgmtRoutes.delete('/:id/identity', async (c) => {
  const resolved = await resolveServerIdentityOwner(c);
  if (!resolved.ok) return resolved.response;
  return handleSessionIdentityDelete(c, resolved.ownerUserId, undefined, c.req.param('id')!, true);
});

sessionMgmtRoutes.get('/:id/session-identities', async (c) => {
  const resolved = await resolveServerIdentityOwner(c);
  if (!resolved.ok) return resolved.response;
  return handleSessionIdentityGet(c, resolved.ownerUserId, undefined, c.req.param('id')!, true);
});

sessionMgmtRoutes.put('/:id/session-identities', async (c) => {
  const resolved = await resolveServerIdentityOwner(c);
  if (!resolved.ok) return resolved.response;
  return handleSessionIdentityPut(c, resolved.ownerUserId, undefined, c.req.param('id')!, true);
});

sessionMgmtRoutes.delete('/:id/session-identities', async (c) => {
  const resolved = await resolveServerIdentityOwner(c);
  if (!resolved.ok) return resolved.response;
  return handleSessionIdentityDelete(c, resolved.ownerUserId, undefined, c.req.param('id')!, true);
});

/**
 * Session-bound identity keys come from the session itself, not the browser.
 * A share recipient's session list omits `contextNamespace`, so its browser
 * could only guess the project key (the bare project name) and read/write a
 * profile the owner's daemon never uses -- participants saw an empty project
 * identity. The session key is pinned the same way.
 */
function canonicalSessionIdentityScopeKey(
  serverId: string,
  sessionName: string,
): SessionIdentityCanonicalScopeKey {
  return (scope) => {
    if (scope === SESSION_IDENTITY_SCOPES.SESSION) return sessionIdentitySessionKey(serverId, sessionName);
    if (scope === SESSION_IDENTITY_SCOPES.PROJECT) {
      return WsBridge.get(serverId).resolveSessionIdentityProjectKey(sessionName);
    }
    return null;
  };
}

sessionMgmtRoutes.get('/:id/sessions/:name/identity', async (c) => {
  const resolved = await resolveSupervisorDefaultsOwner(c);
  if (!resolved.ok) return resolved.response;
  const denyProjectScope = resolved.access.actor.kind === 'share' && !isWholeServerShareAccess(resolved.access);
  return handleSessionIdentityGet(c, resolved.ownerUserId,
    canonicalSessionIdentityScopeKey(c.req.param('id')!, c.req.param('name')!), c.req.param('id')!, true, c.req.param('name')!, denyProjectScope);
});

sessionMgmtRoutes.put('/:id/sessions/:name/identity', async (c) => {
  const resolved = await resolveSupervisorDefaultsOwner(c);
  if (!resolved.ok) return resolved.response;
  const denyProjectScope = resolved.access.actor.kind === 'share' && !isWholeServerShareAccess(resolved.access);
  return handleSessionIdentityPut(c, resolved.ownerUserId,
    canonicalSessionIdentityScopeKey(c.req.param('id')!, c.req.param('name')!), c.req.param('id')!, true, c.req.param('name')!, denyProjectScope);
});

sessionMgmtRoutes.delete('/:id/sessions/:name/identity', async (c) => {
  const resolved = await resolveSupervisorDefaultsOwner(c);
  if (!resolved.ok) return resolved.response;
  const denyProjectScope = resolved.access.actor.kind === 'share' && !isWholeServerShareAccess(resolved.access);
  return handleSessionIdentityDelete(c, resolved.ownerUserId,
    canonicalSessionIdentityScopeKey(c.req.param('id')!, c.req.param('name')!), c.req.param('id')!, true, c.req.param('name')!, denyProjectScope);
});

/** PATCH /api/server/:id/sessions/:name — update session settings (label, description, cwd) */
sessionMgmtRoutes.patch('/:id/sessions/:name', async (c) => {
  const userId = c.get('userId' as never) as string;
  const serverId = c.req.param('id')!;
  const sessionName = c.req.param('name')!;
  const target = shareTargetFromSessionName(serverId, sessionName);
  if (!target || target.kind === 'server') return c.json({ error: 'invalid_session' }, 400);
  const access = await resolveHttpShareAccessForCoveredSession(c.env.DB, { serverId, userId, target });
  const denied = checkCoveredSessionManagerOrParticipantAccess(c, access);
  if (denied) return denied;

  let body: {
    label?: string | null;
    description?: string | null;
    cwd?: string | null;
    agentType?: string | null;
    ccPreset?: string | null;
    requestedModel?: string | null;
    activeModel?: string | null;
    effort?: string | null;
    transportConfig?: Record<string, unknown> | null;
  };
  try {
    body = await c.req.json() as typeof body;
  } catch {
    return c.json({ error: 'invalid_json' }, 400);
  }

  let existingSession = null as Awaited<ReturnType<typeof getDbSessionByName>> | null;
  let loadedExistingSession = false;
  const loadExistingSession = async () => {
    if (!loadedExistingSession) {
      loadedExistingSession = true;
      existingSession = await getDbSessionByName(c.env.DB, serverId, sessionName);
    }
    return existingSession;
  };

  // The dedicated supervision route is not the only way an owner can persist
  // transportConfig. Keep the generic settings route from becoming a bypass:
  // concrete-session participants may still edit their authorized presentation
  // fields, but no transport config (including an apparent `off`) crosses this
  // generic gate. Whole-server participants intentionally follow the owner path.
  if (access.actor.kind === 'share'
    && !isWholeServerShareAccess(access)
    && (Object.prototype.hasOwnProperty.call(body, 'transportConfig')
      || Object.prototype.hasOwnProperty.call(body, 'cwd'))) {
    return c.json({ error: 'forbidden', reason: 'share-role-denied' }, 403);
  }

  const fields: {
    label?: string | null;
    description?: string | null;
    project_dir?: string | null;
    requested_model?: string | null;
    active_model?: string | null;
    effort?: string | null;
    transport_config?: Record<string, unknown> | null;
  } = {};
  if ('agentType' in body && body.agentType != null) {
    if (typeof body.agentType !== 'string' || !isSessionAgentType(body.agentType)) {
      return c.json({ error: 'invalid_agent_type' }, 400);
    }
  }
  let hasCcPreset = false;
  let normalizedCcPreset: string | null | undefined;
  if (Object.prototype.hasOwnProperty.call(body, 'ccPreset') && body.ccPreset !== undefined) {
    hasCcPreset = true;
    if (body.ccPreset === null) {
      normalizedCcPreset = null;
    } else if (typeof body.ccPreset === 'string') {
      normalizedCcPreset = body.ccPreset.trim() || null;
    } else {
      return c.json({ error: 'invalid_cc_preset' }, 400);
    }
  }
  if ('label' in body) fields.label = body.label ?? null;
  if ('description' in body) fields.description = body.description ?? null;
  if ('cwd' in body) fields.project_dir = body.cwd ?? null;
  if ('requestedModel' in body) fields.requested_model = body.requestedModel ?? null;
  if ('activeModel' in body) fields.active_model = body.activeModel ?? null;
  if ('effort' in body) fields.effort = body.effort ?? null;
  if ('transportConfig' in body) fields.transport_config = body.transportConfig ?? null;

  if (hasInvalidSessionSupervisionSnapshot(body.transportConfig ?? null)) {
    return c.json({ error: 'invalid_supervision_config' }, 400);
  }
  const requestedSupervision = extractSessionSupervisionSnapshot(body.transportConfig ?? null);
  if (requestedSupervision && requestedSupervision.mode !== SUPERVISION_MODE.OFF) {
    const current = await loadExistingSession();
    if (!current || !canSessionRoleOwnAutomaticSupervision(current.role)) {
      return c.json({ error: 'forbidden', reason: 'brain_session_required' }, 403);
    }
  }

  const sharedActorNow = Date.now();
  const sharedActor = access.actor.kind === 'share'
    ? await buildHttpSharedActor(c.env.DB, {
        userId,
        coverage: access.actor.coverage,
        actionId: `session-settings-${sharedActorNow}`,
        now: sharedActorNow,
        origin: isWholeServerShareAccess(access) ? 'shared-server' : 'shared-tab',
      })
    : null;

  const bridge = WsBridge.get(serverId);
  const shouldRestartSession = typeof body.agentType === 'string' || hasCcPreset;
  let patchedTransportConfigVersion: number | undefined;
  if (shouldRestartSession) {
    const restartFrame = {
      type: 'session.restart',
      sessionName,
      ...(typeof body.agentType === 'string' ? { agentType: body.agentType } : {}),
      ...(hasCcPreset ? { ccPreset: normalizedCcPreset ?? null } : {}),
      ...(body.label !== undefined ? { label: body.label } : {}),
      ...(body.description !== undefined ? { description: body.description } : {}),
      ...(body.cwd !== undefined ? { cwd: body.cwd } : {}),
      ...(body.requestedModel !== undefined ? { requestedModel: body.requestedModel } : {}),
      ...(body.activeModel !== undefined ? { activeModel: body.activeModel } : {}),
      ...(body.effort !== undefined ? { effort: body.effort } : {}),
      ...(body.transportConfig !== undefined ? { transportConfig: body.transportConfig } : {}),
      ...(sharedActor ? { sharedActor } : {}),
    };
    if (hasCcPreset && typeof bridge.sendSessionRestartCommand === 'function') {
      const persistApplied = async (applied: AppliedSessionRestartState) => {
        await updateSession(c.env.DB, serverId, sessionName, {
          ...fields,
          requested_model: applied.requestedModel,
          active_model: applied.activeModel,
          ...('label' in body ? { label: applied.label } : {}),
          ...('description' in body ? { description: applied.description } : {}),
          ...('cwd' in body ? { project_dir: applied.cwd } : {}),
          ...('effort' in body ? { effort: applied.effort } : {}),
          ...('transportConfig' in body ? { transport_config: applied.transportConfig } : {}),
        });
        if (applied.agentType !== undefined) {
          bridge.invalidateSessionAgentTypeCache?.(sessionName);
        }
      };
      let restartResult: SessionRestartRelayResult | { status?: undefined; ok?: boolean; error?: string; errorCode?: string };
      try {
        restartResult = await bridge.sendSessionRestartCommand(restartFrame, { persistApplied }) as SessionRestartRelayResult | { status?: undefined; ok?: boolean; error?: string; errorCode?: string };
      } catch (err) {
        logger.error({ serverId, sessionName, err }, 'WsBridge session settings relay failed');
        return c.json({ error: 'relay_failed' }, 502);
      }
      if (restartResult.status === 'pending') {
        return c.json({ ok: false, pending: true, requestId: restartResult.requestId }, 202);
      }
      if (restartResult.status === 'superseded') {
        return c.json({ ok: false, superseded: true }, 200);
      }
      if (restartResult.status === 'rejected' || (restartResult.status === undefined && restartResult.ok === false)) {
        return c.json({
          error: restartResult.error || 'relaunch_rejected',
          ...(restartResult.errorCode ? { errorCode: restartResult.errorCode } : {}),
        }, 422);
      }
      if (restartResult.status === 'committed') {
        return c.json({ ok: true, ...(restartResult.applied ? { applied: restartResult.applied } : {}) });
      }
      // legacy_sent or minimal test mock returning { ok: true }
      await updateSession(c.env.DB, serverId, sessionName, fields);
      if ('agentType' in body && body.agentType != null) {
        bridge.invalidateSessionAgentTypeCache?.(sessionName);
      }
    } else {
      const writeRes = await updateSession(c.env.DB, serverId, sessionName, fields);
      const restartConfigVersion = body.transportConfig !== undefined
        ? extractCommittedTransportConfigVersion(writeRes)
        : undefined;
      if ('agentType' in body && body.agentType != null) {
        bridge.invalidateSessionAgentTypeCache?.(sessionName);
      }
      try {
        bridge.sendToDaemon(JSON.stringify({
          ...restartFrame,
          ...(restartConfigVersion !== undefined ? { configVersion: restartConfigVersion } : {}),
        }));
      } catch (err) {
        logger.error({ serverId, sessionName, err }, 'WsBridge session settings relay failed');
        return c.json({ error: 'relay_failed' }, 502);
      }
    }
  } else {
    const writeRes = await updateSession(c.env.DB, serverId, sessionName, fields);
    if (body.transportConfig !== undefined) {
      patchedTransportConfigVersion = extractCommittedTransportConfigVersion(writeRes);
    }
    if ('agentType' in body && body.agentType != null) {
      bridge.invalidateSessionAgentTypeCache?.(sessionName);
    }
  }
  if (!shouldRestartSession && body.label !== undefined) {
    try {
      bridge.sendToDaemon(JSON.stringify({
        type: 'session.relabel',
        sessionName,
        label: body.label ?? null,
        ...(sharedActor ? { sharedActor } : {}),
      }));
    } catch (err) {
      logger.error({ serverId, sessionName, err }, 'WsBridge session relabel relay failed');
      return c.json({ error: 'relay_failed' }, 502);
    }
  }
  if (!shouldRestartSession && body.transportConfig !== undefined) {
    try {
      WsBridge.get(serverId).sendToDaemon(JSON.stringify({
        type: DAEMON_COMMAND_TYPES.SESSION_UPDATE_TRANSPORT_CONFIG,
        sessionName,
        transportConfig: body.transportConfig ?? null,
        ...(patchedTransportConfigVersion !== undefined ? { configVersion: patchedTransportConfigVersion } : {}),
        ...(sharedActor ? { sharedActor } : {}),
      }));
    } catch (err) {
      logger.error({ serverId, sessionName, err }, 'WsBridge session transportConfig relay failed');
      return c.json({ error: 'relay_failed' }, 502);
    }
  }
  return c.json({ ok: true });
});

/** PATCH /api/server/:id/sessions/:name/rename — update project display name */
sessionMgmtRoutes.patch('/:id/sessions/:name/rename', async (c) => {
  const userId = c.get('userId' as never) as string;
  const serverId = c.req.param('id')!;
  const sessionName = c.req.param('name')!;
  const target = shareTargetFromSessionName(serverId, sessionName);
  if (!target || target.kind === 'server') return c.json({ error: 'invalid_session' }, 400);
  const access = await resolveHttpShareAccessForCoveredSession(c.env.DB, { serverId, userId, target });
  const denied = checkCoveredSessionManagerOrParticipantAccess(c, access);
  if (denied) return denied;

  let body: { name?: string };
  try {
    body = await c.req.json() as { name?: string };
  } catch {
    return c.json({ error: 'invalid_json' }, 400);
  }

  const newName = typeof body.name === 'string' ? body.name.trim() : '';
  if (!newName) return c.json({ error: 'name_required' }, 400);

  await updateProjectName(c.env.DB, serverId, sessionName, newName);
  const sharedActorNow = Date.now();
  const sharedActor = access.actor.kind === 'share' && access.actor.coverage
    ? await buildHttpSharedActor(c.env.DB, {
        userId,
        coverage: access.actor.coverage,
        actionId: `session-rename-${sharedActorNow}`,
        now: sharedActorNow,
        origin: isWholeServerShareAccess(access) ? 'shared-server' : 'shared-tab',
      })
    : null;
  try {
    WsBridge.get(serverId).sendToDaemon(JSON.stringify({
      type: 'session.rename',
      sessionName,
      projectName: newName,
      ...(sharedActor ? { sharedActor } : {}),
    }));
  } catch (err) {
    logger.warn({ serverId, sessionName, err }, 'WsBridge session rename relay failed');
  }
  return c.json({ ok: true });
});

/** DELETE /api/server/:id/sessions/:name — remove a session record (daemon → DB) */
sessionMgmtRoutes.delete('/:id/sessions/:name', async (c) => {
  const userId = c.get('userId' as never) as string;
  const serverId = c.req.param('id')!;
  const sessionName = c.req.param('name')!;
  const persistAccess = await resolveDaemonOrAdminMemberPersistAccess(c, serverId, userId);
  if (!persistAccess.ok) {
    return c.json(
      persistAccess.reason === 'forbidden'
        ? { error: 'forbidden' }
        : { error: 'forbidden', reason: persistAccess.reason },
      403,
    );
  }

  await deleteDbSession(c.env.DB, serverId, sessionName);
  WsBridge.get(serverId).invalidateSessionAgentTypeCache?.(sessionName);
  const target = shareTargetFromSessionName(serverId, sessionName);
  if (target) void WsBridge.get(serverId).revalidateShareSocketsForTarget(target);
  return c.json({ ok: true });
});

async function resolveServerTargetShareOrMemberAccess(
  db: Env['DB'],
  serverId: string,
  userId: string,
): Promise<
  | { ok: true; access: HttpShareAccess }
  | { ok: false; status: 403; reason: ShareDenialReason | 'not_authorized_for_server' | 'start requires admin or owner role'; membership?: ServerRole }
> {
  const access = await resolveHttpShareAccess(db, {
    serverId,
    userId,
    target: { kind: 'server', serverId },
  });
  if (access.actor.kind === 'none') {
    const shares = await listActiveSharesForUser(db, userId, Date.now());
    const hasShareForServer = shares.some((share) => share.serverId === serverId);
    return { ok: false, status: 403, reason: hasShareForServer ? 'share-direct-surface-denied' : 'not_authorized_for_server', membership: 'none' };
  }
  if (access.actor.kind === 'server-member') {
    if (access.membership !== 'owner' && access.membership !== 'admin') {
      return { ok: false, status: 403, reason: 'start requires admin or owner role', membership: access.membership };
    }
    return { ok: true, access };
  }
  if (access.actor.effectiveActorRole !== 'participant') {
    return { ok: false, status: 403, reason: 'share-role-denied', membership: 'none' };
  }
  return { ok: true, access };
}

sessionMgmtRoutes.post('/:id/session/start', async (c) => {
  const userId = c.get('userId' as never) as string;
  const serverId = c.req.param('id')!;
  const resolved = await resolveServerTargetShareOrMemberAccess(c.env.DB, serverId, userId);
  if (!resolved.ok) {
    return c.json({ error: 'forbidden', reason: resolved.reason }, resolved.status);
  }
  const { access } = resolved;
  let body: Record<string, unknown> = {};
  try {
    body = await c.req.json() as Record<string, unknown>;
  } catch {
    body = {};
  }
  const rawProject = typeof body.project === 'string' ? body.project : '';
  const projectDir = typeof body.dir === 'string' ? body.dir : '';
  const projectName = rawProject ? sanitizeProjectName(rawProject) : '';
  const targetSessionName = projectName ? `deck_${projectName}_brain` : '';
  if (rawProject) {
    if (isKnownTestSessionLike({ name: targetSessionName, projectName: rawProject, projectDir })) {
      return c.json({ error: 'test_session_blocked' }, 400);
    }
  }
  const safeBody = stripBrowserShareFields(body);
  if (access.actor.kind === 'share') {
    const now = Date.now();
    const sharedActor = await buildHttpSharedActor(c.env.DB, {
      userId,
      coverage: access.actor.coverage,
      actionId: actionIdFromBody(body),
      now,
      origin: isWholeServerShareAccess(access) ? 'shared-server' : 'shared-tab',
    });
    return relayToDaemon(c, 'session.start', { ...safeBody, sharedActor });
  }
  return relayToDaemon(c, 'session.start', safeBody);
});

sessionMgmtRoutes.post('/:id/sessions/:rootSession/group-clone', async (c) => {
  const userId = c.get('userId' as never) as string;
  const serverId = c.req.param('id')!;
  const sourceMainSessionName = c.req.param('rootSession')!;
  const resolved = await resolveServerTargetShareOrMemberAccess(c.env.DB, serverId, userId);
  const role: ServerRole = !resolved.ok
    ? (resolved.membership ?? 'none')
    : resolved.access.actor.kind === 'share'
      ? 'owner'
      : resolved.access.membership;

  let body: Record<string, unknown>;
  try {
    const parsed = await c.req.json();
    body = parsed && typeof parsed === 'object' && !Array.isArray(parsed)
      ? parsed as Record<string, unknown>
      : {};
  } catch {
    await auditSessionGroupClone(c, {
      outcome: 'failed',
      errorCode: 'invalid_request',
      role,
      sourceMainSessionName,
    });
    return c.json({ error: 'invalid_json' }, 400);
  }

  const idempotencyKey = typeof body.idempotencyKey === 'string' ? body.idempotencyKey.trim() : '';
  const targetProjectNameResult = readOptionalStringField(body, 'targetProjectName');
  const cwdOverrideResult = readOptionalStringField(body, 'cwdOverride');
  const gitRemoteUrlResult = readOptionalStringField(body, 'gitRemoteUrl');
  const auditBase = {
    role,
    sourceMainSessionName,
    idempotencyKey: idempotencyKey || undefined,
    targetProjectName: targetProjectNameResult.ok ? targetProjectNameResult.value : undefined,
  };

  if (!resolved.ok) {
    await auditSessionGroupClone(c, {
      ...auditBase,
      outcome: 'forbidden',
      errorCode: 'forbidden',
    });
    const isShareDenial = resolved.reason === 'share-role-denied' || resolved.reason === 'share-direct-surface-denied';
    return c.json(isShareDenial ? { error: 'forbidden', reason: resolved.reason } : { error: 'forbidden' }, 403);
  }
  const { access } = resolved;

  if (!idempotencyKey) {
    await auditSessionGroupClone(c, {
      ...auditBase,
      outcome: 'failed',
      errorCode: 'invalid_request',
    });
    return c.json({ error: 'invalid_request', reason: 'idempotencyKey_required' }, 400);
  }

  if (!targetProjectNameResult.ok || !cwdOverrideResult.ok || !gitRemoteUrlResult.ok) {
    await auditSessionGroupClone(c, {
      ...auditBase,
      outcome: 'failed',
      errorCode: 'invalid_request',
    });
    return c.json({ error: 'invalid_request' }, 400);
  }

  if (typeof targetProjectNameResult.value === 'string' && targetProjectNameResult.value.trim() === '') {
    await auditSessionGroupClone(c, {
      ...auditBase,
      outcome: 'failed',
      errorCode: 'blank_target_project',
    });
    return c.json({ error: 'blank_target_project' }, 400);
  }

  const bridge = WsBridge.get(serverId);
  const existingEvent = bridge.getSessionGroupCloneOperationEvent(idempotencyKey);
  if (existingEvent) {
    c.header(IMCODES_POD_HEADER, getPodIdentity());
    return c.json({ ok: true, duplicate: true, event: existingEvent });
  }

  const dbSessions = await getDbSessionsByServer(c.env.DB, serverId);
  if (typeof targetProjectNameResult.value === 'string') {
    const targetProjectSlug = sanitizeProjectName(targetProjectNameResult.value.trim());
    const targetMainSessionName = mainSessionNameForProjectSlug(targetProjectSlug);
    if (dbSessions.some((session) => session.name === targetMainSessionName)) {
      await auditSessionGroupClone(c, {
        ...auditBase,
        outcome: 'failed',
        errorCode: 'name_taken',
      });
      return c.json({ error: 'name_taken', targetMainSessionName }, 409);
    }
  }

  if (!bridge.isDaemonConnected()) {
    daemonPodRebalancer.requestDaemonRebalance(serverId, c.env.DB);
    await auditSessionGroupClone(c, {
      ...auditBase,
      outcome: 'failed',
      errorCode: 'daemon_offline',
    });
    return c.json({ error: 'daemon_offline' }, 503);
  }

  if (!bridge.hasDaemonCapability(SESSION_GROUP_CLONE_CAPABILITY_V1)) {
    await auditSessionGroupClone(c, {
      ...auditBase,
      outcome: 'failed',
      errorCode: 'unsupported_command',
      missingCapability: SESSION_GROUP_CLONE_CAPABILITY_V1,
    });
    return c.json({
      error: 'unsupported_command',
      missingCapability: SESSION_GROUP_CLONE_CAPABILITY_V1,
    }, 409);
  }
  if (typeof gitRemoteUrlResult.value === 'string' && gitRemoteUrlResult.value.trim()
    && !bridge.hasDaemonCapability(GIT_REMOTE_CLONE_CAPABILITY_V1)) {
    await auditSessionGroupClone(c, {
      ...auditBase,
      outcome: 'failed',
      errorCode: 'unsupported_command',
      missingCapability: GIT_REMOTE_CLONE_CAPABILITY_V1,
    });
    return c.json({
      error: 'unsupported_command',
      missingCapability: GIT_REMOTE_CLONE_CAPABILITY_V1,
    }, 409);
  }

  const payload: Record<string, unknown> = {
    type: SESSION_GROUP_CLONE_MSG.START,
    serverId,
    sourceMainSessionName,
    idempotencyKey,
  };
  if (access.actor.kind === 'share') {
    payload.sharedActor = await buildHttpSharedActor(c.env.DB, {
      userId,
      coverage: access.actor.coverage,
      actionId: idempotencyKey,
      now: Date.now(),
      origin: isWholeServerShareAccess(access) ? 'shared-server' : 'shared-tab',
    });
  }
  if (targetProjectNameResult.value !== undefined) {
    payload.targetProjectName = targetProjectNameResult.value;
  }
  if (cwdOverrideResult.value !== undefined) {
    payload.cwdOverride = cwdOverrideResult.value;
  }
  if (gitRemoteUrlResult.value !== undefined) {
    payload.gitRemoteUrl = gitRemoteUrlResult.value;
  }
  const unavailableSessionNames = dbSessions
    .map((session) => session.name)
    .filter((name): name is string => typeof name === 'string' && name.length > 0);
  if (unavailableSessionNames.length > 0) {
    payload.unavailableSessionNames = unavailableSessionNames;
  }

  try {
    bridge.registerSessionGroupCloneOperationContext({
      idempotencyKey,
      userId,
      sourceMainSessionName,
    });
    bridge.sendToDaemon(JSON.stringify(payload));
  } catch (err) {
    logger.error({ serverId, sourceMainSessionName, err }, 'WsBridge session group clone relay failed');
    await auditSessionGroupClone(c, {
      ...auditBase,
      outcome: 'failed',
      errorCode: 'internal_error',
    });
    return c.json({ error: 'relay_failed' }, 502);
  }

  await auditSessionGroupClone(c, {
    ...auditBase,
    outcome: 'accepted',
  });
  c.header(IMCODES_POD_HEADER, getPodIdentity());
  return c.json({ ok: true });
});

sessionMgmtRoutes.post('/:id/session/stop', async (c) => {
  const userId = c.get('userId' as never) as string;
  const serverId = c.req.param('id')!;
  const access = await resolveServerMemberAccessOrShareDeny(c.env.DB, { serverId, userId });
  if (!access.ok) return c.json({ error: 'forbidden', reason: access.reason }, 403);
  const role = access.role;
  if (role !== 'owner' && role !== 'admin') {
    return c.json({ error: 'forbidden', reason: 'stop requires admin or owner role' }, 403);
  }
  return relayToDaemon(c, 'session.stop');
});

sessionMgmtRoutes.post('/:id/session/cancel', async (c) => {
  const userId = c.get('userId' as never) as string;
  const serverId = c.req.param('id')!;
  let body: Record<string, unknown> = {};
  try {
    const parsed = await c.req.json();
    body = parsed && typeof parsed === 'object' ? parsed as Record<string, unknown> : {};
  } catch {
    // body is optional; daemon will validate required fields
  }
  const sessionName = typeof body.sessionName === 'string' ? body.sessionName : undefined;
  const session = typeof body.session === 'string' ? body.session : undefined;
  const commandId = typeof body.commandId === 'string' ? body.commandId : undefined;
  const targetSessionName = commandSessionName(body);
  const target = targetSessionName ? shareTargetFromSessionName(serverId, targetSessionName) : null;
  if (target) {
    const access = await resolveHttpShareAccess(c.env.DB, { serverId, userId, target });
    if (access.actor.kind === 'share') {
      const now = Date.now();
      const actionId = actionIdFromBody(body);
      if (access.actor.effectiveActorRole !== 'participant') {
        await auditHttpShareCommand(c, { userId, target, coverage: access.actor.coverage, actionType: 'session.cancel', decision: 'rejected', reason: 'share-role-denied', actionId, now });
        return c.json({ error: 'forbidden', reason: 'share-role-denied' }, 403);
      }
      const observedDispatchId = typeof body.observedDispatchId === 'string' ? body.observedDispatchId.trim() : '';
      const runtimeType = await getTrustedRuntimeType(c.env.DB, serverId, target);
      if (runtimeType !== 'transport') {
        await auditHttpShareCommand(c, { userId, target, coverage: access.actor.coverage, actionType: 'session.cancel', decision: 'rejected', reason: 'share-cancel-unsupported', actionId, now });
        return c.json({ error: 'forbidden', reason: 'share-cancel-unsupported' }, 403);
      }
      const bridge = WsBridge.get(serverId);
      const activeDispatchId = bridge.getActiveDispatchIdForSession(targetSessionName ?? '');
      const dispatchDenial = shareCancelDispatchDenial(observedDispatchId, activeDispatchId);
      if (dispatchDenial) {
        await auditHttpShareCommand(c, { userId, target, coverage: access.actor.coverage, actionType: 'session.cancel', decision: 'rejected', reason: dispatchDenial, actionId, now });
        return c.json({ error: 'not_canceled', reason: dispatchDenial, activeDispatchId }, 409);
      }
      const rateLimitReason = evaluateHttpShareRateLimit({ bridge, userId, serverId, sessionName: targetSessionName ?? '', commandType: DAEMON_COMMAND_TYPES.SESSION_CANCEL, now });
      if (rateLimitReason) {
        await auditHttpShareCommand(c, { userId, target, coverage: access.actor.coverage, actionType: 'session.cancel', decision: 'rejected', reason: rateLimitReason, actionId, now });
        return c.json({ error: 'forbidden', reason: rateLimitReason }, 429);
      }
      await auditHttpShareCommand(c, { userId, target, coverage: access.actor.coverage, actionType: 'session.cancel', decision: 'accepted', actionId, now });
      return relayToDaemon(c, DAEMON_COMMAND_TYPES.SESSION_CANCEL, {
        ...(sessionName ? { sessionName } : session ? { session } : {}),
        ...(commandId ? { commandId } : {}),
        ...(body[TRANSPORT_STOP_QUEUE_FIELDS.IDS] !== undefined
          ? { [TRANSPORT_STOP_QUEUE_FIELDS.IDS]: body[TRANSPORT_STOP_QUEUE_FIELDS.IDS] } : {}),
        observedDispatchId,
        sharedActor: await buildHttpSharedActor(c.env.DB, {
          userId,
          coverage: access.actor.coverage,
          actionId,
          now,
          origin: isWholeServerShareAccess(access) ? 'shared-server' : 'shared-tab',
        }),
      });
    }
    if (access.actor.kind === 'none') {
      return c.json({ error: 'forbidden', reason: 'not_authorized_for_server' }, 403);
    }
  } else {
    const access = await resolveServerMemberAccessOrShareDeny(c.env.DB, { serverId, userId });
    if (!access.ok) return c.json({ error: 'forbidden', reason: access.reason }, 403);
  }
  return relayToDaemon(c, DAEMON_COMMAND_TYPES.SESSION_CANCEL, {
    ...(sessionName ? { sessionName } : session ? { session } : {}),
    ...(commandId ? { commandId } : {}),
    ...(body[TRANSPORT_STOP_QUEUE_FIELDS.IDS] !== undefined
      ? { [TRANSPORT_STOP_QUEUE_FIELDS.IDS]: body[TRANSPORT_STOP_QUEUE_FIELDS.IDS] } : {}),
  });
});

sessionMgmtRoutes.post('/:id/session/send', async (c) => {
  let body: Record<string, unknown> = {};
  try {
    const parsed = await c.req.json();
    body = parsed && typeof parsed === 'object' ? parsed as Record<string, unknown> : {};
  } catch {
    // body is optional; daemon will validate required fields
  }
  const safeBody = { ...stripBrowserShareFields(body), userId: c.get('userId') };
  return relayAuthorizedSessionCommand(c, {
    command: 'session.send',
    rawBody: body,
    payload: safeBody,
    shareRateLimitCommand: 'session.send',
  });
});

sessionMgmtRoutes.post('/:id/session/ask-answer', async (c) => {
  let body: Record<string, unknown> = {};
  try {
    const parsed = await c.req.json();
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      return c.json({ error: 'invalid_json_body' }, 400);
    }
    body = parsed as Record<string, unknown>;
  } catch {
    return c.json({ error: 'invalid_json_body' }, 400);
  }

  const sessionName = commandSessionName(body);
  if (!sessionName) {
    return c.json({ error: 'session_name_required' }, 400);
  }
  const answer = typeof body.answer === 'string' ? body.answer : '';
  if (!answer.trim()) {
    return c.json({ error: ASK_ANSWER_ACK_ERRORS.EMPTY_ANSWER }, 400);
  }
  if (Buffer.byteLength(answer, 'utf8') > ASK_ANSWER_MAX_BYTES) {
    return c.json({ error: 'answer_too_large' }, 400);
  }
  const toolUseIdField = readOptionalStringField(body, 'toolUseId');
  if (!toolUseIdField.ok) {
    return c.json({ error: 'invalid_tool_use_id' }, 400);
  }
  const toolUseId = typeof toolUseIdField.value === 'string' && toolUseIdField.value.trim()
    ? toolUseIdField.value.trim()
    : undefined;
  if (!toolUseId) {
    return c.json({ error: ASK_ANSWER_ACK_ERRORS.TOOL_USE_ID_REQUIRED }, 400);
  }
  const commandIdField = readOptionalStringField(body, 'commandId');
  if (!commandIdField.ok) {
    return c.json({ error: 'invalid_command_id' }, 400);
  }
  const commandId = typeof commandIdField.value === 'string' && commandIdField.value.trim()
    ? commandIdField.value.trim()
    : `ask-${randomHex(12)}`;

  const expectedUserIdField = readOptionalStringField(body, 'expectedUserId');
  if (!expectedUserIdField.ok) {
    return c.json({ error: 'invalid_expected_user_id' }, 400);
  }
  const expectedServerOriginField = readOptionalStringField(body, 'expectedServerOrigin');
  if (!expectedServerOriginField.ok) {
    return c.json({ error: 'invalid_expected_server_origin' }, 400);
  }
  const replyAuthField = readOptionalStringField(body, 'replyAuth');
  if (!replyAuthField.ok) {
    return c.json({ error: 'invalid_reply_binding' }, 400);
  }

  const userId = c.get('userId' as never) as string;
  const serverId = c.req.param('id')!;
  const expectedUserId = typeof expectedUserIdField.value === 'string' ? expectedUserIdField.value.trim() : '';
  if (!expectedUserId) {
    return c.json({ error: 'notification_binding_required' }, 403);
  }
  if (expectedUserId !== userId) {
    return c.json({ error: 'notification_account_mismatch' }, 403);
  }

  const expectedServerOriginRaw = typeof expectedServerOriginField.value === 'string' ? expectedServerOriginField.value.trim() : '';
  if (!expectedServerOriginRaw) {
    return c.json({ error: 'notification_binding_required' }, 403);
  }
  const configuredOrigin = normalizeOriginUrl(c.env.SERVER_URL) ?? normalizeOriginUrl(c.req.url);
  const normalizedExpectedOrigin = normalizeOriginUrl(expectedServerOriginRaw);
  if (!normalizedExpectedOrigin || !configuredOrigin || normalizedExpectedOrigin !== configuredOrigin) {
    return c.json({ error: 'notification_server_mismatch' }, 403);
  }

  const replyAuth = typeof replyAuthField.value === 'string' ? replyAuthField.value.trim() : '';
  const signingKey = typeof c.env.JWT_SIGNING_KEY === 'string' ? c.env.JWT_SIGNING_KEY.trim() : '';
  if (!replyAuth || !signingKey) {
    return c.json({ error: 'notification_binding_required' }, 403);
  }
  const keyId = c.get('keyId' as never) as string | undefined;
  const rawSva = c.get('authSessionsValidAfter' as never) as number | undefined;
  const sessionsValidAfterMs = typeof rawSva === 'number' && Number.isFinite(rawSva) ? rawSva : null;
  let apiKeyCreatedAtMs: number | null = null;
  if (keyId) {
    const keyRow = await c.env.DB.queryOne<{ created_at?: number }>(
      'SELECT created_at FROM api_keys WHERE id = $1 AND user_id = $2 LIMIT 1',
      [keyId, userId],
    ).catch(() => null);
    if (typeof keyRow?.created_at === 'number') {
      apiKeyCreatedAtMs = keyRow.created_at;
    }
  }
  const verified = verifyPushReplyBinding(replyAuth, signingKey, {
    userId,
    serverId,
    session: sessionName,
    toolUseId,
    serverOrigin: normalizedExpectedOrigin,
    apiKeyCreatedAtMs,
    sessionsValidAfterMs,
  });
  if (!verified.ok) {
    return c.json({ error: verified.error }, 403);
  }

  return relayAuthorizedSessionCommand(c, {
    command: ASK_ANSWER_COMMAND,
    rawBody: body,
    payload: {
      sessionName,
      answer,
      toolUseId,
      commandId,
      requireToolUseId: true,
    },
    shareRateLimitCommand: 'session.send',
    targetSessionOverride: sessionName,
    awaitAskAck: true,
  });
});

async function relayAuthorizedSessionCommand(
  c: Context<{ Bindings: Env; Variables: { userId: string; role: string; keyId?: string } }>,
  input: {
    command: string;
    rawBody: Record<string, unknown>;
    payload: Record<string, unknown>;
    shareRateLimitCommand: string;
    targetSessionOverride?: string;
    awaitAskAck?: boolean;
  },
) {
  const userId = c.get('userId' as never) as string;
  const serverId = c.req.param('id')!;
  const targetSessionName = input.targetSessionOverride ?? commandSessionName(input.rawBody);
  const target = targetSessionName ? shareTargetFromSessionName(serverId, targetSessionName) : null;
  if (target) {
    const access = await resolveHttpShareAccess(c.env.DB, { serverId, userId, target });
    if (access.actor.kind === 'share') {
      const now = Date.now();
      const actionId = actionIdFromBody(input.rawBody);
      if (access.actor.effectiveActorRole !== 'participant') {
        await auditHttpShareCommand(c, { userId, target, coverage: access.actor.coverage, actionType: 'session.send', decision: 'rejected', reason: 'share-role-denied', actionId, now });
        return c.json({ error: 'forbidden', reason: 'share-role-denied' }, 403);
      }
      const bridge = WsBridge.get(serverId);
      const p2pScopeTarget = await httpP2pScopeTarget(c.env.DB, {
        userId,
        serverId,
        requestedTarget: target,
        coverage: access.actor.coverage,
        now,
      });
      const coveredSessionNames = await resolveCoveredSessionNames(c.env.DB, p2pScopeTarget);
      const p2pScopeReason = evaluateP2pSendTargetScope({
        msg: input.rawBody,
        target: p2pScopeTarget,
        coversSession: buildCoversSessionPredicate(p2pScopeTarget, coveredSessionNames),
      });
      if (p2pScopeReason) {
        await auditHttpShareCommand(c, { userId, target, coverage: access.actor.coverage, actionType: 'session.send', decision: 'rejected', reason: p2pScopeReason, actionId, now });
        return c.json({ error: 'forbidden', reason: p2pScopeReason }, 403);
      }
      const rateLimitReason = evaluateHttpShareRateLimit({ bridge, userId, serverId, sessionName: targetSessionName ?? '', commandType: input.shareRateLimitCommand, now });
      if (rateLimitReason) {
        await auditHttpShareCommand(c, { userId, target, coverage: access.actor.coverage, actionType: 'session.send', decision: 'rejected', reason: rateLimitReason, actionId, now });
        return c.json({ error: 'forbidden', reason: rateLimitReason }, 429);
      }
      await auditHttpShareCommand(c, { userId, target, coverage: access.actor.coverage, actionType: 'session.send', decision: 'accepted', actionId, now });
      const sharedActor = await buildHttpSharedActor(c.env.DB, {
        userId,
        coverage: access.actor.coverage,
        actionId,
        now,
        origin: isWholeServerShareAccess(access) ? 'shared-server' : 'shared-tab',
      });
      const isConnected = typeof bridge?.isDaemonConnected === 'function' ? bridge.isDaemonConnected() : false;
      const supportsTurnAuthority = typeof bridge?.hasDaemonCapability === 'function'
        ? bridge.hasDaemonCapability(TURN_AUTHORITY_REVOKE_CAPABILITY_V1)
        : false;
      const expectedGen = typeof bridge?.daemonConnectionGeneration === 'function'
        ? bridge.daemonConnectionGeneration()
        : undefined;
      if (!isConnected || !supportsTurnAuthority) {
        return c.json({ error: 'forbidden', reason: 'share-target-unavailable' }, 403);
      }
      const sharedMachineAuthority = await issueSharedMachineAuthorityForSession(c.env.DB, {
        actorUserId: userId,
        sourceServerId: serverId,
        sessionName: targetSessionName!,
        shareTarget: access.actor.coverage.target,
        actionId,
        signingKey: c.env.JWT_SIGNING_KEY,
      });
      if (!sharedMachineAuthority) return c.json({ error: 'forbidden', reason: 'share-target-unavailable' }, 403);
      const currentGen = typeof bridge?.daemonConnectionGeneration === 'function'
        ? bridge.daemonConnectionGeneration()
        : undefined;
      if (!bridge.isDaemonConnected() || currentGen !== expectedGen) {
        revokeTurnAuthorityGrantByToken(serverId, sharedMachineAuthority);
        return c.json({ error: 'forbidden', reason: 'share-target-unavailable' }, 403);
      }
      const relayPayload = {
        ...input.payload,
        sharedActor,
        [SHARED_MACHINE_AUTHORITY_FIELD]: sharedMachineAuthority,
      };
      if (input.awaitAskAck) {
        return relayAskAnswerWithAck(c, relayPayload);
      }
      return relayToDaemon(c, input.command, relayPayload);
    }
    if (access.actor.kind === 'none') {
      return c.json({ error: 'forbidden', reason: 'not_authorized_for_server' }, 403);
    }
  } else {
    const access = await resolveServerMemberAccessOrShareDeny(c.env.DB, { serverId, userId });
    if (!access.ok) return c.json({ error: 'forbidden', reason: access.reason }, 403);
  }
  const ownerBridge = WsBridge.get(serverId);
  const isConnected = typeof ownerBridge?.isDaemonConnected === 'function' ? ownerBridge.isDaemonConnected() : false;
  const expectedGen = typeof ownerBridge?.daemonConnectionGeneration === 'function'
    ? ownerBridge.daemonConnectionGeneration()
    : undefined;
  const supportsTurnAuthority = typeof ownerBridge?.hasDaemonCapability === 'function'
    ? ownerBridge.hasDaemonCapability(TURN_AUTHORITY_REVOKE_CAPABILITY_V1)
    : false;
  const canMintOwnerTurn = isConnected && supportsTurnAuthority;
  let ownerMachineAuthority = (canMintOwnerTurn && targetSessionName)
    ? await issueOwnerMachineAuthorityForSession(c.env.DB, {
        actorUserId: userId,
        sourceServerId: serverId,
        sessionName: targetSessionName,
        actionId: actionIdFromBody(input.rawBody),
        signingKey: c.env.JWT_SIGNING_KEY,
      })
    : null;
  const currentGen = typeof ownerBridge?.daemonConnectionGeneration === 'function'
    ? ownerBridge.daemonConnectionGeneration()
    : undefined;
  if (ownerMachineAuthority && (!ownerBridge.isDaemonConnected() || currentGen !== expectedGen)) {
    revokeTurnAuthorityGrantByToken(serverId, ownerMachineAuthority);
    ownerMachineAuthority = null;
  }
  const ownerPayload = ownerMachineAuthority
    ? { ...input.payload, [OWNER_MACHINE_AUTHORITY_FIELD]: ownerMachineAuthority }
    : input.payload;
  if (input.awaitAskAck) {
    return relayAskAnswerWithAck(c, ownerPayload);
  }
  return relayToDaemon(c, input.command, ownerPayload);
}

async function relayAskAnswerWithAck(
  c: Context<{ Bindings: Env; Variables: { userId: string; role: string; keyId?: string } }>,
  payload: Record<string, unknown>,
) {
  const serverId = c.req.param('id')!;
  const server = await getServerById(c.env.DB, serverId);
  if (!server) return c.json({ error: 'not_found' }, 404);

  const bridge = WsBridge.get(serverId);
  if (typeof bridge.isDaemonConnected === 'function' && !bridge.isDaemonConnected()) {
    daemonPodRebalancer.requestDaemonRebalance(serverId, c.env.DB);
    return c.json({ error: 'daemon_offline' }, 503);
  }
  if (
    typeof bridge.hasDaemonCapability === 'function'
    && (
      !bridge.hasDaemonCapability(ASK_ANSWER_ACK_CAPABILITY_V1)
      || !bridge.hasDaemonCapability(ASK_ANSWER_QUESTION_BINDING_CAPABILITY_V1)
    )
  ) {
    return c.json({ error: ASK_ANSWER_ACK_ERRORS.CAPABILITY_UNSUPPORTED }, 422);
  }

  const userId = c.get('userId' as never) as string;
  let ack: {
    status: 'accepted' | 'rejected' | 'offline' | 'timeout' | 'send_failed';
    error?: string;
    delivery?: string;
  };
  if (typeof bridge.dispatchAskAnswerAndAwaitAck === 'function') {
    ack = await bridge.dispatchAskAnswerAndAwaitAck(payload, { actorUserId: userId });
  } else {
    const sent = bridge.sendToDaemon(JSON.stringify({ type: ASK_ANSWER_COMMAND, ...payload }));
    ack = sent === false ? { status: 'offline' } : { status: 'accepted' };
  }

  c.header(IMCODES_POD_HEADER, getPodIdentity());
  if (ack.status === 'accepted') {
    return c.json({
      ok: true,
      status: ack.status,
      ...(ack.delivery ? { delivery: ack.delivery } : {}),
    });
  }
  if (ack.status === 'offline') {
    daemonPodRebalancer.requestDaemonRebalance(serverId, c.env.DB);
    return c.json({ error: 'daemon_offline' }, 503);
  }
  if (ack.status === 'send_failed') {
    return c.json({ error: 'relay_failed' }, 502);
  }
  if (ack.status === 'timeout') {
    return c.json({ error: 'ack_timeout', unconfirmed: true }, 504);
  }
  const errCode = ack.error || 'ask_answer_rejected';
  if (errCode === ASK_ANSWER_ACK_ERRORS.DELIVERY_UNCONFIRMED) {
    return c.json({ error: errCode, unconfirmed: true }, 504);
  }
  const httpStatus = (
    errCode === ASK_ANSWER_ACK_ERRORS.ALREADY_ANSWERED
    || errCode === ASK_ANSWER_ACK_ERRORS.QUESTION_MISMATCH
    || errCode === ASK_ANSWER_ACK_ERRORS.COMMAND_ID_CONFLICT
    || errCode === COMMAND_ACK_ERROR_DUPLICATE_COMMAND_ID
    || errCode === 'conflict'
  )
    ? 409
    : (errCode === ASK_ANSWER_ACK_ERRORS.EMPTY_ANSWER || errCode === ASK_ANSWER_ACK_ERRORS.TOOL_USE_ID_REQUIRED)
      ? 400
      : 422;
  return c.json({ error: errCode }, httpStatus);
}

// ── Helpers ───────────────────────────────────────────────────────────────────

type OptionalStringResult =
  | { ok: true; value: string | null | undefined }
  | { ok: false };

type TrustedRuntimeType = 'process' | 'transport' | 'unknown';

function readOptionalStringField(body: Record<string, unknown>, key: string): OptionalStringResult {
  if (!Object.prototype.hasOwnProperty.call(body, key)) return { ok: true, value: undefined };
  const value = body[key];
  if (value === null) return { ok: true, value: null };
  if (typeof value === 'string') return { ok: true, value };
  return { ok: false };
}

function commandSessionName(body: Record<string, unknown>): string | null {
  for (const key of ['sessionName', 'session', 'sessionId'] as const) {
    const value = body[key];
    if (typeof value === 'string' && value.trim()) return value.trim();
  }
  return null;
}

function actionIdFromBody(body: Record<string, unknown>): string {
  for (const key of ['actionId', 'commandId'] as const) {
    const value = body[key];
    if (typeof value === 'string' && value.trim()) return value.trim();
  }
  return `share-action-${randomHex(8)}`;
}

function stripBrowserShareFields(body: Record<string, unknown>): Record<string, unknown> {
  const { type: _ignoredType, sharedActor: _ignoredSharedActor, shareScope: _ignoredShareScope,
    [SHARED_MACHINE_AUTHORITY_FIELD]: _ignoredMachineAuthority,
    [OWNER_MACHINE_AUTHORITY_FIELD]: _ignoredOwnerAuthority, ...safeBody } = body;
  void _ignoredType;
  void _ignoredSharedActor;
  void _ignoredShareScope;
  void _ignoredMachineAuthority;
  void _ignoredOwnerAuthority;
  return safeBody;
}

async function getTrustedRuntimeType(db: Env['DB'], serverId: string, target: ShareTarget): Promise<TrustedRuntimeType> {
  const row = target.kind === 'subsession'
    ? await db.queryOne<{ runtime_type: string | null }>(
      'SELECT runtime_type FROM sub_sessions WHERE server_id = $1 AND id = $2 LIMIT 1',
      [serverId, target.subSessionId],
    )
    : await db.queryOne<{ runtime_type: string | null }>(
      'SELECT runtime_type FROM sessions WHERE server_id = $1 AND name = $2 LIMIT 1',
      [serverId, target.kind === 'main' ? target.sessionName : ''],
    );
  return normalizeTrustedRuntimeType(row?.runtime_type ?? null);
}

function normalizeTrustedRuntimeType(value: string | null): TrustedRuntimeType {
  if (value === 'transport') return 'transport';
  if (value === 'process') return 'process';
  return 'unknown';
}

async function httpP2pScopeTarget(
  db: Env['DB'],
  params: { userId: string; serverId: string; requestedTarget: ShareTarget; coverage: EffectiveCoverage; now: number },
): Promise<ShareTarget> {
  const coveringShareIds = new Set(params.coverage.coveringShareIds);
  const activeShares = await listActiveSharesForUser(db, params.userId, params.now);
  const hasParticipantServerGrant = activeShares.some((share) => (
    share.serverId === params.serverId
    && coveringShareIds.has(share.id)
    && share.target.kind === 'server'
    && share.role === 'participant'
  ));
  return hasParticipantServerGrant ? { kind: 'server', serverId: params.serverId } : params.requestedTarget;
}

function evaluateHttpShareRateLimit(params: {
  bridge: Pick<WsBridge, 'countSharePendingCommandsForUser'>;
  userId: string;
  serverId: string;
  sessionName: string;
  commandType: string;
  now: number;
}): ShareDenialReason | null {
  if (params.commandType === 'session.send') {
    const pending = params.bridge.countSharePendingCommandsForUser(params.userId, params.sessionName, 'session.send');
    return evaluateSharedCommandRateLimit({
      userId: params.userId,
      serverId: params.serverId,
      sessionName: params.sessionName,
      commandType: 'session.send',
      now: params.now,
      pendingSendCount: pending,
    });
  }
  return evaluateSharedCommandRateLimit({
    userId: params.userId,
    serverId: params.serverId,
    sessionName: params.sessionName,
    commandType: 'session.cancel',
    now: params.now,
  });
}

async function auditHttpShareCommand(
  c: Context<{ Bindings: Env; Variables: { userId: string; role: string } }>,
  params: {
    userId: string;
    target: ShareTarget;
    coverage: EffectiveCoverage;
    actionType: Extract<ShareAuditActionType, 'session.send' | 'session.supervision' | 'session.cancel'>;
    decision: 'accepted' | 'rejected';
    reason?: ShareDenialReason | null;
    actionId: string;
    now: number;
  },
): Promise<void> {
  try {
    const auditEventId = randomHex(16);
    await writeShareAuditEvent(c.env.DB, {
      id: auditEventId,
      serverId: params.target.serverId,
      actorKind: 'user',
      actorUserId: params.userId,
      targetUserId: params.userId,
      effectiveActorRole: params.coverage.effectiveRole,
      target: params.target,
      actionType: params.actionType,
      decision: params.decision,
      reason: params.reason ?? null,
      snapshot: params.coverage,
      primaryShareId: params.coverage.primaryShareId,
      actionId: params.actionId,
      idempotencyKey: deriveShareTransitionKey({
        actionType: params.actionType,
        target: params.target,
        primaryShareId: params.coverage.primaryShareId,
        transitionEpochMs: params.now,
        decision: params.decision,
        attemptId: auditEventId,
      }),
      createdAt: params.now,
    });
  } catch (err) {
    logger.error({ err, serverId: params.target.serverId, actionType: params.actionType }, 'HTTP share command audit write failed');
  }
}

async function auditSessionGroupClone(
  c: Context<{ Bindings: Env; Variables: { userId: string; role: string } }>,
  entry: {
    outcome: 'accepted' | 'failed' | 'forbidden';
    role: ServerRole;
    sourceMainSessionName: string;
    idempotencyKey?: string;
    targetProjectName?: string | null;
    errorCode?: SessionGroupCloneErrorCode | 'daemon_offline';
    missingCapability?: string;
  },
): Promise<void> {
  const targetProjectSlug = typeof entry.targetProjectName === 'string' && entry.targetProjectName.trim()
    ? sanitizeProjectName(entry.targetProjectName.trim())
    : undefined;
  await logAudit({
    userId: c.get('userId' as never) as string | undefined,
    serverId: c.req.param('id')!,
    action: `session_group_clone.${entry.outcome}`,
    details: {
      role: entry.role,
      sourceMainSessionName: entry.sourceMainSessionName,
      ...(entry.idempotencyKey ? { idempotencyKey: entry.idempotencyKey } : {}),
      ...(targetProjectSlug ? { targetProjectSlug } : {}),
      ...(entry.errorCode ? { errorCode: entry.errorCode } : {}),
      ...(entry.missingCapability ? { missingCapability: entry.missingCapability } : {}),
    },
    ip: c.req.header('cf-connecting-ip') ?? c.req.header('x-forwarded-for') ?? undefined,
  }, c.env.DB);
}

async function relayToDaemon(
  c: Context<{ Bindings: Env; Variables: { userId: string; role: string } }>,
  command: string,
  bodyOverride?: Record<string, unknown>,
) {
  const serverId = c.req.param('id')!;
  const server = await getServerById(c.env.DB, serverId);
  if (!server) return c.json({ error: 'not_found' }, 404);

  let body: unknown = bodyOverride ?? {};
  if (bodyOverride === undefined) {
    try {
      body = await c.req.json();
    } catch {
      // body is optional
    }
  }

  const rawBody = (body && typeof body === 'object' ? body : {}) as Record<string, unknown>;
  const rest = bodyOverride === undefined ? stripBrowserShareFields(rawBody) : rawBody;
  const payload = JSON.stringify({ type: command, ...rest });

  const bridge = WsBridge.get(serverId);
  if (typeof bridge.isDaemonConnected === 'function' && !bridge.isDaemonConnected()) {
    daemonPodRebalancer.requestDaemonRebalance(serverId, c.env.DB);
  }
  try {
    bridge.sendToDaemon(payload);
  } catch (err) {
    logger.error({ serverId, command, err }, 'WsBridge relay failed');
    return c.json({ error: 'relay_failed' }, 502);
  }

  c.header(IMCODES_POD_HEADER, getPodIdentity());
  return c.json({ ok: true });
}
